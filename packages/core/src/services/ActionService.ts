/**
 * ActionService — propose → (gate) → execute connector-write actions.
 *
 * The write counterpart to running a skill. An actor (usually an agent
 * teammate, sometimes a human/token) *proposes* an action; authz decides
 * whether it needs approval (external + low autonomy → yes). Gated actions
 * persist as `action_run` (status `pending`) and surface in the unified review
 * queue as the 4th kind; on approval `executeAction` resolves the source's
 * vault credentials and runs the action. Non-gated actions execute immediately
 * and still record their run for the audit trail.
 *
 * No import of ReviewService here — the queue reads `action_run` directly and
 * dispatches back into `executeAction`/`rejectAction`, keeping the dependency
 * one-directional.
 */

import type { SuggestedDecision } from '@/libs/actions/suggestedDecision';
import type { Action, ActionCaller, ActionContext } from '@/libs/actions/types';
import type { Principal } from '@/services/authz';
import type { StaleView } from '@/services/proposals/staleness';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import { decideExecution } from '@/libs/actions/autoAccept';
import { decidedByMachine } from '@/libs/actions/decider';
import { denialMessage } from '@/libs/actions/denyMatch';
import { failedAttemptsOf, failureRecovery, mayTryAgainAutomatically, withFailedAttempt } from '@/libs/actions/failureRecovery';
import { isManualAction } from '@/libs/actions/manual';
import { isNeverAuto, personDecidesEveryRun } from '@/libs/actions/neverAuto';
import { policyKeyForRun } from '@/libs/actions/policyKey';
import { getAction } from '@/libs/actions/registry';
import { sourceSlugOf } from '@/libs/actions/sourceSlug';
import { isStaleError } from '@/libs/actions/stale';
import { db } from '@/libs/DB';
import { actionRunSchema, projectSchema } from '@/models/Schema';
import { agentSlugFromPrincipal } from '@/services/adoption/attribution';
import { AuthzDeniedError, enforce } from '@/services/authz';
import { withWorkProject, workProjectId } from '@/services/connect/connectionScope';
import { assertOutboundAllowed } from '@/services/crm/outboundPolicy';
import { denialFor } from '@/services/grants/denyLists';
import { getCredentialsForSource } from '@/services/SourceCredentialService';
import { assertWorkspaceRunning, WorkspacePausedError } from '@/services/workspacePause';

export class ActionError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ActionError';
    this.code = code;
  }
}

/**
 * The refusal code for an action only an end user's tap can run
 * (`cardRunnable.tapOnly`) when it cannot run on the tap itself: nothing ran,
 * and nothing was kept to run later.
 */
export const RUNS_ONLY_ON_TAP = 'RUNS_ONLY_ON_TAP';

/**
 * What a tap-only action's refusal says. Fixed and plain: the calling app tells
 * its end user, so it names no gate, pause or earlier failure.
 * @param action - The action.
 */
function runsOnlyOnTapMessage(action: Pick<Action, 'name'>): string {
  return `${action.name} did not run. It runs only at the moment it is tapped and could not run now, so nothing was kept to run later.`;
}

/**
 * Refuse a tap on a tap-only action (`cardRunnable.tapOnly`) that would not run
 * at once: the tap is not the approval, a gate holds the run, or the workspace
 * is paused. Such an action acts for the end user who is there now
 * (`third_party_live_chat.start` opens a chat for them), so a run left waiting and approved
 * later would act for someone who has gone.
 * @param action - The tap-only action.
 * @param orgId - The workspace.
 * @param runsNow - The tap is the approval and no gate holds the run.
 */
async function refuseTapOnlyThatWouldWait(action: Action, orgId: string, runsNow: boolean): Promise<void> {
  if (!runsNow) {
    throw new ActionError(RUNS_ONLY_ON_TAP, runsOnlyOnTapMessage(action));
  }
  // Asked before the run is written: `executeAction` would refuse a paused
  // workspace only after the row exists, and leave it there to run later.
  try {
    await assertWorkspaceRunning(orgId, 'gated_action');
  } catch (error) {
    if (error instanceof WorkspacePausedError) {
      throw new ActionError(RUNS_ONLY_ON_TAP, runsOnlyOnTapMessage(action));
    }
    throw error;
  }
}

/**
 * The state of a single action_run, as any caller sees it.
 *
 * `awaiting_execution` is the hand-off state (`libs/actions/manual.ts`): a
 * person approved the run and the work is now someone's to do outside this
 * process. It is a decided run that is not yet an executed one, and it stays
 * on the open queue until `completeAction` or a rejection closes it.
 */
export type ActionRunResult = {
  runId: number;
  /**
   * `stale` is not a stored state: the run is still pending, because what it
   * was proposed on changed (`Action.stillHolds`) and the person approving it
   * has not yet been told. `stale` says what changed; approving again with
   * `overrideStale` runs it anyway.
   */
  status: 'pending' | 'awaiting_execution' | 'done' | 'failed' | 'rejected' | 'undone' | 'stale';
  result?: Record<string, unknown> | null;
  /** What went wrong, set only when `status` is `failed`. */
  error?: string;
  /**
   * Set only when `status` is `failed`: the action calls this failure safe to
   * repeat and the run has attempts left (`mayTryAgainAutomatically`), so
   * proposing the same run again lets the ladder run it again (TRY AGAIN).
   * Not `failureRecovery().retryable`, which says a person may edit and
   * approve it again.
   */
  canTryAgain?: true;
  /**
   * What changed since it was proposed, when that kept it from running: on
   * `stale` (a person's approval, which they may repeat with
   * `overrideStale`), or on `pending` (an agent's or a clock's approval,
   * which put it back in Review with this line).
   */
  stale?: StaleView;
};

/**
 * What a proposal did, so a caller can say it out loud:
 * - `created` — a new run is in the queue (or ran, if the gate let it).
 * - `refreshed` — an open run (pending, or failed) already existed and now
 *   carries this payload. When the refresh also ran it (the action's own key,
 *   a person's word, or Try again), `status` says how that went.
 * - `already_decided` — a person judged this exact record before; nothing was
 *   written, and `runId` / `status` / `decidedAt` describe that earlier run.
 *
 * Without this every one of those answered `{ runId, status: 'pending' }` and
 * no consumer could tell a fresh card from a refresh, let alone from one a
 * moderator already threw out.
 */
export type ProposeOutcome = 'created' | 'refreshed' | 'already_decided' | 'already_underway';

export type ProposeResult = ActionRunResult & {
  outcome: ProposeOutcome;
  /** When the earlier run was decided. Set on `already_decided` only. */
  decidedAt?: Date | null;
  /** What is already happening, and where to follow it. Set on `already_underway` only. */
  underway?: { line: string; href?: string | null };
  /**
   * What a declared gate found on a person's own action, as lines to relay —
   * advice, never a stop (`services/gates/actionGate.ts`). Absent when no gate
   * read it or it found nothing serious.
   */
  advice?: string[];
};

const DAY_IN_MS = 86_400_000;

/** What blocks a fresh card by default, for an action that opted in at all. */
const DECIDED_STATUSES_THAT_BLOCK = ['done', 'rejected'] as const;

/** What a rejection may still turn down: waiting on a person, a released hand-off, or a failure waiting to be retried or dismissed. */
const REJECTABLE_STATUSES = ['pending', 'awaiting_execution', 'failed'] as const;

/** A chat card's idempotency key starts with this (`libs/actions/cardDedupKey.ts`). */
export const CARD_DEDUP_PREFIX = 'card:';

/** Every status that means a card's run already happened, or is happening. */
const CARD_STATUSES_THAT_BLOCK = ['done', 'rejected', 'undone', 'executing', 'awaiting_execution'] as const;

/**
 * The envelope as the column holds it: a recommendation is either there with
 * its reason, or the keys are absent. The null a caller passes to say "nothing
 * judged this" never reaches storage.
 */
type StoredProposal<T> = Omit<T, 'suggestedDecision' | 'suggestedDecisionReason'> & {
  suggestedDecision?: SuggestedDecision;
  suggestedDecisionReason?: string;
};

/**
 * What a refresh stores on an open run: the action's own `refresh` result when
 * it has one and that result still parses as the action's input, otherwise the
 * new input and proposal whole.
 * @param action - The action being proposed.
 * @param existing - The open run as read under the lock.
 * @param existing.input - Its stored input.
 * @param existing.proposal - Its stored proposal.
 * @param parsed - The new, parsed input.
 * @param proposal - The new proposal in stored shape.
 */
function storedOnRefresh(
  action: Action,
  existing: { input: unknown; proposal: unknown },
  parsed: Record<string, unknown>,
  proposal: Record<string, unknown> | null,
): { input: Record<string, unknown>; proposal: Record<string, unknown> | null } {
  if (!action.refresh) {
    return { input: parsed, proposal };
  }
  const merged = action.refresh(
    { input: (existing.input ?? {}) as Record<string, unknown>, proposal: (existing.proposal ?? null) as Record<string, unknown> | null },
    { input: parsed, proposal },
  );
  const checked = action.inputSchema.safeParse(merged.input);
  return checked.success
    ? { input: checked.data as Record<string, unknown>, proposal: merged.proposal }
    : { input: parsed, proposal };
}

/**
 * A refreshed run carries the basis just read, whatever an action's own
 * `refresh` kept, and no longer carries a stale finding about the old one:
 * re-proposing on the same key is how an overtaken recommendation is redrafted.
 * @param stored - What the refresh stores.
 * @param stored.input - Its input.
 * @param stored.proposal - Its proposal.
 * @param next - The new proposal envelope, with the basis read for it.
 */
function withFreshBasis(
  stored: { input: Record<string, unknown>; proposal: Record<string, unknown> | null },
  next: Record<string, unknown> | null,
): { input: Record<string, unknown>; proposal: Record<string, unknown> | null } {
  if (!stored.proposal) {
    return stored;
  }
  const { stale: _stale, staleCheckedAt: _checked, basis: _basis, basisAt: _basisAt, ...rest } = stored.proposal;
  return {
    input: stored.input,
    // `basisAt` is stamped whenever the action reads a basis, even when the
    // read failed: the redraft is judged from now, not from the first proposal.
    proposal: { ...rest, ...(next?.basis ? { basis: next.basis } : {}), ...(next?.basisAt ? { basisAt: next.basisAt } : {}) },
  };
}

/**
 * The proposal envelope as it should be stored.
 *
 * A reason belongs to a recommendation. An envelope carrying
 * `suggestedDecisionReason` with no `suggestedDecision` would put a sentence
 * arguing for an outcome on a card that recommends none, and every reader —
 * the review card, the agreement metric, a person scrolling the ledger months
 * later — would have to guess which outcome it argued for. Dropping it is the
 * honest answer: nothing is inferred from it, and nothing is stored that
 * cannot be read.
 * @param proposal - The envelope a caller passed, or undefined.
 */
function proposalForStorage<T extends { suggestedDecision?: SuggestedDecision | null; suggestedDecisionReason?: string | null }>(
  proposal: T | undefined,
): StoredProposal<T> | null {
  if (!proposal) {
    return null;
  }
  if (proposal.suggestedDecision) {
    return proposal as StoredProposal<T>;
  }
  // No recommendation: the reason goes with it, and the null itself is not
  // worth storing — a missing key and a stored null read the same everywhere,
  // and the missing key is what every row written before this looked like.
  const { suggestedDecision: _noDecision, suggestedDecisionReason: _dropped, ...rest } = proposal;
  return rest as StoredProposal<T>;
}

/** Where a proposal was made — see `proposeAction`'s `origin`. */
export type ActionOrigin = {
  conversationId?: number | null;
  userId?: string | null;
  byPerson?: boolean;
  /**
   * The end user whose tap started this run (`run_workspace_card` or
   * `talk_to_a_person`), handed to the action as `ctx.caller`. Set by those
   * calls alone: it is not part of any input, so a model's card or written
   * request cannot carry it.
   */
  caller?: ActionCaller;
  /**
   * True when the end user's own tap was the approval (`Action.cardRunnable.tapIsApproval`)
   * and the run went ahead on it. Written by `proposeAction` only for a run it lets through on
   * the tap (`withTapApproval`), never for one held for a person, so a reader of the run can
   * tell no workspace person decided it. Nothing displays it yet.
   */
  approvedByTap?: true;
};

/**
 * The stored envelope with the proposal's origin on it, when it has one.
 * @param proposal - The envelope as `proposalForStorage` shaped it.
 * @param origin - Where it was made.
 */

/**
 * The stored proposal marked as approved by the end user's tap (`ActionOrigin.approvedByTap`),
 * for a run that goes ahead on that tap. A proposal with no origin is returned as is.
 * @param proposal - The proposal as it will be stored.
 */
function withTapApproval<T extends { origin?: ActionOrigin } | null>(proposal: T): T {
  if (!proposal?.origin) {
    return proposal;
  }
  return { ...proposal, origin: { ...proposal.origin, approvedByTap: true } };
}

function withOrigin<T extends Record<string, unknown>>(proposal: T | null, origin: ActionOrigin | undefined): (T & { origin?: ActionOrigin }) | null {
  if (!origin || (!origin.conversationId && !origin.userId)) {
    return proposal;
  }
  return { ...(proposal ?? {}), origin } as T & { origin?: ActionOrigin };
}

/**
 * The run of this dedup key a person already decided, when the action says a
 * repeat proposal should collapse into it.
 *
 * Only actions carrying `dedupAgainstDecided` look here. For the rest, the
 * dedup key names a target rather than one judged record — `gmail.send` keys
 * on the recipient — and treating a decided run as a match would bar that
 * target for good after a single send.
 * @param orgId
 * @param actionId - Scopes the match: a shared key on another action is not this record.
 * @param dedupKey
 * @param config - The action's `dedupAgainstDecided`, absent when it opted out.
 */
async function findDecidedRunForKey(
  orgId: string,
  actionId: string,
  dedupKey: string,
  config: Action['dedupAgainstDecided'],
): Promise<{ id: number; status: 'done' | 'failed' | 'rejected'; decidedAt: Date } | undefined> {
  // A chat card's own key (`card:…`, `cardDedupKey`) is an idempotency key:
  // one card, one run, whatever its status. The card proposes itself when it
  // mounts under done-for-you, and it mounts again when the streamed turn is
  // swapped for the stored one — on 2026-09-25 (walk 20) every such card filed
  // its ask twice, both executed, because an executed run matched neither the
  // open-run refresh nor a decided-run rule the action had not opted into.
  const cardKey = dedupKey.startsWith(CARD_DEDUP_PREFIX);
  if (!config && !cardKey) {
    return undefined;
  }
  const statuses = cardKey
    ? [...CARD_STATUSES_THAT_BLOCK]
    : config?.statuses ?? [...DECIDED_STATUSES_THAT_BLOCK];
  const rows = await db
    .select({
      id: actionRunSchema.id,
      status: actionRunSchema.status,
      decidedBy: actionRunSchema.decidedBy,
      decidedAt: actionRunSchema.decidedAt,
      executedAt: actionRunSchema.executedAt,
      createdAt: actionRunSchema.createdAt,
      result: actionRunSchema.result,
    })
    .from(actionRunSchema)
    .where(and(
      eq(actionRunSchema.orgId, orgId),
      eq(actionRunSchema.actionId, actionId),
      eq(actionRunSchema.dedupKey, dedupKey),
      inArray(actionRunSchema.status, [...statuses]),
    ))
    .orderBy(desc(actionRunSchema.id))
    .limit(20);
  // A MACHINE'S REJECTION DOES NOT STAND. A seat withdrawing its own
  // card, its budget retiring it, or a sweep expiring it says nothing about
  // the record, yet it used to bar the record for good: request #130
  // (2026-09-30) could never be planned again because the product manager had
  // withdrawn an old plan card for it, and every replan was refused as "a
  // person already decided this exact record". A machine-made `done` still
  // counts; the record it produced exists (`decisionStillStands` answers for it).
  const row = cardKey ? rows.at(0) : rows.find(r => r.status !== 'rejected' || !decidedByMachine(r.decidedBy));
  if (!row) {
    return undefined;
  }
  // `decidedAt` is stamped only when a person decided. A run the gate let
  // through carries `executedAt` instead, and `createdAt` is the last resort
  // so the window below always has a date to measure from.
  const decidedAt = row.decidedAt ?? row.executedAt ?? row.createdAt;
  if (!cardKey && config?.reproposeAfterDays !== undefined) {
    const staleAt = decidedAt.getTime() + config.reproposeAfterDays * DAY_IN_MS;
    if (Date.now() >= staleAt) {
      return undefined;
    }
  }
  if (!cardKey && config?.decisionStillStands && !(await config.decisionStillStands(orgId, (row.result ?? null) as Record<string, unknown> | null).catch(() => true))) {
    return undefined;
  }
  return { id: row.id, status: row.status as 'done' | 'failed' | 'rejected', decidedAt };
}

/**
 * Propose an action. Enforces the actor's grant + autonomy gate. If the gate
 * requires approval, records a `pending` action_run and returns it (it now
 * lives in the review queue). Otherwise executes immediately.
 * @param input
 * @param input.orgId
 * @param input.actionId
 * @param input.input
 * @param input.principal
 * @param input.invokedBy
 * @param input.proposal
 * @param input.proposal.confidence
 * @param input.proposal.rationale
 * @param input.proposal.evidence
 * @param input.proposal.agentSlug
 * @param input.proposal.suggestedDecision
 * @param input.proposal.suggestedDecisionReason - One short sentence for why that recommendation.
 * @param input.proposal.suggestedSnoozeUntil
 * @param input.proposal.labels - Payload field names the proposer wrote as a judgement of its own.
 * @param input.dedupKey
 * @param input.expiresAt
 * @param input.conversationAutonomy
 */
/**
 * `defaults.learningEagerness` for this workspace, or null when it authored
 * none (which reads as the shipped default of 7). A missing project row is
 * not an error here: the dial is a preference, and an action must not fail
 * because nobody set one.
 * @param orgId - The project.
 */
async function learningEagernessFor(orgId: string): Promise<number | null> {
  try {
    const [row] = await db
      .select({ learningEagerness: projectSchema.learningEagerness })
      .from(projectSchema)
      .where(eq(projectSchema.id, orgId))
      .limit(1);
    return row?.learningEagerness ?? null;
  } catch {
    return null;
  }
}

/**
 * Propose an action — the one place every agent write lands. A turn the
 * person spent asking a question is read-only (`agents/turnScope.ts`): the
 * write is refused with what to do instead, and a write that lands is counted
 * on the turn.
 * @param input - See {@link proposeActionInTurn}.
 */
export async function proposeAction(input: Parameters<typeof proposeActionInTurn>[0]): Promise<ProposeResult> {
  const { READ_ONLY_RECEIPT, noteWrite, settleTurn, writesRefused } = await import('@/services/agents/turnScope');
  await settleTurn();
  if (writesRefused()) {
    throw new ActionError('read_only_turn', READ_ONLY_RECEIPT);
  }
  const res = await proposeActionInTurn(input);
  if (res.outcome !== 'already_decided') {
    noteWrite();
  }
  return res;
}

async function proposeActionInTurn(input: {
  orgId: string;
  actionId: string;
  input: Record<string, unknown>;
  principal: Principal;
  invokedBy?: string;
  /**
   * Agent-proposal envelope — confidence (0–1), rationale, evidence uris, and
   * the advisory `suggestedDecision` saying what the agent thinks the reviewer
   * should do with this, with one short sentence for why. The recommendation
   * can only ever keep the proposal in the queue (see the guard below); it is
   * never read as a reason to let one run without a person.
   *
   * Anything that sends an envelope must answer the question, and `null` is a
   * real answer: nothing judged this card. Both fields are required so that a
   * producer cannot forget the question, and both may be null so that a
   * producer with no model in the loop is not pushed into inventing a verdict
   * — a fabricated `approve` scores in the agreement rate as though a model
   * had made it, which flatters the agent for a sentence core wrote. A null
   * pair stores neither field and sits outside that rate.
   *
   * `labels` names the payload fields the proposer wrote as a JUDGEMENT rather
   * than read off its source, so the decision can record what the reviewer did
   * with each of them. Names only, never values.
   */
  proposal?: {
    confidence?: number;
    rationale?: string;
    evidence?: string[];
    agentSlug?: string;
    suggestedDecision: SuggestedDecision | null;
    suggestedDecisionReason: string | null;
    suggestedSnoozeUntil?: string;
    labels?: string[];
    scores?: Record<string, number>;
    matchedRules?: Array<{ id: string; title?: string; text: string; evidence?: string }>;
    /** The mission run that proposed it, when a run did. */
    missionRunId?: number;
    /**
     * The workflow run and step that proposed it (`services/workflows/actionSteps.ts`):
     * when the run is decided, executed or fails, that step hears it and the run moves.
     */
    workflow?: { runId: number; step: string };
  };
  /**
   * Upsert key for agent-suggested actions — (object type + id + action slug).
   * If a PENDING action_run already exists for (orgId, dedupKey), it is
   * UPDATED in place (input/proposal/expiry refreshed) instead of duplicated.
   */
  dedupKey?: string;
  /** When this suggestion goes stale (drops from the queue/brief). */
  expiresAt?: Date;
  /**
   * The rung of the conversation this came from, when it came from one. A
   * thread a person set to "ask before acting" keeps its word: nothing from
   * it runs on its own, whatever the kind's policy says.
   */
  conversationAutonomy?: 'ask' | 'act';
  /**
   * Where the proposal was made, when it was made in a conversation: the
   * thread and the person whose turn it was. Stored on the envelope and handed
   * to the action on execute (`ctx.origin`), so a record it files can say it
   * was asked for in chat (backlog 038: a P1 filed there starts its build).
   */
  origin?: ActionOrigin;
  /**
   * Core's own step (the factory's automatic starts, a QA send-back retry):
   * the action's `internalInput` fields are kept. Every other caller — a
   * model's card or tool call, a person's tap, the API — has them removed.
   */
  internal?: boolean;
  /** What the proposing agent turn has read, for a gate's `readThisTurn` (`ActionContext.turn`). */
  turn?: ActionContext['turn'];
  /**
   * Hold this run for a person whatever the trust ladder says, with the reason
   * the card gives. A workflow step holds an outward or irreversible action
   * this way (`libs/actions/outward.ts`). Only ever keeps a run waiting.
   */
  hold?: string;
  /**
   * The end user's tap approved this run (`Action.cardRunnable.tapIsApproval`), so it is not
   * queued behind the autonomy ladder or the agent-confidence rule. A declared gate's hold
   * and the action's own checks still apply, and a run already waiting for a person (a gate
   * held it, or it failed in a way the action does not call safe to repeat) stays waiting. Set only by `proposeEndUserRun`,
   * never for an action on the never-auto list (`isNeverAuto`).
   */
  approvedByTap?: boolean;
  /**
   * The agent whose grants deny list applies, said outright when the
   * principal's id does not say it: a durable flow with no agent proposes as
   * `agent:workflow`, which is the flow engine and not an agent, so it passes
   * null. Absent: the agent principal, else `proposal.agentSlug`.
   */
  actingAgent?: string | null;
}): Promise<ProposeResult> {
  const action = getAction(input.actionId);
  let storedProposal = withOrigin(proposalForStorage(input.proposal), input.origin);
  // Proposed in a project's work: it runs as that project's work when it is
  // approved later, with that project's connections (`connectionScope.ts`).
  const proposedFor = workProjectId();
  if (proposedFor !== null) {
    storedProposal = { ...(storedProposal ?? {}), workProjectId: proposedFor } as typeof storedProposal;
  }
  if (!action) {
    throw new ActionError('UNKNOWN_ACTION', `No registered action: ${input.actionId}`);
  }
  // An action only an end user's tap can run (`cardRunnable.tapOnly`) is never
  // filed without one: nobody approving it in Review could make it work.
  if (action.cardRunnable?.tapOnly && !input.origin?.caller) {
    throw new ActionError('VALIDATION_FAILED', `${action.name} runs only when an end user taps it in an app's chat, so it cannot be filed for approval. Offer it as a card in that app's chat instead.`);
  }
  // A schema violation (missing `dedupOn`, a payload the type's shape
  // rejects, …) is the caller's mistake, not a server fault. Every caller of
  // `proposeAction` — the agent's `propose_action` tool, the write API, the
  // review router — only ever reads `.message` off whatever this throws, and
  // a raw `ZodError.message` is its issues array JSON-stringified, which
  // buries a carefully worded validation message (see
  // `objects-propose-candidate.ts`'s `superRefine`) inside brace-and-quote
  // noise. Re-throwing as an `ActionError` with the issue text joined plainly
  // is what actually reaches the caller as a sentence they can act on.
  let parsed;
  try {
    parsed = action.inputSchema.parse(input.internal ? input.input : withoutInternalInput(action, input.input));
  } catch (error) {
    if (error instanceof ZodError) {
      // Each problem names its field: "expected string, received undefined" four times over told an agent
      // nothing it could fix, and it sent the same wrong shape five times (2026-11-10).
      throw new ActionError('VALIDATION_FAILED', error.issues.map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message)).join('; '));
    }
    throw error;
  }
  // Canonical dedup: when the proposer passes no key, the action derives one
  // from the parsed input — so an agent proposing the same call twice collapses
  // into the deterministic job's old behaviour instead of stacking queue items.
  // An action whose key names its one subject (`ownsDedupKey`) keeps it
  // whatever key the caller brought: a card's label hash is not an identity.
  const dedupKey = action.ownsDedupKey
    ? action.dedupKeyFor?.(parsed) ?? input.dedupKey
    : input.dedupKey ?? action.dedupKeyFor?.(parsed);

  // Authorised BEFORE anything is written. The refresh path below updates a
  // pending row and calls the action's `onProposed`, which can touch a domain
  // record — deciding permission after that would let an ungranted caller
  // rewrite what a reviewer is about to decide on.
  //
  // The grants deny list is read with the parsed input, so an entry naming
  // one kind of change (`org.change.hire_agent`) or one MCP server refuses
  // that filing before it becomes a card (`libs/actions/denyList.ts`).
  const actingAgent = input.actingAgent !== undefined ? input.actingAgent : actingAgentForProposal(input.principal, input.proposal?.agentSlug);
  const denied = await denialFor(input.orgId, action, parsed as Record<string, unknown>, actingAgent);
  let decision;
  try {
    decision = enforce(
      input.principal,
      { kind: 'action', action: action.grant, external: action.external, approvalRequired: action.approvalRequired, scope: { orgId: input.orgId }, denied },
      'mutate',
    );
  } catch (e) {
    if (e instanceof AuthzDeniedError) {
      throw new ActionError('FORBIDDEN', e.decision.denied ? denialMessage(action.id, e.decision.denied) : `Not allowed to run ${action.id}: ${e.decision.reason}`);
    }
    throw e;
  }

  // The action's own last word, before any row exists. Tenant state the input
  // schema cannot check lives here, and refusing costs the caller nothing but
  // a message it can act on.
  // What was asked for is already happening: say so, start nothing, refuse nothing.
  // Whose decision it is, by the principal: an agent's proposal is the
  // agent's, whoever's thread it was filed in (`ActionContext.proposedBy`).
  const proposedBy = input.principal.kind === 'agent' ? input.principal.id : (input.invokedBy ?? input.principal.id);
  const underway = await action.underway?.(
    { orgId: input.orgId, invokedBy: input.invokedBy ?? input.principal.id, proposedBy, ...(input.turn ? { turn: input.turn } : {}) },
    parsed,
  );
  if (underway) {
    return { runId: 0, status: 'done', outcome: 'already_underway', underway };
  }
  const refusal = await action.precheck?.(
    { orgId: input.orgId, invokedBy: input.invokedBy ?? input.principal.id, proposedBy, ...(input.turn ? { turn: input.turn } : {}) },
    parsed,
  );
  if (refusal) {
    throw new ActionError('VALIDATION_FAILED', refusal);
  }

  // DECLARED GATES ON WHAT GOES OUT (`services/gates/actionGate.ts`). A plugin
  // that declares a gate on this action has a critic read what it would
  // publish before anything is queued or run, and routes on the typed
  // findings: back to the agent that wrote it once, then to a person. A
  // person's own word is never stopped — what the gate found is advice on it.
  const { gateProposal, gateSubjectKey, recordGateReturn } = await import('@/services/gates/actionGateRun');
  // A chat card's key names the card, not the work — a revision is a new card — so it counts by proposer.
  const gateSubject = gateSubjectKey(action.id, dedupKey?.startsWith(CARD_DEDUP_PREFIX) ? null : dedupKey, input.invokedBy ?? input.principal.id);
  const gate = await gateProposal({
    orgId: input.orgId,
    action,
    parsed: parsed as Record<string, unknown>,
    onPersonsWord: input.principal.kind !== 'agent',
    authorAgentSlug: agentSlugFromPrincipal(proposedBy) ?? input.proposal?.agentSlug ?? null,
    subjectKey: gateSubject,
  });
  if (gate?.returned) {
    await recordGateReturn({ orgId: input.orgId, actionId: action.id, input: parsed as Record<string, unknown>, proposal: storedProposal as Record<string, unknown> | null, invokedBy: input.invokedBy ?? input.principal.id, subjectKey: gateSubject, record: gate.returned.record, records: gate.records });
    throw new ActionError('RETURNED_FOR_REVISION', gate.returned.message);
  }
  if (gate && gate.records.length > 0) {
    storedProposal = { ...(storedProposal ?? {}), gates: gate.records } as typeof storedProposal;
  }
  // The proposal's own title, when the action can name it better than its input does.
  const named = await action.proposalTitle?.({ orgId: input.orgId, invokedBy: input.invokedBy ?? input.principal.id, proposedBy, ...(input.turn ? { turn: input.turn } : {}) }, parsed).catch(() => null);
  if (named?.trim()) {
    storedProposal = { ...(storedProposal ?? {}), title: named.trim().slice(0, 200) } as typeof storedProposal;
  }
  const gateHold = (input.principal.kind === 'agent' ? gate?.hold ?? null : null) ?? (input.hold?.trim() || null);
  const gateAdvice = gate && gate.advice.length > 0 ? { advice: gate.advice } : {};

  // Upsert-by-key: a re-surfaced owed action updates its existing OPEN row
  // rather than stacking duplicates in the queue. A still-open card always
  // wins — it is the one a moderator can still act on. `failed` counts as
  // open now that failed cards stay in the queue for retry: a fresh proposal
  // supersedes the failed attempt and the card goes back to reviewable.
  //
  // Scoped to this action as well as the key. A caller may pass any
  // `dedupKey` over the API, so two actions can share one; matching on the
  // key alone would rewrite the other action's row with this input and run
  // this action's `onProposed` against a run it does not own.
  // A key the action itself does not trust (a candidate missing one of its
  // identity fields) is shared by every filing missing that same field, so it
  // answers for no one record: it neither refreshes an open card nor stands
  // behind a decided one. Refreshing on it rewrote whichever record the first
  // such card had made (#124, 2026-09-30); such a filing is a new card.
  // Whose decision it is, the same for a fresh run and a refreshed one: an
  // agent's proposal rides the ladder; a person's own (their word, a token)
  // runs within their autonomy.
  const gated = (!input.approvedByTap && (decision.gate === 'approve'
    || (input.principal.kind === 'agent' && typeof input.proposal?.confidence === 'number')))
  || gateHold !== null;
  // A TAP-ONLY ACTION RUNS ON ITS TAP OR NOT AT ALL: never left waiting in
  // Review, where an approval hours later would act for an end user who has gone.
  if (action.cardRunnable?.tapOnly) {
    await refuseTapOnlyThatWouldWait(action, input.orgId, input.approvedByTap === true && !gated);
  }
  // WHAT THE RECOMMENDATION ASSUMES, read now, for the check made when it is
  // decided (`Action.basisFor`, `services/proposals/staleness.ts`). Only for a
  // run that will wait for a decision: one that runs now is checked by nothing.
  // A failed read stores no basis and never blocks the proposal.
  if (gated && action.basisFor) {
    const { captureBasis } = await import('@/services/proposals/staleness');
    const read = await captureBasis(action, { orgId: input.orgId, invokedBy: input.invokedBy ?? input.principal.id, proposedBy }, parsed as Record<string, unknown>);
    if (read) {
      storedProposal = { ...(storedProposal ?? {}), ...(read.basis ? { basis: read.basis } : {}), basisAt: read.basisAt } as typeof storedProposal;
    }
  }
  const keyIdentifiesOneRecord = action.dedupAgainstDecided?.keyIsTrustworthy?.(parsed) ?? true;
  if (dedupKey && keyIdentifiesOneRecord) {
    const refreshed = await db.transaction(async (tx) => {
      const lookup = tx
        .select({ id: actionRunSchema.id, input: actionRunSchema.input, proposal: actionRunSchema.proposal, status: actionRunSchema.status, error: actionRunSchema.error, result: actionRunSchema.result, executedAt: actionRunSchema.executedAt })
        .from(actionRunSchema)
        .where(and(
          eq(actionRunSchema.orgId, input.orgId),
          eq(actionRunSchema.actionId, action.id),
          eq(actionRunSchema.dedupKey, dedupKey),
          inArray(actionRunSchema.status, ['pending', 'failed']),
        ))
        .limit(1);
      // An action that merges into the stored payload reads it under a row
      // lock: a sync proposes several documents at once, and two of them can
      // refresh the same run.
      const [existing] = action.refresh ? await lookup.for('update') : await lookup;
      if (!existing) {
        return null;
      }
      const stored = withFreshBasis(storedOnRefresh(action, existing, parsed as Record<string, unknown>, storedProposal), storedProposal);
      // A failed run coming back keeps the failure it is leaving behind, in
      // `result.failedAttempts`, the way an edit of a failed run does below:
      // clearing `error` alone would erase that it ever failed.
      const failed = existing.status === 'failed';
      // The failures so far are the ones already set aside plus the one on the run now.
      const failedSafeToRetry = failed && mayTryAgainAutomatically(action, existing.error, failedAttemptsOf(existing.result).length + 1);
      // A tap-only action's run comes back only for Try again, which runs it
      // below; any other refresh would leave it waiting for a person.
      if (action.cardRunnable?.tapOnly && !failedSafeToRetry) {
        throw new ActionError(RUNS_ONLY_ON_TAP, runsOnlyOnTapMessage(action));
      }
      await tx
        .update(actionRunSchema)
        .set({
          status: 'pending',
          error: null,
          ...(failed ? { result: withFailedAttempt(existing.result, existing.error, existing.executedAt) } : {}),
          input: stored.input,
          proposal: stored.proposal as never,
          expiresAt: input.expiresAt ?? null,
          // The refresh is the completion edge of a regeneration: the new
          // payload landing on the same pending run clears the in-flight
          // stamp, whichever path (scoped turn or full agent pass) produced
          // it, and the card re-enables in place.
          regeneratingSince: null,
          regenerateNote: null,
          // A redraft that landed supersedes whatever failure the last one
          // left on the run.
          regenerateError: null,
          // A refreshed card is open work again, so it carries no decision.
          // A run the ladder approved whose execution failed can be
          // re-proposed on the same dedup key and comes back to `pending`
          // here; leaving the old stamp on it would show a reviewer a pending
          // card that claims an agent already approved it, and would put an
          // undecided run into the auto-approved audit list and the
          // auto-approval count.
          approvedByAgent: null,
          decidedBy: null,
          decidedAt: null,
        })
        .where(eq(actionRunSchema.id, existing.id));
      return { id: existing.id, input: stored.input, proposal: stored.proposal, failedSafeToRetry };
    });
    if (refreshed) {
      // Keep the action's own domain row in step with the refreshed payload.
      // `onProposed` is documented idempotent precisely so it can run here as
      // well as on first creation; without this a re-proposed candidate would
      // show the reviewer a stale record.
      await action.onProposed?.(
        { orgId: input.orgId, invokedBy: input.invokedBy ?? input.principal.id },
        refreshed.input,
        refreshed.id,
      );
      // ONE RUN PER SUBJECT, JUDGED AS THE NEW PROPOSAL. When the key is the
      // action's own, the proposal that just merged in would have been its
      // own run a moment ago, and the ladder would have judged it: it still
      // is, so merging never costs a proposal the done-for-you it earned.
      // TRY AGAIN. The same holds for a run that failed in a way the action
      // says is safe to repeat (`retryableFailure`), while it has attempts
      // left (`MAX_AUTOMATIC_ATTEMPTS`): the ladder that let the first
      // proposal run judges this one too, rather than the failure always
      // sending it to a person. With no confidence, a gate hold, or a ladder
      // that says wait, it stays pending in Review like any refresh.
      // A tap that is itself the approval skips this: its Try again runs below, marked as the tap's.
      if ((action.ownsDedupKey || refreshed.failedSafeToRetry) && !input.approvedByTap && input.principal.kind === 'agent' && typeof input.proposal?.confidence === 'number' && gateHold === null) {
        const verdict = await ladderVerdict(input.orgId, action, refreshed.input as Record<string, unknown>, input.proposal, input.conversationAutonomy);
        if (verdict.mode === 'execute') {
          await stampAutoApproval(refreshed.id, (refreshed.proposal ?? null) as Record<string, unknown> | null, verdict, input.invokedBy ?? input.principal.id, input.proposal?.agentSlug);
          return { ...await executeAction(refreshed.id, input.orgId), outcome: 'refreshed' };
        }
      }
      // A PERSON'S WORD RUNS THE CARD THAT WAS WAITING (FE-130, 2026-10-02:
      // "continue the existing branch and build it" matched the build card
      // already up, refreshed it, and left it pending with "nothing runs
      // until you approve it"). Not gated, it executes as a fresh run would.
      // A TAP APPROVES A FRESH RUN, NOT ONE ALREADY ON THE TABLE
      // (`approvedByTap`). The only existing run a tap may run again is one
      // whose failure the action calls safe to repeat, with attempts left
      // (Try again, capped by `MAX_AUTOMATIC_ATTEMPTS`). Any other open run is
      // waiting for a person: after a failure that is not safe to repeat (what
      // the fixed failure text tells the end user), or a gate hold. Reading
      // only "did it just fail" would let the tap after that one, which finds
      // the run `pending`, run it anyway.
      const tapMayRunExistingRun = input.approvedByTap !== true || refreshed.failedSafeToRetry;
      if (!gated && tapMayRunExistingRun) {
        await db.update(actionRunSchema).set({
          status: 'approved',
          // Only a run the tap itself lets through is marked as approved by it.
          ...(input.approvedByTap ? { proposal: sql`jsonb_set(${actionRunSchema.proposal}, '{origin,approvedByTap}', 'true'::jsonb)` } : {}),
        }).where(eq(actionRunSchema.id, refreshed.id));
        return { ...await executeAction(refreshed.id, input.orgId), outcome: 'refreshed', ...gateAdvice };
      }
      return { runId: refreshed.id, status: 'pending', outcome: 'refreshed', ...gateAdvice };
    }

    // Nothing open, but a person may have judged this exact record already.
    // Actions that opted in stop here rather than putting the same card back
    // in front of them — a listing page re-read every week would otherwise
    // re-propose everything ever approved or rejected on it.
    //
    // Note what this drops: a payload that changed since the decision is not
    // written anywhere and nobody is told. See `dedupAgainstDecided` in
    // `libs/actions/types.ts` for why that trade is made and what an action
    // can do instead.
    // A key the action itself does not trust — a candidate missing one of
    // its identity fields — must not answer for a record nobody has seen.
    const decided = keyIdentifiesOneRecord
      ? await findDecidedRunForKey(input.orgId, action.id, dedupKey, action.dedupAgainstDecided)
      : undefined;
    if (decided) {
      return { runId: decided.id, status: decided.status, outcome: 'already_decided', decidedAt: decided.decidedAt };
    }
  }

  // An AGENT'S proposal that CARRIES A CONFIDENCE is judged by the ladder
  // below — the done-for-you decision (confidence against the kind's bar) is
  // what lets it run at once, never the caller's autonomy alone. Until the
  // first internal kinds (`wiki.write_page`, `plugin.enable`) every registered
  // action was `external: true`, so the authz gate and this rule agreed; an
  // internal kind proposed at working autonomy came back `within-autonomy`
  // and executed at 0.45 confidence past a 0.6 bar (found 2026-09-18). A
  // machine run with no envelope, and a person or token holding the grant,
  // still write within their autonomy as before.
  const [run] = await db
    .insert(actionRunSchema)
    .values({
      orgId: input.orgId,
      actionId: action.id,
      input: parsed as Record<string, unknown>,
      status: gated ? 'pending' : 'approved',
      invokedBy: input.invokedBy ?? input.principal.id,
      sourceSlug: sourceSlugOf(action, parsed as Record<string, unknown>),
      proposal: (input.approvedByTap && !gated ? withTapApproval(storedProposal) : storedProposal) as never,
      dedupKey: dedupKey ?? null,
      expiresAt: input.expiresAt ?? null,
    })
    .returning({ id: actionRunSchema.id });

  // Back-link the fresh run onto the domain record it reviews. Runs before the
  // gate resolves so the link exists whether the run stays pending or executes.
  await action.onProposed?.(
    { orgId: input.orgId, invokedBy: input.invokedBy ?? input.principal.id },
    parsed,
    run!.id,
  );

  if (gated) {
    // Never-auto guard (safety invariant): these ALWAYS require an explicit
    // human approve, no matter what trust rules exist.
    //   - an outbound send to a real person (gmail.send, or any external action
    //     carrying the send_email grant) — a misconfigured or over-eager
    //     threshold must never be able to fire an email on its own;
    //   - discovery.review_proposal — approving it starts the follow-up
    //     workflow, which drafts an email in the seller's voice. Supervised v1
    //     means a human confirms every detected discovery call, and that is the
    //     calibration data 020 is built on; auto-approving would both skip the
    //     human and poison the feedback signal.
    //   - personalization.enroll — approving it enrolls a real lead into a
    //     HubSpot sequence that sends real email. No trust rule can release
    //     an enrollment without a human.
    //   - objects.propose_candidate — approving an extracted record is what
    //     lets it be published outside. The whole moderation loop exists so a
    //     human sees every candidate; a confidence threshold that cleared them
    //     automatically would empty the queue without anyone reading it.
    // Deliberately not configurable; revisit only once UC5 trust reporting
    // exists and a human opts in explicitly. Fails safe — it can only keep the
    // item in the review queue, never release it.
    // The list itself lives in `libs/actions/neverAuto.ts` so the autonomy
    // ladder reads the same one and never offers a promotion this gate refuses.
    // A gate that held it for a person wins over every rung: the findings are on the card.
    const verdict: Awaited<ReturnType<typeof ladderVerdict>> = gateHold !== null
      ? { mode: 'ask', reason: gateHold, threshold: null, source: 'held' }
      : await ladderVerdict(input.orgId, action, parsed as Record<string, unknown>, input.proposal, input.conversationAutonomy);
    if (verdict.mode === 'execute') {
      await stampAutoApproval(run!.id, storedProposal, verdict, input.invokedBy ?? input.principal.id, input.proposal?.agentSlug);
      // Deliberately NOT written to the adoption stream. Adoption measures what
      // people do, and an agent actor on a `review.%` event would count itself
      // as an active user and as an interaction, inflating the very numbers the
      // screen exists to report. The count comes off this column instead
      // (`AdoptionService.countAutoApprovals`), which is the system of record
      // for the decision and is indexed for exactly that question.
      return { ...await executeAction(run!.id, input.orgId), outcome: 'created', ...gateAdvice };
    }
    return { runId: run!.id, status: 'pending', outcome: 'created', ...gateAdvice };
  }
  return { ...await executeAction(run!.id, input.orgId), outcome: 'created', ...gateAdvice };
}

/**
 * The input with the action's core-only fields removed (`internalInput`).
 * @param action - The action.
 * @param raw - The caller's input.
 */
export function withoutInternalInput(action: Action, raw: Record<string, unknown>): Record<string, unknown> {
  const internal = action.internalInput ?? [];
  if (internal.length === 0 || !raw || typeof raw !== 'object') {
    return raw;
  }
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !internal.includes(k)));
}

/**
 * Stamp the ladder's approval on a run it is about to execute.
 * @param runId - The run.
 * @param storedProposal - Its envelope as stored.
 * @param verdict - The ladder's answer.
 * @param verdict.threshold - The bar it cleared.
 * @param verdict.reason - Why.
 * @param verdict.source - Which rule.
 * @param caller - `invokedBy`, or the principal's id.
 * @param envelopeAgent - The agent the envelope names.
 */
async function stampAutoApproval(
  runId: number,
  storedProposal: Record<string, unknown> | null,
  verdict: { threshold?: number | null; reason: string; source: string },
  caller: string,
  envelopeAgent: string | undefined,
): Promise<void> {
  // Who to credit with the decision. An in-process agent turn stamps
  // `agent:<slug>` on the proposing principal; a proposal made over the API
  // stamps its caller there and names the agent in the envelope instead, so
  // both have to be read. Neither knowing it means the ladder itself is
  // the decider — the honest answer, rather than crediting an agent we
  // cannot name.
  const decidingAgent = agentSlugFromPrincipal(caller) ?? envelopeAgent;
  await db
    .update(actionRunSchema)
    .set({
      proposal: {
        ...(storedProposal ?? {}),
        autoApproved: true,
        autoApprovedThreshold: verdict.threshold ?? undefined,
        autoApprovedReason: verdict.reason,
        autoApprovedBy: verdict.source,
      } as never,
      // `approvedByAgent` is the system of record for who decided; the
      // envelope key above predates it and is kept so runs written before
      // the column landed still read as auto-approved.
      //
      // Stamping the decision fields here is what makes "did a decision
      // happen" one question instead of two: before this, an auto-approved
      // run left `decidedBy` and `decidedAt` empty and was indistinguishable
      // from one nobody had touched.
      approvedByAgent: true,
      decidedBy: decidingAgent ? `agent:${decidingAgent}` : 'trust-ladder',
      decidedAt: new Date(),
    })
    .where(eq(actionRunSchema.id, runId));
}

/**
 * THE LADDER'S ANSWER for one gated proposal, without writing anything: does
 * it execute on its own, or wait for a person? The one reading
 * `proposeAction` acts on, and the one a caller asks before counting a
 * proposal against a person's attention (`willExecuteOnItsOwn`).
 *
 * Never-auto guard (safety invariant): an outbound send to a real person,
 * discovery.review_proposal, personalization.enroll and an extracted
 * objects.propose_candidate ALWAYS require an explicit human approve, no
 * matter what trust rules exist (the list lives in `libs/actions/neverAuto.ts`
 * so the autonomy ladder reads the same one). An agent that recommended
 * anything other than approval does not get the ladder to run its work
 * anyway. Both fail safe: they can only keep an item for a person.
 * @param orgId - Tenant.
 * @param action - The action.
 * @param parsed - Its parsed input.
 * @param proposal - The envelope.
 * @param conversationAutonomy - The thread's own rung, when it has one.
 */
export async function ladderVerdict(
  orgId: string,
  action: Action,
  parsed: Record<string, unknown>,
  proposal: { confidence?: number; suggestedDecision?: SuggestedDecision | null } | undefined,
  conversationAutonomy: 'ask' | 'act' | undefined,
): Promise<ReturnType<typeof decideExecution>> {
  // THE ACTION SAYS A PERSON DECIDES (`approvalRequired`, `requiresReviewDecision`):
  // no rung, trust rule, confidence or exception below releases it (2026-10-30:
  // the flag used to make a run wait for a decision the ladder could then make).
  if (personDecidesEveryRun(action)) {
    return { mode: 'ask', reason: 'a person decides every run of this kind', threshold: null, source: 'never-auto' };
  }
  if (isNeverAuto(action) && !(await internalRecord(orgId, action.id, parsed))) {
    return { mode: 'ask', reason: 'held at approval by the platform', threshold: null, source: 'never-auto' };
  }
  if (proposal?.suggestedDecision === 'reject' || proposal?.suggestedDecision === 'snooze') {
    return { mode: 'ask', reason: `the agent itself advised "${proposal.suggestedDecision}"`, threshold: null, source: 'advice' };
  }
  // The record's own hard stop: no trust rule, rung or confidence releases it. Fails safe.
  if (action.holdForPerson) {
    const held = await action.holdForPerson({ orgId }, parsed).catch(() => 'its hold could not be read, so it waits for a person');
    if (held) {
      return { mode: 'ask', reason: held, threshold: null, source: 'held' };
    }
  }
  // Done for you, by default (`libs/actions/autoAccept.ts`): a reversible,
  // low-risk kind runs on its own above its bar; an automating rung runs at
  // its trust rule's floor; everything else waits for a person. The ladder's
  // key is the one for THIS input (`objects.update_meta` → `objects.update_meta.<objectType>`).
  const policyKey = policyKeyForRun(action.id, parsed);
  const { effectivePolicy } = await import('@/services/autonomy/AutonomyService');
  const policy = await effectivePolicy(orgId, policyKey);
  const learningEagerness = action.selfImproving === true ? await learningEagernessFor(orgId) : null;
  return decideExecution({
    actionId: policyKey,
    confidence: proposal?.confidence,
    // "Reversible" is `undo` for a kind that runs here, and the hand-off's
    // own word for one that runs elsewhere.
    reversible: action.undo !== undefined || action.manual?.reversible === true,
    neverAuto: false,
    suggestedDecision: proposal?.suggestedDecision ?? null,
    rung: policy.rung,
    riskTier: policy.riskTier,
    minConfidence: policy.minConfidence,
    explicit: policy.policy !== null || policy.trustRule !== null,
    conversationAutonomy,
    selfImproving: action.selfImproving === true,
    learningEagerness,
  });
}

/**
 * Would this proposal execute on its own — never landing in Review for a
 * person — if it were proposed now? Read-only. The proposal budget asks this
 * before refusing an agent for having too much waiting in Review: a proposal
 * that runs within bounds adds nothing to what a person owes (backlog 038:
 * the planner was refused filing a plan the trust bar would have filed).
 * @param opts - What `proposeAction` would be given.
 * @param opts.orgId - Tenant.
 * @param opts.actionId - The action.
 * @param opts.input - Its input, unparsed.
 * @param opts.principal - Who proposes.
 * @param opts.proposal - The envelope.
 * @param opts.proposal.confidence - The confidence.
 * @param opts.proposal.suggestedDecision - The recommendation.
 */
export async function willExecuteOnItsOwn(opts: { orgId: string; actionId: string; input: Record<string, unknown>; principal: Principal; proposal?: { confidence?: number; suggestedDecision?: SuggestedDecision | null } }): Promise<boolean> {
  const action = getAction(opts.actionId);
  const parsed = action?.inputSchema.safeParse(opts.input);
  if (!action || !parsed?.success) {
    return false;
  }
  // A denied action never runs on its own: proposing it is refused too.
  const denied = await denialFor(opts.orgId, action, parsed.data as Record<string, unknown>, actingAgentForProposal(opts.principal, undefined));
  let decision;
  try {
    decision = enforce(opts.principal, { kind: 'action', action: action.grant, external: action.external, approvalRequired: action.approvalRequired, scope: { orgId: opts.orgId }, denied }, 'mutate');
  } catch {
    return false;
  }
  const gated = decision.gate === 'approve' || (opts.principal.kind === 'agent' && typeof opts.proposal?.confidence === 'number');
  if (!gated) {
    return true;
  }
  return (await ladderVerdict(opts.orgId, action, parsed.data as Record<string, unknown>, opts.proposal, undefined)).mode === 'execute';
}

/**
 * Whether the workspace's trust bar for this action clears at this
 * confidence — the ladder's own verdict (`ladderVerdict`), for a caller
 * inside an action that decides a second thing on the same bar: a ruling
 * answering itself with its recommended option (`ask.file`). Read-only;
 * never a threshold of its own.
 * @param opts - The action and what the bar is asked about.
 * @param opts.orgId - Tenant.
 * @param opts.actionId - The action whose bar applies.
 * @param opts.input - Its input, unparsed.
 * @param opts.confidence - How sure the proposer is.
 */
export async function clearsTrustBar(opts: { orgId: string; actionId: string; input: Record<string, unknown>; confidence: number }): Promise<boolean> {
  const action = getAction(opts.actionId);
  const parsed = action?.inputSchema.safeParse(opts.input);
  if (!action || !parsed?.success) {
    return false;
  }
  const verdict = await ladderVerdict(opts.orgId, action, parsed.data as Record<string, unknown>, { confidence: opts.confidence, suggestedDecision: 'approve' }, undefined);
  return verdict.mode === 'execute';
}

/**
 * A run a workflow step proposed has settled (done, failed, turned down): the
 * step hears it, and its run moves on (`services/workflows/actionSteps.ts`).
 * Fire and forget: the action's outcome is already written, and a workflow
 * that cannot move says so on its own run.
 * @param orgId - The workspace.
 * @param runId - The action run.
 * @param proposal - Its stored proposal, which names the workflow step.
 */
function tellWorkflow(orgId: string, runId: number, proposal: unknown): void {
  const link = (proposal as { workflow?: { runId?: unknown } } | null)?.workflow;
  if (!link || typeof link.runId !== 'number') {
    return;
  }
  void import('@/services/workflows/actionSteps')
    .then(m => m.onWorkflowActionSettled(orgId, runId))
    .catch((err: Error) => console.warn('[ActionService] a workflow did not hear its action settle', { runId, message: err.message }));
}

/**
 * Execute a proposed action (called on approval, or directly for non-gated).
 * Resolves the source's vault credentials, runs the action, records the result.
 * @param runId
 * @param orgId
 * @param opts
 * @param opts.reviewedBy - The human who approved, when it came through review.
 * @param opts.externalRef
 * @param opts.externalRef.system
 * @param opts.externalRef.id
 * @param opts.overrideStale
 * @param opts.staleChecked
 * @param opts.staleFingerprint
 * @param opts.staleGate
 * @param opts.staleGate.proceed
 */
export async function executeAction(
  runId: number,
  orgId: string,
  opts?: {
    reviewedBy?: string;
    /** The downstream record the approver created, to link to the domain row. */
    externalRef?: { system: string; id: string };
    /**
     * The person was told what changed since this was proposed and runs it
     * anyway ("Proceed anyway"). The check is made again: it runs only if it
     * finds exactly what they were shown (`staleFingerprint`, else the finding
     * stored on the run); anything new answers `stale` again. Recorded on the
     * result and handed to the action as `ctx.proceededPast`. Ignored for a
     * machine's approval.
     */
    overrideStale?: boolean;
    /** The finding the person proceeded past, as the STALE answer named it (`StaleView.fingerprint`). */
    staleFingerprint?: string;
    /**
     * The caller already made the person's check a moment ago
     * (`ReviewService.decide`, `gateApprove`) and it let the run through, so
     * it is not made twice.
     */
    staleGate?: { proceed: StaleView | null };
  },
): Promise<ActionRunResult> {
  return withWorkProject(await runWorkProject(orgId, runId), () => executeActionInScope(runId, orgId, opts));
}

/**
 * The project a run was proposed in (`proposal.workProjectId`), so approving
 * it later runs it as that project's work; undefined when it was proposed in
 * none, which leaves the approver's own scope.
 * @param orgId - The workspace.
 * @param runId - The run.
 */
async function runWorkProject(orgId: string, runId: number): Promise<number | undefined> {
  const [row] = await db.select({ proposal: actionRunSchema.proposal }).from(actionRunSchema).where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId))).limit(1);
  const id = (row?.proposal as { workProjectId?: unknown } | null | undefined)?.workProjectId;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : undefined;
}

async function executeActionInScope(
  runId: number,
  orgId: string,
  opts?: Parameters<typeof executeAction>[2],
): Promise<ActionRunResult> {
  const [run] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, runId)).limit(1);
  if (!run || run.orgId !== orgId) {
    throw new ActionError('NOT_FOUND', `action_run ${runId} not found for org ${orgId}`);
  }
  const action = getAction(run.actionId);
  if (!action) {
    throw new ActionError('UNKNOWN_ACTION', `No registered action: ${run.actionId}`);
  }
  // `pending` is the review queue's approve, `approved` is a run the gate let
  // straight through, and `failed` is a standing approval whose execution
  // threw — retrying it honors the decision rather than overriding one. Only
  // `done` and `rejected` have real outcomes that a re-run would undo.
  if (run.status !== 'pending' && run.status !== 'approved' && run.status !== 'failed') {
    throw new ActionError('INVALID_STATE', `action_run ${runId} is ${run.status} — already decided, cannot execute`);
  }
  // A tap-only action runs only on its tap, never on a decision made later
  // (Review, an ask, a decision clock): that would act for an end user who has gone.
  if (action.cardRunnable?.tapOnly && opts?.reviewedBy) {
    throw new ActionError(RUNS_ONLY_ON_TAP, runsOnlyOnTapMessage(action));
  }
  // THE GRANTS DENY LIST, read again at the decision: a run filed before an
  // entry was added is refused when it is approved, and the run stays where
  // it was, with the reason (`libs/actions/denyList.ts`).
  await refuseWhenDenied(orgId, action, run.input, actingAgentForRun(run));

  // Stamped at the decision, not at completion: even a failed execution
  // was still approved by this person at this moment.
  const decision = opts?.reviewedBy
    ? {
        decidedBy: opts.reviewedBy,
        decidedAt: new Date(),
        // The LAST decider owns the row, so a person executing this makes
        // it a human decision outright — no coalesce.
        //
        // The only run this can overwrite is one an agent approved whose
        // execution then threw and which sits in the queue as `failed`: a
        // `done` or `rejected` run is never re-decided, because the dedup
        // refresh matches only open rows and a later proposal opens a new
        // run instead. So what this reclassifies is precisely the case
        // where the agent did NOT take the work off anyone's plate — it
        // broke and a person finished it — and counting that as an
        // auto-approval overstates what the ladder actually did.
        approvedByAgent: false,
      }
    : {};

  // The workspace off switch. A hand-off is exempt and is checked first: it
  // executes nothing, it hands a person a list of steps to perform by hand,
  // and a person working by hand is not the factory working. Every other kind
  // runs code or calls a model on the workspace's behalf, so it is refused —
  // before the row is moved to `executing`, so a resumed workspace finds the
  // run exactly where the approver left it.
  if (!isManualAction(action)) {
    await assertWorkspaceRunning(orgId, 'gated_action');
  }

  // OVERTAKEN BY EVENTS (`Action.stillHolds`). Asked of a decision, never of
  // a person's own word (a run they asked for runs): a person approving is
  // told what changed and may proceed anyway; an agent's approval, the trust
  // ladder's or a decision clock's does not run, and the run goes back to
  // Review carrying the line. A basis read moments ago is not read again.
  //
  // Who decided: a person through Review (`reviewedBy`, a person), a machine
  // (an agent, the ladder, a clock), or nobody, which is a person's own word
  // unless the run was proposed by a machine running within its autonomy.
  const byMachine = opts?.reviewedBy ? decidedByMachine(opts.reviewedBy) : run.approvedByAgent === true || decidedByMachine(run.invokedBy);
  const byPerson = Boolean(opts?.reviewedBy) && !byMachine;
  const onPersonsWord = !opts?.reviewedBy && !byMachine;
  // A KIND A PERSON DECIDES IS NEVER RUN ON A MACHINE'S DECISION — an agent's,
  // the ladder's, a clock's default or a job's. `ladderVerdict` already holds
  // it; this is the last line, for any path that reaches execution another
  // way. The run goes back to Review with no decision on it.
  if (personDecidesEveryRun(action) && byMachine) {
    await db
      .update(actionRunSchema)
      .set({
        status: 'pending',
        approvedByAgent: null,
        decidedBy: null,
        decidedAt: null,
        proposal: sql`coalesce(${actionRunSchema.proposal}, '{}'::jsonb) - 'autoApproved' - 'autoApprovedThreshold' - 'autoApprovedReason' - 'autoApprovedBy'`,
      })
      .where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId)));
    throw new ActionError('NEEDS_PERSON', `${action.name} waits for a person: only a person's approval runs it, never ${opts?.reviewedBy ?? run.decidedBy ?? run.invokedBy ?? 'a machine'}.`);
  }
  let proceededPast: StaleView | undefined;
  if (action.stillHolds && (byPerson || byMachine)) {
    const staleness = await import('@/services/proposals/staleness');
    if (byPerson) {
      // A person's approve re-checks, and proceeds past only what they were shown.
      const gate = opts?.staleGate ?? await staleness.gateApprove(run, { override: opts?.overrideStale, fingerprint: opts?.staleFingerprint });
      if ('stale' in gate) {
        return heldAsStale(runId, orgId, gate.stale, false);
      }
      proceededPast = gate.proceed ?? undefined;
    } else if (!staleness.basisIsFresh(run.proposal, new Date(), run.createdAt)) {
      // A run proposed moments ago reads the world it was proposed in.
      const stale = await staleness.checkStillHolds(run);
      if (stale) {
        return heldAsStale(runId, orgId, stale, true);
      }
    }
  }

  // A hand-off (`libs/actions/manual.ts`) is released, not run: the approval
  // is the decision, the doing is a person's or an outside system's, and the
  // run waits for them to say so. Nothing in-process is called — a manual
  // kind's `execute` exists to refuse, not to be reached.
  if (isManualAction(action)) {
    const releasedAt = new Date();
    const releasedBy = opts?.reviewedBy ?? run.decidedBy ?? 'trust-ladder';
    const result = {
      ...(run.result ?? {}),
      handoff: {
        releasedAt: releasedAt.toISOString(),
        releasedBy,
        ...(opts?.externalRef ? { externalRef: opts.externalRef } : {}),
      },
    };
    await db
      .update(actionRunSchema)
      .set({ status: 'awaiting_execution', result, error: null, ...decision })
      .where(eq(actionRunSchema.id, runId));
    return { runId, status: 'awaiting_execution', result };
  }

  // A retry of a failed run keeps the failure it is retrying: set aside in
  // `result.failedAttempts`, and carried onto whatever this attempt records.
  const carried = run.status === 'failed' ? withFailedAttempt(run.result, run.error, run.executedAt) : run.result;
  const earlierFailures = failedAttemptsOf(carried);
  await db
    .update(actionRunSchema)
    .set({ status: 'executing', ...decision, ...(run.status === 'failed' ? { result: carried, error: null } : {}) })
    .where(eq(actionRunSchema.id, runId));
  const credentialSource = sourceSlugOf(action, run.input);
  const credentials = credentialSource ? await getCredentialsForSource(orgId, credentialSource) : undefined;

  try {
    await assertOutboundAllowed(orgId, action, run.input);
    // The end user (`origin.caller`) reaches `execute` on ONE channel, `ctx.caller`;
    // `ctx.origin` is only where the proposal was made, so it never also carries them.
    const { caller: cardCaller, ...originWithoutCaller } = ((run.proposal ?? {}) as { origin?: ActionOrigin }).origin ?? {};
    const origin = Object.keys(originWithoutCaller).length > 0 ? originWithoutCaller : undefined;
    const result = await action.execute({
      orgId,
      credentials,
      invokedBy: run.invokedBy ?? undefined,
      reviewedBy: opts?.reviewedBy,
      runId,
      externalRef: opts?.externalRef,
      origin,
      ...(cardCaller ? { caller: cardCaller } : {}),
      ...(proceededPast ? { proceededPast } : {}),
      ...(onPersonsWord ? { onPersonsWord: true } : {}),
    }, run.input);
    // Who ran it past what changed, and what that was, on the run for good.
    const past = byPerson && proceededPast
      ? { proceededPastStale: { line: proceededPast.line, changed: proceededPast.changed ?? null, code: proceededPast.code ?? null, by: opts?.reviewedBy, at: new Date().toISOString() } }
      : {};
    const kept = { ...result, ...past, ...(earlierFailures.length > 0 ? { failedAttempts: earlierFailures } : {}) };
    await db
      .update(actionRunSchema)
      .set({ status: 'done', result: kept, error: null, executedAt: new Date() })
      .where(eq(actionRunSchema.id, runId));
    // Every self-update, from the one place every self-update lands. A new
    // noun in the class (`libs/actions/selfUpdate.ts`) is therefore in the
    // log, and countable, with no new `track()` call of its own.
    void trackSelfUpdate({ orgId, run, runId, result, mode: opts?.reviewedBy ? 'approved' : 'auto' });
    tellWorkflow(orgId, runId, run.proposal);
    return { runId, status: 'done', result: { ...result, ...past } };
  } catch (err) {
    // What it was approved on stopped being true as it ran (`libs/actions/stale.ts`):
    // back to Review with the line, never a failure.
    if (isStaleError(err)) {
      const { viewOf } = await import('@/services/proposals/staleness');
      return heldAsStale(runId, orgId, viewOf(action, err.finding, new Date().toISOString()), byMachine);
    }
    // (A person's own word is never held this way: an action reads
    // `ctx.onPersonsWord` and runs, saying what it found as `result.advice`.)
    const message = err instanceof Error ? err.message : String(err);
    await db
      .update(actionRunSchema)
      .set({ status: 'failed', error: message, executedAt: new Date() })
      .where(eq(actionRunSchema.id, runId));
    tellWorkflow(orgId, runId, run.proposal);
    // The error rides the return so the surface that clicked Approve can SAY
    // the execution failed — a silent failed row cost three days once.
    const canTryAgain = mayTryAgainAutomatically(action, message, earlierFailures.length + 1);
    return { runId, status: 'failed', result: null, error: message, ...(canTryAgain ? { canTryAgain } : {}) };
  }
}

/**
 * A run kept from running because what it was proposed on changed. It stays
 * (or goes back to) pending with the finding on its proposal, carrying no
 * decision: an agent's approval is undone so the run re-enters Review with
 * the reason, and a person's is answered with the line so they can proceed
 * anyway or redraft.
 * @param runId - The run.
 * @param orgId - Its tenant.
 * @param stale - What changed.
 * @param byMachine - An agent, the ladder or a clock approved it.
 */
async function heldAsStale(runId: number, orgId: string, stale: StaleView, byMachine: boolean): Promise<ActionRunResult> {
  const { sql } = await import('drizzle-orm');
  const patch = JSON.stringify({ stale, staleCheckedAt: stale.checkedAt });
  await db
    .update(actionRunSchema)
    .set({
      status: 'pending',
      approvedByAgent: null,
      decidedBy: null,
      decidedAt: null,
      // The ladder's stamp is withdrawn with its decision, so the card does
      // not claim an approval that did not run.
      proposal: sql`(coalesce(${actionRunSchema.proposal}, '{}'::jsonb) - 'autoApproved' - 'autoApprovedThreshold' - 'autoApprovedReason' - 'autoApprovedBy' - 'stale') || ${patch}::jsonb`,
    })
    .where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId)));
  return { runId, status: byMachine ? 'pending' : 'stale', stale };
}

/**
 * Close a hand-off: whoever performed the work says it is done, and the run
 * records who, when, their note and where the result is. Only a run in
 * `awaiting_execution` can be completed — a pending run has not been
 * approved, and a done one already was. `by` is the person or API caller
 * with the `approve` capability who reported it; it need not be the approver.
 * @param runId
 * @param orgId
 * @param opts
 * @param opts.by - Who marked it done.
 * @param opts.note - What they did, or what differed from the recipe.
 * @param opts.resultUrl - Where the outcome lives — the merged PR, the deployment, the post.
 * @param opts.externalRef - The record in the performing system, when the reporter has one.
 * @param opts.externalRef.system
 * @param opts.externalRef.id
 */
export async function completeAction(
  runId: number,
  orgId: string,
  opts: { by: string; note?: string; resultUrl?: string; externalRef?: { system: string; id: string } },
): Promise<ActionRunResult> {
  const [run] = await db.select().from(actionRunSchema).where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId))).limit(1);
  if (!run) {
    throw new ActionError('NOT_FOUND', `action_run ${runId} not found for org ${orgId}`);
  }
  const action = getAction(run.actionId);
  if (!action) {
    throw new ActionError('UNKNOWN_ACTION', `No registered action: ${run.actionId}`);
  }
  if (!isManualAction(action)) {
    throw new ActionError('INVALID_STATE', `${run.actionId} runs here when approved — there is nothing to mark done by hand`);
  }
  if (run.status !== 'awaiting_execution') {
    throw new ActionError(
      'INVALID_STATE',
      run.status === 'pending'
        ? `action_run ${runId} has not been approved yet — approve it first, then mark it done`
        : `action_run ${runId} is ${run.status} — only a released hand-off can be marked done`,
    );
  }
  const executedAt = new Date();
  const result = {
    ...(run.result ?? {}),
    executed: {
      at: executedAt.toISOString(),
      by: opts.by,
      ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
      ...(opts.resultUrl?.trim() ? { resultUrl: opts.resultUrl.trim() } : {}),
      ...(opts.externalRef ? { externalRef: opts.externalRef } : {}),
    },
  };
  await db
    .update(actionRunSchema)
    .set({ status: 'done', result, error: null, executedAt })
    .where(eq(actionRunSchema.id, runId));
  tellWorkflow(orgId, runId, run.proposal);
  return { runId, status: 'done', result };
}

/**
 * Overwrite a PENDING action's input — the operator edited the draft in the
 * review queue before approving (edit-then-approve). Re-validates against the
 * action's own input schema so an edit can never smuggle a malformed payload
 * into execution. No-op-safe: only touches rows still `pending` for this org.
 *
 * A `failed` run takes an edit too when its failure is recoverable
 * (`libs/actions/failureRecovery.ts`: a connection granted too little, a
 * missing login, a vendor briefly down). The edit puts it back to `pending`,
 * with the failure kept in `result.failedAttempts`, so the approve that
 * follows runs it the ordinary way. Any other failure keeps the refusal and
 * says why.
 * @param runId
 * @param orgId
 * @param input - The edited payload (same shape the action expects).
 */
export async function updateActionInput(runId: number, orgId: string, input: Record<string, unknown>): Promise<void> {
  const [run] = await db.select().from(actionRunSchema).where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId))).limit(1);
  if (!run) {
    throw new ActionError('NOT_FOUND', `action_run ${runId} not found for org ${orgId}`);
  }
  if (run.status === 'failed') {
    const recovery = failureRecovery(run.actionId, run.error);
    if (!recovery.retryable) {
      throw new ActionError('INVALID_STATE', `action_run ${runId} failed and cannot be edited and run again: ${recovery.why}`);
    }
  } else if (run.status !== 'pending') {
    throw new ActionError('INVALID_STATE', `action_run ${runId} is ${run.status}, not pending — cannot edit`);
  }
  const action = getAction(run.actionId);
  const parsed = action ? action.inputSchema.parse(input) : input;
  // A grants deny list refuses the edited run before it is saved, so an
  // edit-then-approve that is refused leaves the run as it was.
  if (action) {
    await refuseWhenDenied(orgId, action, parsed as Record<string, unknown>, actingAgentForRun(run));
  }
  await db
    .update(actionRunSchema)
    .set({
      input: parsed as Record<string, unknown>,
      ...(run.status === 'failed' ? { status: 'pending', error: null, result: withFailedAttempt(run.result, run.error, run.executedAt) } : {}),
    })
    .where(eq(actionRunSchema.id, runId));

  // The edit has to reach the action's own domain row too. Without this an
  // edit-then-approve executes on the corrected payload while the record the
  // reviewer's decision is kept as still holds the original — the same drift
  // the dedup-refresh path guards against, and `onProposed` is documented
  // idempotent so it is safe to run again here.
  await action?.onProposed?.(
    { orgId, invokedBy: run.invokedBy ?? undefined },
    parsed,
    runId,
  );
}

/**
 * Reject a pending action (from the review queue) — never executes. The
 * action's `onRejected` hook runs after the flip so the domain record it
 * back-links can move lanes with the decision (fail-soft: the rejection
 * stands even if the hook fails). A released hand-off (`awaiting_execution`)
 * is rejected the same way when it could not be done — the reason is what
 * the person who tried found.
 * @param runId
 * @param orgId
 * @param reason
 * @param opts
 * @param opts.reviewedBy - The human who declined, when it came through review.
 */
export async function rejectAction(runId: number, orgId: string, reason?: string, opts?: { reviewedBy?: string }): Promise<void> {
  // ONLY A RUN STILL IN FRONT OF SOMEONE IS TURNED DOWN (2026-10-27). The
  // write used to match on the id alone, so a late rejection — a decision
  // clock or a sweep that read the run as waiting a moment before a person
  // approved it, a stale card's Deny — turned a done run into a rejected one
  // and its `onRejected` turned the record the person had just approved into
  // a rejected one. Now: a waiting run is turned down by whoever decides it;
  // a run the trust ladder released may be turned down by a PERSON (their
  // word overrides the agent's); nothing turns down a run a person approved,
  // and no machine turns down a decided run. A decided run is put back with Undo.
  const [found] = await db
    .select({ status: actionRunSchema.status, approvedByAgent: actionRunSchema.approvedByAgent })
    .from(actionRunSchema)
    .where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId)))
    .limit(1);
  // Gone, or already rejected: nothing to do, as before.
  if (!found || found.status === 'rejected') {
    return;
  }
  const waiting = (REJECTABLE_STATUSES as readonly string[]).includes(found.status);
  const overridesLadder = found.approvedByAgent === true && !decidedByMachine(opts?.reviewedBy);
  if (!waiting && !overridesLadder) {
    throw new ActionError('INVALID_STATE', `action_run ${runId} is ${found.status}, so it cannot be turned down; a decided run is put back with Undo`);
  }
  const [run] = await db
    .update(actionRunSchema)
    .set({
      status: 'rejected',
      error: reason ?? null,
      executedAt: new Date(),
      decidedBy: opts?.reviewedBy ?? null,
      decidedAt: new Date(),
      // A rejection is a decision, and it is never an agent's — the trust
      // ladder can only release work, never turn it down. The last decider
      // owns the row, so rejecting a run an agent approved makes it a human
      // decision: the agent's call did not stand, and a column that still read
      // `true` would count a rejected proposal towards what the ladder got
      // through on its own.
      approvedByAgent: false,
    })
    // On the status just read, so a decision that lands in between wins.
    .where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId), eq(actionRunSchema.status, found.status)))
    .returning({ actionId: actionRunSchema.actionId, input: actionRunSchema.input, invokedBy: actionRunSchema.invokedBy, proposal: actionRunSchema.proposal });
  if (!run) {
    throw new ActionError('INVALID_STATE', `action_run ${runId} was decided while it was being turned down; nothing changed`);
  }
  tellWorkflow(orgId, runId, run.proposal);
  const action = getAction(run.actionId);
  await action?.onRejected?.(
    { orgId, invokedBy: run.invokedBy ?? undefined, reviewedBy: opts?.reviewedBy },
    run.input,
    runId,
    reason,
  ).catch((err) => {
    console.error(`[ActionService] onRejected hook for "${run.actionId}" failed`, err);
  });
}

/**
 * Put a DONE run back — the other half of "done for you". The action's own
 * `undo` restores what `execute` recorded; the run becomes `undone` and the
 * person who undid it owns the decision. An undo of a run the ladder released
 * on its own is the strongest signal that the release was wrong, so the kind
 * is held at approval (or demoted, if it had been promoted) —
 * `AutonomyService.holdAfterUndo`.
 * @param runId
 * @param orgId
 * @param opts
 * @param opts.by - The person undoing it.
 */
export async function undoAction(runId: number, orgId: string, opts: { by: string }): Promise<ActionRunResult> {
  return withWorkProject(await runWorkProject(orgId, runId), () => undoActionInScope(runId, orgId, opts));
}

async function undoActionInScope(runId: number, orgId: string, opts: { by: string }): Promise<ActionRunResult> {
  const [run] = await db.select().from(actionRunSchema).where(and(eq(actionRunSchema.id, runId), eq(actionRunSchema.orgId, orgId))).limit(1);
  if (!run) {
    throw new ActionError('NOT_FOUND', `action_run ${runId} not found for org ${orgId}`);
  }
  const action = getAction(run.actionId);
  if (!action) {
    throw new ActionError('UNKNOWN_ACTION', `No registered action: ${run.actionId}`);
  }
  if (!action.undo) {
    throw new ActionError('NOT_REVERSIBLE', `${run.actionId} cannot be undone — it is why this kind always asks first.`);
  }
  if (run.status !== 'done') {
    throw new ActionError('INVALID_STATE', `action_run ${runId} is ${run.status} — only a done run can be undone`);
  }
  if (action.canUndo && !action.canUndo(run.result ?? {})) {
    throw new ActionError('NOT_REVERSIBLE', `This ${action.name.toLowerCase()} run cannot be undone — what it did cannot be taken back.`);
  }
  // Undo runs the action again, backwards, so a deny added since it ran
  // refuses the undo too (`libs/actions/denyList.ts`).
  await refuseWhenDenied(orgId, action, run.input, actingAgentForRun(run));
  const undoSource = sourceSlugOf(action, run.input);
  const credentials = undoSource ? await getCredentialsForSource(orgId, undoSource) : undefined;
  const wasAuto = run.approvedByAgent === true;
  const confidence = typeof run.proposal?.confidence === 'number' ? run.proposal.confidence : null;
  let undoResult: Record<string, unknown> | void;
  try {
    undoResult = await action.undo({ orgId, credentials, invokedBy: run.invokedBy ?? undefined, reviewedBy: opts.by, runId }, run.input, run.result ?? {});
  } catch (err) {
    throw new ActionError('UNDO_FAILED', err instanceof Error ? err.message : String(err));
  }
  await db
    .update(actionRunSchema)
    .set({
      status: 'undone',
      result: { ...(run.result ?? {}), undo: { at: new Date().toISOString(), by: opts.by, ...(undoResult ?? {}) } },
      // The last decider owns the row: a person undid what an agent released,
      // so this is no longer counted among what the ladder got through.
      approvedByAgent: false,
      decidedBy: opts.by,
      decidedAt: new Date(),
    })
    .where(eq(actionRunSchema.id, runId));
  void trackSelfUpdateUndone({ orgId, run, runId, by: opts.by });
  if (wasAuto) {
    const { holdAfterUndo } = await import('@/services/autonomy/AutonomyService');
    await holdAfterUndo({ orgId, actionId: run.actionId, confidence, by: opts.by }).catch((err) => {
      console.error(`[ActionService] holdAfterUndo after undo of "${run.actionId}" failed`, err);
    });
  }
  return { runId, status: 'undone', result: run.result ?? null };
}

/* ------------------------------------------------------------------ */
/* The self-improvement class, in the log                              */
/* ------------------------------------------------------------------ */

/**
 * Put one executed self-update on the adoption stream. Never throws and
 * never blocks the run: a missing log line is not worth failing a write that
 * already happened.
 * @param opts - The run that just executed.
 * @param opts.orgId
 * @param opts.run - The stored row (for its input and who invoked it).
 * @param opts.run.actionId
 * @param opts.run.input
 * @param opts.run.invokedBy
 * @param opts.run.proposal
 * @param opts.runId
 * @param opts.result - What `execute` returned.
 * @param opts.mode - `auto` when the ladder released it, `approved` when a person did.
 */
async function trackSelfUpdate(opts: {
  orgId: string;
  run: { actionId: string; input: Record<string, unknown>; invokedBy: string | null; proposal?: { agentSlug?: string } | null };
  runId: number;
  result: Record<string, unknown>;
  mode: 'auto' | 'approved';
}): Promise<void> {
  try {
    const { isSelfUpdate, selfUpdateReceipt, selfUpdateLineCounts } = await import('@/libs/actions/selfUpdate');
    if (!isSelfUpdate(opts.run.actionId)) {
      return;
    }
    const receipt = selfUpdateReceipt({ actionId: opts.run.actionId, runId: opts.runId, status: 'applied', input: opts.run.input, result: opts.result });
    if (!receipt) {
      return;
    }
    const { track } = await import('@/services/adoption/track');
    await track({ orgId: opts.orgId, userId: opts.run.invokedBy ?? 'system' }, 'learning.self_updated', {
      agentSlug: opts.run.proposal?.agentSlug ?? agentSlugFromInvoker(opts.run.invokedBy),
      resource: ['action_run', opts.runId],
      meta: { noun: receipt.noun, mode: opts.mode, target: receipt.target.slice(0, 120), ...selfUpdateLineCounts(opts.result) },
    });
  } catch (err) {
    console.error(`[ActionService] could not log the self-update on run ${opts.runId}`, err);
  }
}

/**
 * Put one undone self-update on the same stream — the count against
 * `learning.self_updated` is how a person sees whether the eagerness is
 * earning its keep.
 * @param opts - The run that was just put back.
 * @param opts.orgId
 * @param opts.run
 * @param opts.run.actionId
 * @param opts.run.input
 * @param opts.run.result
 * @param opts.run.proposal
 * @param opts.runId
 * @param opts.by - The person who undid it.
 */
async function trackSelfUpdateUndone(opts: {
  orgId: string;
  run: { actionId: string; input: Record<string, unknown>; result: Record<string, unknown> | null; proposal?: { agentSlug?: string } | null };
  runId: number;
  by: string;
}): Promise<void> {
  try {
    const { isSelfUpdate, selfUpdateReceipt } = await import('@/libs/actions/selfUpdate');
    if (!isSelfUpdate(opts.run.actionId)) {
      return;
    }
    const receipt = selfUpdateReceipt({ actionId: opts.run.actionId, runId: opts.runId, status: 'applied', input: opts.run.input, result: opts.run.result });
    if (!receipt) {
      return;
    }
    const { track } = await import('@/services/adoption/track');
    await track({ orgId: opts.orgId, userId: opts.by }, 'learning.self_update_undone', {
      agentSlug: opts.run.proposal?.agentSlug ?? null,
      resource: ['action_run', opts.runId],
      meta: { noun: receipt.noun, target: receipt.target.slice(0, 120) },
    });
  } catch (err) {
    console.error(`[ActionService] could not log the undo of run ${opts.runId}`, err);
  }
}

/**
 * `agent:<slug>` → `<slug>`, so an agent's own self-updates are attributed to it.
 * @param invokedBy
 */
function agentSlugFromInvoker(invokedBy: string | null | undefined): string | undefined {
  return invokedBy?.startsWith('agent:') ? invokedBy.slice(6) : undefined;
}

/**
 * The agent whose grants deny list applies to a proposal: the agent principal
 * itself (`agent:<slug>`), else the agent a person's ask went through
 * (`proposal.agentSlug`), else none, and then only the workspace's list
 * applies (an API token, a person, a workflow with no agent).
 * @param principal - Who proposes.
 * @param proposalAgentSlug - The proposal envelope's agent, when it names one.
 */
function actingAgentForProposal(principal: Principal, proposalAgentSlug: string | undefined): string | null {
  const fromPrincipal = principal.kind === 'agent' ? agentSlugFromPrincipal(principal.id) : null;
  return fromPrincipal ?? proposalAgentSlug ?? null;
}

/**
 * The agent whose grants deny list applies to a stored run when it is
 * approved or undone: the agent that invoked it, else the agent its proposal
 * names (a person's ask through an agent, a workflow step run for one).
 * @param run - The stored run.
 * @param run.invokedBy - Who invoked it.
 * @param run.proposal - Its stored proposal envelope.
 */
function actingAgentForRun(run: { invokedBy: string | null; proposal: unknown }): string | null {
  const fromProposal = (run.proposal as { agentSlug?: unknown } | null | undefined)?.agentSlug;
  return agentSlugFromInvoker(run.invokedBy) ?? (typeof fromProposal === 'string' && fromProposal ? fromProposal : null);
}

/**
 * Refuse a run a grants deny list names, with the entry and the list it is on.
 * @param orgId - The workspace.
 * @param action - The registered action.
 * @param input - The run's input.
 * @param agentSlug - The acting agent, or null when none acts.
 */
async function refuseWhenDenied(orgId: string, action: Action, input: Record<string, unknown> | null, agentSlug: string | null): Promise<void> {
  const match = await denialFor(orgId, action, input, agentSlug);
  if (match) {
    throw new ActionError('FORBIDDEN', denialMessage(action.id, match));
  }
}

/**
 * A candidate of a type that declares itself internal work (`x-moderation:
 * none` on its schema, e.g. an incident): moderation is for
 * records extracted from outside, which must never publish unread. Internal
 * work is filed like any other action, under its own trust key.
 * @param orgId - The workspace.
 * @param actionId - The action being proposed.
 * @param input - Its input.
 */
async function internalRecord(orgId: string, actionId: string, input: Record<string, unknown>): Promise<boolean> {
  if (actionId !== 'objects.propose_candidate' || typeof input.objectType !== 'string') {
    return false;
  }
  const { getObjectTypeBySlug } = await import('@/services/BusinessObjectService');
  const type = await getObjectTypeBySlug(orgId, input.objectType).catch(() => null);
  return ((type?.schema ?? {}) as Record<string, unknown>)['x-moderation'] === 'none';
}
