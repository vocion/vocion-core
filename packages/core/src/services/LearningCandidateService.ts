/**
 * LearningCandidateService — the queue of rules the system wants to adopt.
 *
 * The feedback worker classifies raw reviewer feedback and, when a
 * classification yields rule text, records a candidate here. Nothing becomes a
 * real `learning` rule until a person approves it, so the worker can be as
 * eager as it likes without ever changing how an agent behaves on its own.
 *
 * A rejection keeps its reason. That is the point of the table: over time the
 * rejected pile says as much about where the classifier is wrong as the
 * approved pile says about where it is right.
 *
 * Framework-free on purpose — the HTTP handlers and the dashboard both call
 * straight in.
 */

import type { RuleChangeKind } from '@/libs/learning/ruleChange';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { mergedOccurrenceCount, ruleChangeKind } from '@/libs/learning/ruleChange';
import { learningCandidateSchema, learningFeedbackOccurrenceSchema } from '@/models/Schema';
import { learningRuleLimitFor } from '@/services/learnings/ruleLimit';
import { addRule, checkDedup, ensureScopedNamespace, markRetiredInto, restoreRules, retireRules, ruleSnapshots } from '@/services/MemoryService';

export type LearningCandidate = typeof learningCandidateSchema.$inferSelect;

export type CandidateStatus = 'pending' | 'approved' | 'rejected';

const CANDIDATE_STATUSES: CandidateStatus[] = ['pending', 'approved', 'rejected'];

/**
 * Is this a status the table accepts? Guards values arriving from a query string.
 * @param value
 */
export function isCandidateStatus(value: unknown): value is CandidateStatus {
  return typeof value === 'string' && CANDIDATE_STATUSES.includes(value as CandidateStatus);
}

/**
 * The text a decision would actually adopt: the human's edit when there is one,
 * otherwise what the classifier proposed.
 * @param candidate
 */
export function effectiveRuleText(candidate: Pick<LearningCandidate, 'ruleText' | 'editedRuleText'>): string {
  const edited = candidate.editedRuleText?.trim();
  return edited && edited.length > 0 ? edited : candidate.ruleText;
}

export type ListCandidatesOptions = {
  status?: CandidateStatus;
  stepName?: string;
  limit?: number;
  offset?: number;
};

/**
 * A page of candidates for an org, newest first, with the total the filters
 * matched. Filtering, ordering and counting all run in the database.
 * @param orgId
 * @param opts
 */
export async function listCandidates(
  orgId: string,
  opts: ListCandidatesOptions = {},
): Promise<{ items: LearningCandidate[]; total: number; limit: number; offset: number }> {
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;
  const filters = [eq(learningCandidateSchema.orgId, orgId)];
  if (opts.status) {
    filters.push(eq(learningCandidateSchema.status, opts.status));
  }
  if (opts.stepName) {
    filters.push(eq(learningCandidateSchema.stepName, opts.stepName));
  }
  const where = and(...filters);

  const [items, [counted]] = await Promise.all([
    db
      .select()
      .from(learningCandidateSchema)
      .where(where)
      .orderBy(desc(learningCandidateSchema.id))
      .limit(limit)
      .offset(offset),
    db.select({ total: sql<number>`count(*)::int` }).from(learningCandidateSchema).where(where),
  ]);
  return { items, total: counted?.total ?? 0, limit, offset };
}

/**
 * One candidate, or `null` when this org does not own it. Scoping the lookup by
 * org is what makes a wrong id a 404 rather than another tenant's data.
 * @param orgId
 * @param id
 */
export async function getCandidate(orgId: string, id: number): Promise<LearningCandidate | null> {
  const [row] = await db
    .select()
    .from(learningCandidateSchema)
    .where(and(eq(learningCandidateSchema.orgId, orgId), eq(learningCandidateSchema.id, id)))
    .limit(1);
  return row ?? null;
}

/**
 * Record a proposed rule. Called by the feedback worker; also useful directly
 * when something other than feedback suggests a rule.
 * @param opts
 * @param opts.orgId
 * @param opts.stepName
 * @param opts.ruleText
 * @param opts.polarity
 * @param opts.memoryType
 * @param opts.scopeKind
 * @param opts.scopeRef
 * @param opts.sourceFeedbackJobId
 * @param opts.sourceRunId
 * @param opts.projectId
 * @param opts.sourceRef
 */
export async function createCandidate(opts: {
  orgId: string;
  stepName: string;
  ruleText: string;
  /**
   * Whether the rule asks the agent to change ('correct') or to keep doing
   * something a reviewer praised ('reinforce'). Defaults to correction, which
   * is what feedback without an explicit polarity has always been.
   */
  polarity?: 'correct' | 'reinforce';
  /** 'preference' | 'knowledge' | 'procedure'; null = pre-Phase-2 default. */
  memoryType?: string | null;
  /** Where the rule lands on approval; null = the workspace step above. */
  scopeKind?: string | null;
  scopeRef?: string | null;
  sourceFeedbackJobId?: number | null;
  sourceRunId?: number | null;
  /** The workspace this rule belongs to, when the caller knows it. */
  projectId?: string | null;
  /**
   * Where it came from when it came from something other than a feedback job
   * (0102): a Slack permalink, an ask ref. "Why does this rule exist" is a
   * question a queue should be able to answer with a link.
   */
  sourceRef?: string | null;
}): Promise<LearningCandidate> {
  const ruleText = opts.ruleText.trim();
  if (!ruleText) {
    throw new Error('rule text must not be empty');
  }
  const [row] = await db
    .insert(learningCandidateSchema)
    .values({
      orgId: opts.orgId,
      stepName: opts.stepName,
      ruleText,
      polarity: opts.polarity ?? 'correct',
      memoryType: opts.memoryType ?? null,
      scopeKind: opts.scopeKind ?? null,
      scopeRef: opts.scopeRef ?? null,
      sourceFeedbackJobId: opts.sourceFeedbackJobId ?? null,
      sourceRunId: opts.sourceRunId ?? null,
      projectId: opts.projectId ?? null,
      sourceRef: opts.sourceRef ?? null,
      status: 'pending',
    })
    .returning();
  return row!;
}

export type UpdateCandidateResult
  = | { ok: true; candidate: LearningCandidate }
    | { ok: false; error: 'not_found' | 'already_decided' | 'empty_rule_text' }
    | { ok: false; error: 'rule_text_too_long'; maxChars: number };

/**
 * Edit a pending candidate before deciding it — reword the rule, or point it at
 * a different step. A decided candidate is history and cannot be edited.
 * @param opts
 * @param opts.orgId
 * @param opts.id
 * @param opts.editedRuleText
 * @param opts.stepName
 * @param opts.memoryType
 * @param opts.scopeKind
 * @param opts.scopeRef
 */
export async function updateCandidate(opts: {
  orgId: string;
  id: number;
  editedRuleText?: string;
  stepName?: string;
  memoryType?: string | null;
  scopeKind?: string | null;
  scopeRef?: string | null;
}): Promise<UpdateCandidateResult> {
  const existing = await getCandidate(opts.orgId, opts.id);
  if (!existing) {
    return { ok: false, error: 'not_found' };
  }
  if (existing.status !== 'pending') {
    return { ok: false, error: 'already_decided' };
  }

  const patch: Partial<typeof learningCandidateSchema.$inferInsert> = {};
  if (opts.editedRuleText !== undefined) {
    const trimmed = opts.editedRuleText.trim();
    if (!trimmed) {
      return { ok: false, error: 'empty_rule_text' };
    }
    // A reworded rule is a person typing, so the workspace's limit applies
    // once it set one. Rewording never had a limit before the setting, so a
    // workspace without it keeps rewording as it always did.
    const { maxChars, authored } = await learningRuleLimitFor(opts.orgId);
    if (authored && trimmed.length > maxChars) {
      return { ok: false, error: 'rule_text_too_long', maxChars };
    }
    patch.editedRuleText = trimmed;
  }
  if (opts.stepName !== undefined) {
    patch.stepName = opts.stepName;
  }
  if (opts.memoryType !== undefined) {
    patch.memoryType = opts.memoryType;
  }
  if (opts.scopeKind !== undefined) {
    patch.scopeKind = opts.scopeKind;
    // A scope change re-points the ref too; a kind with no ref means the
    // caller cleared it back to workspace.
    patch.scopeRef = opts.scopeRef ?? null;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: true, candidate: existing };
  }

  const [row] = await db
    .update(learningCandidateSchema)
    .set(patch)
    .where(and(eq(learningCandidateSchema.orgId, opts.orgId), eq(learningCandidateSchema.id, opts.id)))
    .returning();
  return { ok: true, candidate: row! };
}

export type DecideCandidateResult
  = | { ok: true; candidate: LearningCandidate; ruleKey: string | null }
    | { ok: false; error: 'not_found' | 'already_decided' | 'reason_required' | 'unknown_step' }
    | { ok: false; error: 'too_long'; maxChars: number }
    | {
      ok: false;
      error: 'near_duplicate';
      existing: { existingKey: string; existingRule: string; similarity: number };
    };

/**
 * Approve a candidate into a real rule, or reject it with a reason.
 *
 * Approval goes through `addLearning`, so the same near-duplicate guard that
 * protects a hand-written rule protects an approved one — a candidate that
 * restates a rule already on file is refused rather than quietly doubled up.
 * Rejection requires a reason on purpose.
 * @param opts
 * @param opts.orgId
 * @param opts.id
 * @param opts.decision
 * @param opts.reason
 * @param opts.decidedBy
 */
export async function decideCandidate(opts: {
  orgId: string;
  id: number;
  decision: 'approve' | 'reject';
  reason?: string;
  decidedBy: string;
}): Promise<DecideCandidateResult> {
  const candidate = await getCandidate(opts.orgId, opts.id);
  if (!candidate) {
    return { ok: false, error: 'not_found' };
  }
  if (candidate.status !== 'pending') {
    return { ok: false, error: 'already_decided' };
  }

  const kind = ruleChangeKind(candidate);
  if (opts.decision === 'reject') {
    // A new rule turned down needs its reason — that is what the classifier
    // learns from. Keeping a rule a compaction wanted to merge or retire is
    // the reviewer saying "this still matters", and asking them to justify
    // the status quo is a hard stop on a person (principle 13).
    const reason = opts.reason?.trim() || (kind === 'adopt' ? '' : `Kept as it is — a person chose not to ${kind === 'merge' ? 'merge these rules' : 'retire this rule'}.`);
    if (!reason) {
      return { ok: false, error: 'reason_required' };
    }
    const [row] = await db
      .update(learningCandidateSchema)
      .set({ status: 'rejected', rejectedReason: reason, decidedBy: opts.decidedBy, decidedAt: new Date() })
      .where(and(eq(learningCandidateSchema.orgId, opts.orgId), eq(learningCandidateSchema.id, opts.id)))
      .returning();
    await trackCandidateDecision(opts.orgId, opts.id, opts.decidedBy, 'rejected');
    return { ok: true, candidate: row!, ruleKey: null };
  }

  const agentSlug = await resolveCandidateAgentSlug(opts.orgId, opts.id);
  // A scoped candidate lands in its scope's own namespace (created on first
  // use); everything else lands in the workspace step it names, as always.
  let targetStep = candidate.stepName;
  if (candidate.scopeKind && candidate.scopeKind !== 'workspace' && candidate.scopeRef) {
    targetStep = (await ensureScopedNamespace(opts.orgId, candidate.scopeKind, candidate.scopeRef)).name;
  }

  // A retirement adds nothing: the rules it names leave the store (expired,
  // never deleted — Undo restores them) and that is the whole decision.
  if (kind === 'expire') {
    return approveRetirement(opts, candidate, targetStep, agentSlug);
  }

  // A consolidation proposal replaces the rules it merged. The retire happens
  // FIRST (the merged text near-duplicates its own sources by construction),
  // but only after checking the merge does not collide with some rule it is
  // NOT replacing — that way a refused merge leaves the store untouched. The
  // originals are retired, not deleted, and come back if the merged rule
  // cannot be written, so a failed merge never loses a rule.
  const replaces = candidate.replacesKeys ?? [];
  let originals: Awaited<ReturnType<typeof ruleSnapshots>> = [];
  if (replaces.length > 0) {
    const collision = await checkCandidateText(opts.orgId, targetStep, effectiveRuleText(candidate));
    if (!collision.ok && !replaces.includes(collision.existingKey)) {
      return {
        ok: false,
        error: 'near_duplicate',
        existing: { existingKey: collision.existingKey, existingRule: collision.existingRule, similarity: collision.similarity },
      };
    }
    originals = await ruleSnapshots(opts.orgId, replaces);
    await retireRules({ orgId: opts.orgId, keys: replaces, reason: 'merged', by: opts.decidedBy, candidateId: opts.id });
  }
  // What the merged rule has earned: every original's occurrence count, plus
  // any feedback that restated the merge while it waited.
  const occurrenceCount = originals.length > 0
    ? mergedOccurrenceCount(originals) + Math.max(0, candidate.occurrenceCount - 1)
    : candidate.occurrenceCount;
  let added;
  try {
    added = await addRule({
      orgId: opts.orgId,
      stepName: targetStep,
      ruleText: effectiveRuleText(candidate),
      source: candidate.sourceFeedbackJobId ? `feedback:${candidate.sourceFeedbackJobId}` : (originals.length > 0 ? `merge:${candidate.id}` : 'learning-candidate'),
      createdBy: opts.decidedBy,
      agentSlug,
      occurrenceCount,
      polarity: candidate.polarity,
      type: candidate.memoryType ?? undefined,
      mergedFrom: originals.map(o => ({ key: o.key, text: o.text, occurrenceCount: o.occurrenceCount, source: o.source, adoptedAt: o.adoptedAt })),
      // Proposed text approved as proposed was never typed by anyone who
      // could shorten it, so the limit is not held against it. A reviewer's
      // rewording was checked when it was saved, and is checked again here
      // (once the workspace set a limit, as on the save).
      lengthLimit: candidate.editedRuleText?.trim() ? 'when_set' : 'exempt',
    });
  } catch (error) {
    await restoreRules({ orgId: opts.orgId, keys: replaces });
    // addRule throws only for an unknown namespace; anything else is a real fault.
    if (error instanceof Error && error.message.startsWith('unknown memory namespace')) {
      console.error(`[LearningCandidateService] candidate ${opts.id} targets unknown step "${candidate.stepName}"`, error);
      return { ok: false, error: 'unknown_step' };
    }
    throw error;
  }

  if (!added.ok) {
    await restoreRules({ orgId: opts.orgId, keys: replaces });
    if (added.error === 'too_long') {
      return { ok: false, error: 'too_long', maxChars: added.maxChars };
    }
    return {
      ok: false,
      error: 'near_duplicate',
      existing: {
        existingKey: added.existing.existingKey,
        existingRule: added.existing.existingRule,
        similarity: added.existing.similarity,
      },
    };
  }

  const [row] = await db
    .update(learningCandidateSchema)
    .set({
      status: 'approved',
      createdMemoryKey: added.rule?.key ?? null,
      decidedBy: opts.decidedBy,
      decidedAt: new Date(),
    })
    .where(and(eq(learningCandidateSchema.orgId, opts.orgId), eq(learningCandidateSchema.id, opts.id)))
    .returning();
  await trackCandidateDecision(opts.orgId, opts.id, opts.decidedBy, 'approved', agentSlug);
  if (replaces.length > 0) {
    if (added.rule?.key) {
      await markRetiredInto(opts.orgId, replaces, added.rule.key);
    }
    trackCompaction(opts.orgId, opts.decidedBy, opts.id, agentSlug, replaces.length, targetStep);
  }
  // Adoption evidence: run the affected agent's eval dataset so the card can
  // show a before/after score. Fire-and-forget — a dataset run takes minutes
  // of model time and its failure must never fail a decision a person made.
  if (agentSlug) {
    void runAdoptionEval(opts.orgId, opts.id, agentSlug).catch((error) => {
      console.error(`[LearningCandidateService] adoption eval for candidate ${opts.id} failed`, error);
    });
  }
  return { ok: true, candidate: row!, ruleKey: added.rule?.key ?? null };
}

/**
 * Approve a retirement: every rule the candidate names is retired (expired in
 * the store, its decision on its meta) and nothing is written in its place.
 * A rule already gone is skipped rather than failing the decision a person
 * just made.
 * @param opts - The decision.
 * @param opts.orgId - The workspace.
 * @param opts.id - The candidate.
 * @param opts.decidedBy - Who decided.
 * @param candidate - The candidate row.
 * @param targetStep - The namespace it is about, for the adoption stream.
 * @param agentSlug - The agent it is about, when one is known.
 */
async function approveRetirement(
  opts: { orgId: string; id: number; decidedBy: string },
  candidate: LearningCandidate,
  targetStep: string,
  agentSlug: string | null,
): Promise<DecideCandidateResult> {
  const keys = candidate.replacesKeys ?? [];
  const reason = candidate.evidence?.reason === 'contradicted' ? 'contradicted' : 'stale';
  const retired = await retireRules({ orgId: opts.orgId, keys, reason, by: opts.decidedBy, candidateId: opts.id });
  const [row] = await db
    .update(learningCandidateSchema)
    .set({ status: 'approved', createdMemoryKey: null, decidedBy: opts.decidedBy, decidedAt: new Date() })
    .where(and(eq(learningCandidateSchema.orgId, opts.orgId), eq(learningCandidateSchema.id, opts.id)))
    .returning();
  await trackCandidateDecision(opts.orgId, opts.id, opts.decidedBy, 'approved', agentSlug);
  if (retired.length > 0) {
    trackCompaction(opts.orgId, opts.decidedBy, opts.id, agentSlug, retired.length, targetStep, 'expire');
  }
  return { ok: true, candidate: row!, ruleKey: null };
}

/**
 * The compaction mark for the growing-memory chart ("N → 1", or "N → 0" for a
 * retirement). Fire-and-forget: telemetry never fails a decision.
 * @param orgId - The workspace.
 * @param decidedBy - Who decided.
 * @param candidateId - The candidate.
 * @param agentSlug - The agent it is about, when one is known.
 * @param replaced - How many rules left the store.
 * @param stepName - The namespace.
 * @param change - A merge or a retirement.
 */
function trackCompaction(orgId: string, decidedBy: string, candidateId: number, agentSlug: string | null, replaced: number, stepName: string, change: 'merge' | 'expire' = 'merge'): void {
  void (async () => {
    const { track } = await import('@/services/adoption/track');
    await track({ orgId, userId: decidedBy }, 'learning.consolidated', {
      agentSlug: agentSlug ?? undefined,
      resource: ['learning_candidate', candidateId],
      meta: { replaced, stepName, change },
    });
  })().catch((error) => {
    console.error(`[LearningCandidateService] could not track consolidation for candidate ${candidateId}`, error);
  });
}

/**
 * Put an adoption back — the undo behind a rule that adopted itself.
 *
 * Adoption is now done-for-you above a confidence bar
 * (`libs/actions/learning-adopt-rule.ts`), and what earns a kind that
 * autonomy is that it is reversible. Reversing means two things: the rule
 * leaves the memory store, so the agent stops reading it on the next turn;
 * and the candidate that carried it goes to `rejected` with the undo as its
 * reason, so the evidence stays and the same wording is not re-adopted the
 * next time someone says it.
 *
 * Idempotent on the parts that can already be gone: a rule key that no longer
 * exists, or a candidate someone has since rejected by hand, is not an error.
 * @param opts
 * @param opts.orgId
 * @param opts.id - The candidate that was approved.
 * @param opts.undoneBy - The person undoing it.
 * @param opts.reason - Shown on the rejected candidate; defaults to the undo.
 */
export async function unadoptCandidate(opts: {
  orgId: string;
  id: number;
  undoneBy: string;
  reason?: string;
}): Promise<{ undone: boolean; ruleKey: string | null; reason?: string }> {
  const candidate = await getCandidate(opts.orgId, opts.id);
  if (!candidate) {
    return { undone: false, ruleKey: null, reason: 'not_found' };
  }
  const ruleKey = candidate.createdMemoryKey ?? null;
  // A compaction put back: the rules it merged or retired come back as they
  // were (they were expired, never deleted), before the merged rule goes.
  const retiredKeys = ruleChangeKind(candidate) === 'adopt' ? [] : (candidate.replacesKeys ?? []);
  if (retiredKeys.length > 0) {
    await restoreRules({ orgId: opts.orgId, keys: retiredKeys });
  }
  if (ruleKey) {
    const { removeRule } = await import('@/services/MemoryService');
    try {
      await removeRule({ orgId: opts.orgId, key: ruleKey });
    } catch (error) {
      // A rule already gone (consolidated away, removed by hand) still leaves
      // the candidate to flip; the undo is about the agent's behaviour.
      console.warn(`[LearningCandidateService] rule ${ruleKey} was already gone when undoing candidate ${opts.id}`, error);
    }
  }
  await db
    .update(learningCandidateSchema)
    .set({
      status: 'rejected',
      rejectedReason: opts.reason?.trim() || 'Undone — the rule was adopted automatically and a person put it back.',
      createdMemoryKey: null,
      decidedBy: opts.undoneBy,
      decidedAt: new Date(),
    })
    .where(and(eq(learningCandidateSchema.orgId, opts.orgId), eq(learningCandidateSchema.id, opts.id)));
  await trackCandidateDecision(opts.orgId, opts.id, opts.undoneBy, 'rejected');
  return { undone: true, ruleKey };
}

/**
 * Run the agent's eval dataset after one of its rules was adopted, and stamp
 * the run on the candidate so the card can show the delta.
 * @param orgId
 * @param candidateId
 * @param agentSlug
 */
async function runAdoptionEval(orgId: string, candidateId: number, agentSlug: string): Promise<void> {
  const { evalDatasetSchema } = await import('@/models/Schema');
  const [dataset] = await db
    .select({ slug: evalDatasetSchema.slug })
    .from(evalDatasetSchema)
    .where(and(eq(evalDatasetSchema.orgId, orgId), eq(evalDatasetSchema.agentSlug, agentSlug)))
    .limit(1);
  if (!dataset) {
    return;
  }
  const { runDataset } = await import('@/services/EvalService');
  const { runId } = await runDataset({ orgId, datasetSlug: dataset.slug });
  await db
    .update(learningCandidateSchema)
    .set({ evalRunId: runId })
    .where(and(eq(learningCandidateSchema.orgId, orgId), eq(learningCandidateSchema.id, candidateId)));
}

/**
 * Would approving this text be refused as a near-duplicate? Lets a client warn
 * before it writes, instead of failing the write.
 * @param orgId
 * @param stepName
 * @param ruleText
 */
export async function checkCandidateText(orgId: string, stepName: string, ruleText: string) {
  return checkDedup(orgId, stepName, ruleText);
}

/**
 * Which agent's behaviour is this candidate about?
 *
 * The candidate row itself does not say — it carries a step name and rule
 * text. The occurrences behind it do: review-queue feedback records the agent
 * whose proposal drew the reaction. The most recent occurrence that names an
 * agent wins, since a rule restated about a second agent is still primarily
 * about the one someone reacted to last.
 *
 * Null is a normal answer — a rule proposed from a document comment is about
 * the workspace, not an agent.
 * @param orgId
 * @param candidateId
 */
async function resolveCandidateAgentSlug(orgId: string, candidateId: number): Promise<string | null> {
  const [occurrence] = await db
    .select({ agentSlug: learningFeedbackOccurrenceSchema.agentSlug })
    .from(learningFeedbackOccurrenceSchema)
    .where(and(
      eq(learningFeedbackOccurrenceSchema.orgId, orgId),
      eq(learningFeedbackOccurrenceSchema.candidateId, candidateId),
      sql`${learningFeedbackOccurrenceSchema.agentSlug} is not null`,
    ))
    .orderBy(desc(learningFeedbackOccurrenceSchema.id))
    .limit(1);
  return occurrence?.agentSlug ?? null;
}

/**
 * Put the decision on the adoption stream.
 *
 * Both outcomes are recorded. A rejection used to leave no trace at all, which
 * made the queue look like it only ever produced rules — the pile of rules
 * people turned down is the more useful half when judging whether the
 * classifier is proposing the right things.
 *
 * Fire-and-forget: telemetry must never fail a decision a person just made.
 * @param orgId
 * @param candidateId
 * @param decidedBy
 * @param decision
 * @param agentSlug - Resolved by the caller on approval; looked up otherwise.
 */
async function trackCandidateDecision(
  orgId: string,
  candidateId: number,
  decidedBy: string,
  decision: 'approved' | 'rejected',
  agentSlug?: string | null,
): Promise<void> {
  try {
    const slug = agentSlug === undefined ? await resolveCandidateAgentSlug(orgId, candidateId) : agentSlug;
    const { track } = await import('@/services/adoption/track');
    await track({ orgId, userId: decidedBy }, 'learning.candidate_decided', {
      agentSlug: slug ?? undefined,
      resource: ['learning_candidate', candidateId],
      meta: { decision },
    });
  } catch (error) {
    console.error(`[LearningCandidateService] could not track the ${decision} decision on candidate ${candidateId}`, error);
  }
}

/* ------------------------------------------------------------------ */
/* The preference fast lane — light-touch half of the gate             */
/* ------------------------------------------------------------------ */

export type FastLanePreferenceResult
  = | { ok: true; candidateId: number; ruleKey: string }
    | { ok: false; error: 'no_user' | 'empty_text' | 'near_duplicate'; detail?: string };

/**
 * An explicit "remember this" from the person in the conversation. The one
 * sanctioned exception to approve-before-apply: a user-scoped preference is
 * applied immediately AND recorded as an approved candidate on the review
 * queue, so a reviewer is notified after the fact and can revoke it. It can
 * only ever land at USER scope for the SPEAKING user — nothing behavior-
 * changing for anyone else ships through this lane.
 * @param opts
 * @param opts.orgId
 * @param opts.userId - The person whose preference this is. Refused when the turn has no user (missions, schedules).
 * @param opts.text - The preference, as a standalone instruction.
 * @param opts.agentSlug - The agent that captured it, for the adoption stream.
 */
export async function recordFastLanePreference(opts: {
  orgId: string;
  userId?: string;
  text: string;
  agentSlug?: string | null;
}): Promise<FastLanePreferenceResult> {
  const text = opts.text.trim();
  if (!opts.userId) {
    return { ok: false, error: 'no_user' };
  }
  if (!text) {
    return { ok: false, error: 'empty_text' };
  }
  const ns = await ensureScopedNamespace(opts.orgId, 'user', opts.userId);
  const added = await addRule({
    orgId: opts.orgId,
    stepName: ns.name,
    ruleText: text,
    source: 'preference-fast-lane',
    createdBy: opts.userId,
    agentSlug: opts.agentSlug ?? null,
    type: 'preference',
    // The fast lane files the person's own words at their own scope; the
    // workspace's rule limit is not held against them.
    lengthLimit: 'exempt',
  });
  if (!added.ok) {
    return { ok: false, error: 'near_duplicate', detail: added.detail };
  }
  // The notify half: an already-approved candidate on the queue, so the
  // decided list shows what shipped and a reviewer can revoke the rule.
  const [candidate] = await db
    .insert(learningCandidateSchema)
    .values({
      orgId: opts.orgId,
      stepName: ns.name,
      ruleText: text,
      polarity: 'reinforce',
      memoryType: 'preference',
      scopeKind: 'user',
      scopeRef: opts.userId,
      status: 'approved',
      decidedBy: `fast-lane:${opts.userId}`,
      decidedAt: new Date(),
      createdMemoryKey: added.rule.key,
    })
    .returning();
  await db.insert(learningFeedbackOccurrenceSchema).values({
    orgId: opts.orgId,
    candidateId: candidate!.id,
    polarity: 'reinforce',
    note: text,
    agentSlug: opts.agentSlug ?? null,
    submittedBy: opts.userId,
  });
  await trackCandidateDecision(opts.orgId, candidate!.id, opts.userId, 'approved', opts.agentSlug ?? null);
  return { ok: true, candidateId: candidate!.id, ruleKey: added.rule.key };
}

/* ------------------------------------------------------------------ */
/* A rule added by hand — the fast lane's workspace twin               */
/* ------------------------------------------------------------------ */

export type ManualLearningResult
  = | { ok: true; candidate: LearningCandidate; ruleKey: string }
    | { ok: false; error: 'empty_text' | 'unknown_step' }
    | { ok: false; error: 'too_long'; maxChars: number }
    | { ok: false; error: 'near_duplicate'; existing: { existingKey: string; existingRule: string; similarity: number } };

/**
 * A rule a person adds directly, without waiting for feedback to propose it.
 *
 * The person IS the decision, so the rule goes live at once in the workspace
 * step they named, and an approved candidate is recorded beside it: the
 * decided list shows what shipped, and `unadoptCandidate` takes it back like
 * any adopted rule. The same shape as `recordFastLanePreference`, at workspace
 * scope instead of the speaker's own.
 *
 * The rule and the candidate land together or not at all. The dedup guard runs
 * inside `addRule` before anything is written; if the candidate then cannot be
 * recorded, the rule is removed again before the error goes back up, so no rule
 * ever lives without the candidate that lets a person retire it.
 * @param opts - The rule and who added it.
 * @param opts.orgId - The workspace.
 * @param opts.step - The learning step (namespace name) the rule joins.
 * @param opts.ruleText - The rule, as the agent will read it.
 * @param opts.decidedBy - The person who added it, as the record names them.
 * @param opts.polarity - `correct` (change this, the default) or `reinforce`.
 * @param opts.memoryType - `preference`, `knowledge` or `procedure`; null when not said.
 */
export async function addManualLearning(opts: {
  orgId: string;
  step: string;
  ruleText: string;
  decidedBy: string;
  polarity?: 'correct' | 'reinforce';
  memoryType?: 'preference' | 'knowledge' | 'procedure' | null;
}): Promise<ManualLearningResult> {
  const ruleText = opts.ruleText.trim();
  if (!ruleText) {
    return { ok: false, error: 'empty_text' };
  }
  const polarity = opts.polarity ?? 'correct';

  let added;
  try {
    added = await addRule({
      orgId: opts.orgId,
      stepName: opts.step,
      ruleText,
      source: 'manual',
      createdBy: opts.decidedBy,
      polarity,
      type: opts.memoryType ?? undefined,
      // This surface always refused a rule over 600; it keeps that, raised by the setting.
      lengthLimit: 'enforce',
    });
  } catch (error) {
    // addRule throws only for an unknown namespace; anything else is a real fault.
    if (error instanceof Error && error.message.startsWith('unknown memory namespace')) {
      return { ok: false, error: 'unknown_step' };
    }
    throw error;
  }
  if (!added.ok) {
    if (added.error === 'too_long') {
      return { ok: false, error: 'too_long', maxChars: added.maxChars };
    }
    const { existingKey, existingRule, similarity } = added.existing;
    return { ok: false, error: 'near_duplicate', existing: { existingKey, existingRule, similarity } };
  }

  let inserted: LearningCandidate[];
  try {
    inserted = await db
      .insert(learningCandidateSchema)
      .values({
        orgId: opts.orgId,
        stepName: opts.step,
        ruleText,
        polarity,
        memoryType: opts.memoryType ?? null,
        status: 'approved',
        decidedBy: opts.decidedBy,
        decidedAt: new Date(),
        createdMemoryKey: added.rule.key,
      })
      .returning();
  } catch (error) {
    const { removeRule } = await import('@/services/MemoryService');
    await removeRule({ orgId: opts.orgId, key: added.rule.key });
    throw error;
  }
  const candidate = inserted[0]!;
  await trackCandidateDecision(opts.orgId, candidate.id, opts.decidedBy, 'approved', null);
  return { ok: true, candidate, ruleKey: added.rule.key };
}

/* ------------------------------------------------------------------ */
/* Decided cards with their eval evidence                              */
/* ------------------------------------------------------------------ */

export type DecidedCandidateCard = {
  id: number;
  stepName: string;
  ruleText: string;
  status: string;
  memoryType: string | null;
  scopeKind: string | null;
  scopeRef: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  rejectedReason: string | null;
  /** What the decision changed: a new rule, a merge, or a retirement. */
  changeKind: RuleChangeKind;
  /** How many rules a merge or retirement took out of the store. */
  replacedCount: number;
  /** Pass rate of the adoption-triggered eval run, and of the run before it. */
  evalAfterPct: number | null;
  evalBeforePct: number | null;
};

/**
 * The most recent decisions, each with its eval before/after when an adoption
 * triggered a run — the card evidence the plan's Phase 3 asks for.
 * @param orgId
 * @param limit
 */
export async function listDecidedWithEvidence(orgId: string, limit = 8): Promise<DecidedCandidateCard[]> {
  const decided = await db
    .select()
    .from(learningCandidateSchema)
    .where(and(
      eq(learningCandidateSchema.orgId, orgId),
      sql`${learningCandidateSchema.status} <> 'pending'`,
    ))
    .orderBy(desc(learningCandidateSchema.decidedAt))
    .limit(limit);

  const { evalRunSchema } = await import('@/models/Schema');
  const out: DecidedCandidateCard[] = [];
  for (const c of decided) {
    let after: number | null = null;
    let before: number | null = null;
    if (c.evalRunId) {
      const [run] = await db.select().from(evalRunSchema).where(eq(evalRunSchema.id, c.evalRunId));
      const passRate = (run?.metrics as { passRate?: number } | null)?.passRate;
      after = typeof passRate === 'number' ? Math.round(passRate * 100) : null;
      if (run) {
        const [prev] = await db
          .select()
          .from(evalRunSchema)
          .where(and(
            eq(evalRunSchema.orgId, orgId),
            eq(evalRunSchema.datasetId, run.datasetId),
            sql`${evalRunSchema.id} < ${run.id}`,
          ))
          .orderBy(desc(evalRunSchema.id))
          .limit(1);
        const prevRate = (prev?.metrics as { passRate?: number } | null)?.passRate;
        before = typeof prevRate === 'number' ? Math.round(prevRate * 100) : null;
      }
    }
    out.push({
      id: c.id,
      stepName: c.stepName,
      ruleText: effectiveRuleText(c),
      status: c.status,
      memoryType: c.memoryType,
      scopeKind: c.scopeKind,
      scopeRef: c.scopeRef,
      decidedBy: c.decidedBy,
      decidedAt: c.decidedAt,
      rejectedReason: c.rejectedReason,
      changeKind: ruleChangeKind(c),
      replacedCount: c.replacesKeys?.length ?? 0,
      evalAfterPct: after,
      evalBeforePct: before,
    });
  }
  return out;
}
