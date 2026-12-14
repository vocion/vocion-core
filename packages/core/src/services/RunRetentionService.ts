/**
 * RunRetentionService — trims decided proposals and finished mission runs
 * once they are older than the deployment's retention period
 * (`docs/deployment/run-retention.md`).
 *
 * Nothing is deleted. Both tables are pointed at from elsewhere without a
 * foreign key (a candidate's record, an ask's undo, a tool call, an automation
 * run, an artifact version, spend totals), so a row stays and only its bulk
 * goes:
 *
 *   - `action_run` (status done, rejected, closed or undone): the proposer's
 *     argument leaves the envelope (`libs/actions/retention.ts`), the rewrite
 *     history goes, and the input keeps only what the action declares it needs
 *     to recognise the record again (`Action.keptOnTrim`). Identity, dedup key,
 *     status, decider, decision time, error and result are never written, so
 *     a re-proposal of the same record still answers `already_decided`.
 *   - `mission_run` (completed, failed or cancelled, and not a team thread):
 *     each task's `output` leaves the plan; the steps, statuses, times, cost
 *     and rating stay.
 *
 * Open work is never read for trimming: a pending or failed proposal is the
 * review queue, and a planning, running or paused run can still resume.
 *
 * Runs on a daily durable schedule (`services/background/deploymentSchedules.ts`)
 * that exists only while one of the two settings is on.
 */

import type { RunRetentionConfig } from '@/libs/retention/config';
import { and, asc, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { getAction } from '@/libs/actions/registry';
import { RETENTION_TRIMMED_KEY, trimmedProposal } from '@/libs/actions/retention';
import { db } from '@/libs/DB';
import { resolveRunRetentionConfig, runRetentionCutoff } from '@/libs/retention/config';
import { actionRunSchema, missionRunSchema } from '@/models/Schema';

/** Rows read and written per statement. */
const BATCH_SIZE = 200;

/**
 * Batches per table per run. The first run on an install that has never
 * trimmed may face years of rows; this keeps one run bounded, and the next
 * day's run carries on where the backlog stands.
 */
const MAX_BATCHES_PER_RUN = 50;

/** Decided statuses: nothing in the queue or the executor acts on these again. */
const TRIMMABLE_PROPOSAL_STATUSES = ['done', 'rejected', 'closed', 'undone'] as const;

/** Settled statuses: a run that reached one is over (`services/missions/runtime.ts`). */
const TRIMMABLE_MISSION_RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const;

type MissionPlan = NonNullable<typeof missionRunSchema.$inferSelect['plan']>;

export type TableTrimResult = {
  /** Rows trimmed in this run. */
  trimmed: number;
  /** Rows read but left whole (an action whose `keptOnTrim` threw). */
  skipped: number;
  /** True when the batch cap stopped the run before the backlog was clear. */
  moreRemaining: boolean;
  /** The age boundary applied. */
  cutoff: string;
};

export type RunRetentionResult = {
  proposals: TableTrimResult | null;
  missionRuns: TableTrimResult | null;
};

/**
 * Log through a dynamic import: `libs/Logger` has a top-level await, and this
 * module sits in the durable executor's import chain, which tsx compiles as
 * CommonJS (same reason as `LangfuseRetentionService`).
 * @param message - What happened.
 * @param properties - Counts and internal ids only.
 */
function log(message: string, properties: Record<string, unknown>): void {
  import('@/libs/Logger')
    .then(({ logger }) => logger.info(message, properties))
    .catch(() => {});
}

/**
 * The input a trimmed run keeps: what its action declares, or nothing.
 * Undefined when the action's own rule threw, so the row is left whole
 * rather than trimmed on a guess.
 * @param actionId - The run's action.
 * @param input - The stored input.
 */
function keptInput(actionId: string, input: Record<string, unknown>): Record<string, unknown> | undefined {
  const keep = getAction(actionId)?.keptOnTrim;
  if (!keep) {
    return {};
  }
  try {
    return keep(input);
  } catch {
    return undefined;
  }
}

/**
 * Trim every decided proposal past the period, oldest first.
 * @param days - The retention period.
 * @param now - Current time.
 */
async function trimProposals(days: number, now: Date): Promise<TableTrimResult> {
  const cutoff = runRetentionCutoff(days, now);
  // When the decision was taken, the same way the dedup path dates it.
  const decidedOn = sql`coalesce(${actionRunSchema.decidedAt}, ${actionRunSchema.executedAt}, ${actionRunSchema.createdAt})`;
  let trimmed = 0;
  let skipped = 0;
  let after = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
    const rows = await db
      .select({ id: actionRunSchema.id, actionId: actionRunSchema.actionId, status: actionRunSchema.status, input: actionRunSchema.input, proposal: actionRunSchema.proposal })
      .from(actionRunSchema)
      .where(and(
        gt(actionRunSchema.id, after),
        inArray(actionRunSchema.status, [...TRIMMABLE_PROPOSAL_STATUSES]),
        // An ISO string, not a Date: the expression has no column to map a
        // Date the way the timestamp columns are written (UTC).
        sql`${decidedOn} < ${cutoff.toISOString()}::timestamp`,
        or(isNull(actionRunSchema.proposal), sql`${actionRunSchema.proposal} ->> ${RETENTION_TRIMMED_KEY} IS NULL`),
      ))
      .orderBy(asc(actionRunSchema.id))
      .limit(BATCH_SIZE);
    if (rows.length === 0) {
      return { trimmed, skipped, moreRemaining: false, cutoff: cutoff.toISOString() };
    }
    after = rows.at(-1)!.id;
    const writes = rows.flatMap((row) => {
      const input = keptInput(row.actionId, row.input);
      if (!input) {
        skipped += 1;
        return [];
      }
      return [{ id: row.id, status: row.status, input, proposal: trimmedProposal(row.proposal as Record<string, unknown> | null, now) }];
    });
    if (writes.length > 0) {
      // One statement per batch. The status is matched again so a run a
      // person undid or reopened between the read and this write is left for
      // tomorrow's run, which reads it in its new state.
      const done = await db
        .update(actionRunSchema)
        .set({
          input: sql`CASE ${actionRunSchema.id} ${sql.join(writes.map(w => sql`WHEN ${w.id} THEN ${JSON.stringify(w.input)}::jsonb`), sql` `)} END`,
          proposal: sql`CASE ${actionRunSchema.id} ${sql.join(writes.map(w => sql`WHEN ${w.id} THEN ${JSON.stringify(w.proposal)}::jsonb`), sql` `)} END`,
          revisions: null,
        })
        .where(sql`(${actionRunSchema.id}, ${actionRunSchema.status}) IN (${sql.join(writes.map(w => sql`(${w.id}::integer, ${w.status}::text)`), sql`, `)})`)
        .returning({ id: actionRunSchema.id });
      trimmed += done.length;
    }
  }
  return { trimmed, skipped, moreRemaining: true, cutoff: cutoff.toISOString() };
}

/**
 * A finished run's plan without its task outputs, stamped as trimmed.
 * @param plan - The stored plan.
 * @param at - When it was trimmed.
 */
function trimmedPlan(plan: MissionPlan, at: Date): MissionPlan {
  return {
    ...plan,
    tasks: (plan.tasks ?? []).map(({ output: _output, ...task }) => task),
    [RETENTION_TRIMMED_KEY]: at.toISOString(),
  } as MissionPlan;
}

/**
 * Trim every finished mission run past the period, oldest first. A team
 * thread is a mission run whose plan steps are the posts people wrote and
 * read, so it is never trimmed.
 * @param days - The retention period.
 * @param now - Current time.
 */
async function trimMissionRuns(days: number, now: Date): Promise<TableTrimResult> {
  const cutoff = runRetentionCutoff(days, now);
  const finishedOn = sql`coalesce(${missionRunSchema.completedAt}, ${missionRunSchema.updatedAt})`;
  let trimmed = 0;
  let after = 0;
  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
    const rows = await db
      .select({ id: missionRunSchema.id, status: missionRunSchema.status, plan: missionRunSchema.plan })
      .from(missionRunSchema)
      .where(and(
        gt(missionRunSchema.id, after),
        inArray(missionRunSchema.status, [...TRIMMABLE_MISSION_RUN_STATUSES]),
        isNull(missionRunSchema.thread),
        sql`${finishedOn} < ${cutoff.toISOString()}::timestamp`,
        sql`${missionRunSchema.plan} IS NOT NULL`,
        sql`${missionRunSchema.plan} ->> ${RETENTION_TRIMMED_KEY} IS NULL`,
      ))
      .orderBy(asc(missionRunSchema.id))
      .limit(BATCH_SIZE);
    if (rows.length === 0) {
      return { trimmed, skipped: 0, moreRemaining: false, cutoff: cutoff.toISOString() };
    }
    after = rows.at(-1)!.id;
    const writes = rows.map(row => ({ id: row.id, plan: trimmedPlan(row.plan!, now) }));
    const done = await db
      .update(missionRunSchema)
      .set({
        plan: sql`CASE ${missionRunSchema.id} ${sql.join(writes.map(w => sql`WHEN ${w.id} THEN ${JSON.stringify(w.plan)}::jsonb`), sql` `)} END`,
        // Trimming is not an update to the run: its last-changed time stays.
        updatedAt: sql`${missionRunSchema.updatedAt}`,
      })
      .where(and(
        inArray(missionRunSchema.id, writes.map(w => w.id)),
        inArray(missionRunSchema.status, [...TRIMMABLE_MISSION_RUN_STATUSES]),
      ))
      .returning({ id: missionRunSchema.id });
    trimmed += done.length;
  }
  return { trimmed, skipped: 0, moreRemaining: true, cutoff: cutoff.toISOString() };
}

/**
 * Apply both retention periods. Reads and writes nothing for a setting that
 * is off, and returns null for it; throws, naming the variable, when a
 * setting is invalid.
 * @param now - Current time, injectable for tests.
 * @param config - The periods; read from the environment when omitted.
 */
export async function applyRunRetention(now: Date = new Date(), config: RunRetentionConfig = resolveRunRetentionConfig()): Promise<RunRetentionResult> {
  const proposals = config.proposalDays === null ? null : await trimProposals(config.proposalDays, now);
  if (proposals) {
    log('Proposal retention pass', { ...proposals, retentionDays: config.proposalDays });
  }
  const missionRuns = config.missionRunDays === null ? null : await trimMissionRuns(config.missionRunDays, now);
  if (missionRuns) {
    log('Mission run retention pass', { ...missionRuns, retentionDays: config.missionRunDays });
  }
  return { proposals, missionRuns };
}
