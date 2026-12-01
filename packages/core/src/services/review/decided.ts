/**
 * The decided side of the review queue, read from the alignment ledger.
 *
 * `/reviews` answers "what is waiting" and stops there: once a person decides
 * an action run it leaves the queue, and what the agent had advised leaves
 * with it. The ledger (`decision_alignment`) kept both at the moment of the
 * decision, so this reads it back one row per decision, beside what has
 * become of the run since — a client measuring how often people agree with
 * the agent at a given confidence needs the pair, not the score.
 */

import type { SQL } from 'drizzle-orm';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { actionRunSchema, decisionAlignmentSchema } from '@/models/Schema';

export type DecidedReview = {
  /** The ledger row. Rows only ever get added, so it also orders a read. */
  id: number;
  /** The action run that was decided. */
  runId: number;
  /** What the decision is evidence for: the action id, or its trust-ladder key. */
  subjectKey: string;
  agentSlug: string | null;
  /** `approve` | `reject` | `snooze`, or null when the agent stated no view. */
  recommended: string | null;
  /** `approved` | `edited` | `rejected`, as the person decided it. */
  decision: string;
  /** Whether the two matched; null when nothing was recommended. */
  agreed: boolean | null;
  /** The proposal's confidence (0-1) at decision time; null when it gave none. */
  confidence: number | null;
  /** True when the run had executed under a trust rule before the person saw it. */
  autoExecuted: boolean;
  decidedBy: string | null;
  decidedAt: string;
  /** The run's status now, which a later reopen or a new decision may have moved; null when the run is gone. */
  runStatus: string | null;
  /** The reason on the run while it stands rejected; null otherwise. */
  rejectionReason: string | null;
};

export type DecidedReviewPage = { items: DecidedReview[]; total: number; limit: number; offset: number };

/**
 * One page of an org's decided action runs, oldest decision first.
 *
 * Oldest first on purpose: the ledger is append-only, so an offset into it
 * names the same rows on every read, and a client paging through a window
 * while people keep deciding neither skips a row nor reads one twice. A run
 * that was rejected, reopened and decided again has a row per decision;
 * `runStatus` says which of them stands.
 * @param orgId - Org whose decisions to read.
 * @param opts - The window.
 * @param opts.since - Only decisions made at or after this moment.
 * @param opts.subjectKey - Only decisions on this action or trust-ladder key.
 * @param opts.limit - Page size (default 50).
 * @param opts.offset - Rows to skip (default 0).
 */
export async function listDecidedActions(
  orgId: string,
  opts: { since?: Date; subjectKey?: string; limit?: number; offset?: number } = {},
): Promise<DecidedReviewPage> {
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;
  const conditions: SQL[] = [
    eq(decisionAlignmentSchema.orgId, orgId),
    eq(decisionAlignmentSchema.subjectKind, 'action'),
  ];
  if (opts.since) {
    conditions.push(gte(decisionAlignmentSchema.decidedAt, opts.since));
  }
  if (opts.subjectKey) {
    conditions.push(eq(decisionAlignmentSchema.subjectKey, opts.subjectKey));
  }
  const decided = and(...conditions);
  const [rows, [counted]] = await Promise.all([
    db
      .select({
        id: decisionAlignmentSchema.id,
        runId: decisionAlignmentSchema.subjectId,
        subjectKey: decisionAlignmentSchema.subjectKey,
        agentSlug: decisionAlignmentSchema.agentSlug,
        recommended: decisionAlignmentSchema.recommended,
        decision: decisionAlignmentSchema.decision,
        agreed: decisionAlignmentSchema.agreed,
        confidence: decisionAlignmentSchema.confidence,
        autoExecuted: decisionAlignmentSchema.autoExecuted,
        decidedBy: decisionAlignmentSchema.decidedBy,
        decidedAt: decisionAlignmentSchema.decidedAt,
        runStatus: actionRunSchema.status,
        runError: actionRunSchema.error,
      })
      .from(decisionAlignmentSchema)
      .leftJoin(actionRunSchema, and(
        eq(actionRunSchema.id, decisionAlignmentSchema.subjectId),
        eq(actionRunSchema.orgId, decisionAlignmentSchema.orgId),
      ))
      .where(decided)
      .orderBy(asc(decisionAlignmentSchema.decidedAt), asc(decisionAlignmentSchema.id))
      .limit(limit)
      .offset(offset),
    db.select({ total: sql<number>`count(*)::int` }).from(decisionAlignmentSchema).where(decided),
  ]);
  const items = rows.map(({ runError, decidedAt, ...row }) => ({
    ...row,
    decidedAt: decidedAt.toISOString(),
    rejectionReason: row.runStatus === 'rejected' ? runError : null,
  }));
  return { items, total: counted?.total ?? 0, limit, offset };
}
