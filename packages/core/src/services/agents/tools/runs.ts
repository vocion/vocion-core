/**
 * Agent tools for surveying past runs + their feedback.
 *
 * `list_recent_runs` is how an agent answers "what have you run?". On
 * 2026-09-20 the workspace lead said "no worker runs" while the run log showed
 * fifteen: this tool listed workflow runs and action proposals only. The runs
 * themselves were always there, in `worker_run` (docs/entities/worker-run.md),
 * and that is what the tool now reads: every worker run in the org, whether
 * or not a record exists for it, with the count and the last N. The workflow
 * and action runs stay, because the self-improver reads their ratings and
 * notes through the same tool. Read-only — nothing here mutates.
 */

import type { RuntimeContext } from '../types';
import { tool } from '@langchain/core/tools';
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { nounCode } from '@/libs/codes';
import { db } from '@/libs/DB';
import { actionRunSchema, workerRunSchema, workflowRunSchema, workflowSchema } from '@/models/Schema';
import { codesForRecords } from '@/services/codes';
import { runRecord } from '@/services/WorkerRunService';

/** The machinery's own noise — left out unless asked for, as the work item leaves it out. */
const BOOKKEEPING_KINDS = ['compact', 'snapshot'];

const DEFAULT_LIMIT = 20;

/**
 * The first string under any of `keys` on `source`, or null.
 * @param source - `result`, `progress` or `input` as the worker wrote it.
 * @param keys - Keys to try, in order.
 */
function firstString(source: Record<string, unknown> | null | undefined, keys: string[]): string | null {
  for (const key of keys) {
    const v = source?.[key];
    if (typeof v === 'string' && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

/**
 * What the worker reported about the change, read from the keys an
 * engineering worker writes. A completed run's `result` carries `pr_url`, `branch`,
 * `commit_sha`, `files_changed`, `checks`, `task_id`, `risk_class`. A failed
 * run has no result: its kept work is on the last heartbeat's `progress` —
 * `keptBranch`, `prUrl`, `continue` — so the person can pick the branch up.
 * @param result - `worker_run.result`.
 * @param progress - `worker_run.progress`.
 */
function changeReported(result: Record<string, unknown> | null, progress: Record<string, unknown>): Record<string, unknown> {
  const checks = Array.isArray(result?.checks)
    ? (result!.checks as unknown[]).map((c) => {
        if (!c || typeof c !== 'object') {
          return { name: String(c), status: null };
        }
        const check = c as Record<string, unknown>;
        return {
          name: firstString(check, ['name', 'check']),
          status: typeof check.passed === 'boolean' ? (check.passed ? 'passed' : 'failed') : (firstString(check, ['status']) ?? null),
        };
      })
    : null;
  const filesChanged = Array.isArray(result?.files_changed) ? (result!.files_changed as unknown[]).length : null;
  const kept = firstString(progress, ['keptBranch']) || firstString(progress, ['prUrl'])
    ? { keptBranch: firstString(progress, ['keptBranch']), prUrl: firstString(progress, ['prUrl']), continue: firstString(progress, ['continue']) }
    : null;
  return {
    prUrl: firstString(result, ['pr_url']) ?? kept?.prUrl ?? null,
    branch: firstString(result, ['branch']) ?? kept?.keptBranch ?? null,
    commit: firstString(result, ['commit_sha']),
    filesChanged,
    checks,
    taskId: typeof result?.task_id === 'number' ? result.task_id : firstString(result, ['task_id']),
    riskClass: firstString(result, ['risk_class']),
    keptWork: kept,
  };
}

/**
 * What the run was asked to do, in one line: the task contract's objective
 * when the worker was handed one, otherwise the message the run was queued
 * with. Free-form by design (`worker_run.input` is worker-defined), so this
 * reads the shapes the harness actually writes.
 * @param input - `worker_run.input`.
 */
function objectiveOf(input: Record<string, unknown>): string | null {
  const task = input.task;
  const fromTask = task && typeof task === 'object' ? firstString(task as Record<string, unknown>, ['objective', 'title']) : null;
  const text = fromTask ?? firstString(input, ['objective', 'message', 'prompt']);
  return text ? text.replace(/\s+/g, ' ').slice(0, 300) : null;
}

/**
 * The narrowing a call asked for, as a person would read it back.
 * @param args - The tool's filter arguments.
 * @param args.kinds - Worker run kinds asked for.
 * @param args.status - A run status asked for.
 * @param args.agentSlug - A seat asked for.
 */
function filterLine(args: { kinds?: string[]; status?: string; agentSlug?: string }): string {
  return [
    args.kinds && args.kinds.length > 0 ? `kinds ${args.kinds.join(', ')}` : null,
    args.status ? `status ${args.status}` : null,
    args.agentSlug ? `agent ${args.agentSlug}` : null,
  ].filter(Boolean).join('; ');
}

export function listRecentRunsTool(ctx: RuntimeContext) {
  return tool(
    async (args) => {
      const limit = args.limit ?? DEFAULT_LIMIT;
      const where = [eq(workerRunSchema.orgId, ctx.orgId)];
      if (args.kinds && args.kinds.length > 0) {
        where.push(inArray(workerRunSchema.kind, args.kinds));
      } else if (!args.includeBookkeeping) {
        where.push(notInArray(workerRunSchema.kind, BOOKKEEPING_KINDS));
      }
      if (args.status) {
        where.push(eq(workerRunSchema.status, args.status));
      }
      if (args.agentSlug) {
        where.push(eq(workerRunSchema.agentSlug, args.agentSlug));
      }
      const workerWhere = and(...where);

      const [workerRows, statusRows, workflowRows, actionRows] = await Promise.all([
        db.select().from(workerRunSchema).where(workerWhere).orderBy(desc(workerRunSchema.createdAt)).limit(limit),
        db
          .select({ status: workerRunSchema.status, n: sql<number>`count(*)::int`, cents: sql<number>`coalesce(sum(${workerRunSchema.cents}), 0)::int` })
          .from(workerRunSchema)
          .where(workerWhere)
          .groupBy(workerRunSchema.status),
        db
          .select({
            id: workflowRunSchema.id,
            status: workflowRunSchema.status,
            rating: workflowRunSchema.rating,
            feedbackNote: workflowRunSchema.feedbackNote,
            createdAt: workflowRunSchema.createdAt,
            workflowSlug: workflowSchema.slug,
          })
          .from(workflowRunSchema)
          .leftJoin(workflowSchema, eq(workflowSchema.id, workflowRunSchema.workflowId))
          .where(eq(workflowRunSchema.orgId, ctx.orgId))
          .orderBy(desc(workflowRunSchema.createdAt))
          .limit(limit),
        db
          .select({
            id: actionRunSchema.id,
            actionId: actionRunSchema.actionId,
            status: actionRunSchema.status,
            createdAt: actionRunSchema.createdAt,
          })
          .from(actionRunSchema)
          .where(eq(actionRunSchema.orgId, ctx.orgId))
          .orderBy(desc(actionRunSchema.createdAt))
          .limit(limit),
      ]);

      // A filter that matched nothing is not an empty workspace. Conversation
      // 397 (2026-09-30) asked for kinds ["board"] and ["lead"] in a workspace
      // with 81 worker runs and was told "No worker runs in this workspace
      // yet", and the agent went on as if nothing had ever been built.
      const narrowed = Boolean((args.kinds && args.kinds.length > 0) || args.status || args.agentSlug);
      const kindsOnRecord = narrowed && !statusRows.some(row => row.n > 0)
        ? await db
            .select({ kind: workerRunSchema.kind, n: sql<number>`count(*)::int` })
            .from(workerRunSchema)
            .where(eq(workerRunSchema.orgId, ctx.orgId))
            .groupBy(workerRunSchema.kind)
        : [];
      const workspaceTotal = kindsOnRecord.reduce((sum, row) => sum + row.n, 0);

      const byStatus: Record<string, number> = {};
      let workerRunCount = 0;
      let centsSpent = 0;
      for (const row of statusRows) {
        byStatus[row.status] = row.n;
        workerRunCount += row.n;
        centsSpent += row.cents;
      }

      // Every run and its record carry the code the answer names them by
      // (RUN-439, TK-296 — `libs/codes.ts`), read in one pass.
      const recordIdsNamed = workerRows.map(run => runRecord(run)?.id).filter((id): id is number => typeof id === 'number');
      const codes = await codesForRecords(ctx.orgId, recordIdsNamed).catch(() => new Map<number, string>());
      const coded = <T extends { id?: unknown }>(ref: T | undefined | null): T | undefined | null => (ref && typeof ref.id === 'number' && codes.has(ref.id) ? { ...ref, code: codes.get(ref.id) } : ref);
      const workerRuns = workerRows.map((run) => {
        const result = (run.result ?? null) as Record<string, unknown> | null;
        const input = (run.input ?? {}) as Record<string, unknown>;
        return {
          id: run.id,
          code: nounCode('run', run.id),
          kind: run.kind,
          status: run.status,
          agent: run.agentSlug,
          objective: objectiveOf(input),
          record: coded(runRecord(run)),
          summary: run.summary,
          error: run.error,
          ...changeReported(result, (run.progress ?? {}) as Record<string, unknown>),
          counts: run.counts,
          tokens: run.tokens,
          cents: run.cents,
          model: run.model,
          startedAt: (run.claimedAt ?? run.createdAt).toISOString(),
          endedAt: run.completedAt?.toISOString() ?? null,
          ...(run.status === 'running' || run.status === 'paused' ? { heartbeatAt: run.heartbeatAt?.toISOString() ?? null } : {}),
        };
      });

      const workflow = args.withFeedbackOnly
        ? workflowRows.filter(r => r.rating || (r.feedbackNote && r.feedbackNote.trim().length > 0))
        : workflowRows;

      // Counts first: the trace's step line reads the leading numbers
      // ("workerRunCount 15"), so they are what a person sees without opening
      // the call.
      return JSON.stringify({
        workerRunCount,
        byStatus,
        centsSpent,
        showing: workerRuns.length,
        note: workerRunCount === 0
          ? (workspaceTotal > 0
              ? `No worker runs match this filter (${filterLine(args)}). The workspace has ${workspaceTotal} on record: ${kindsOnRecord.map(row => `${row.kind} ${row.n}`).join(', ')}. Drop or change the filter to see them.`
              : 'No worker runs in this workspace yet.')
          : `${workerRunCount} worker run${workerRunCount === 1 ? '' : 's'} on record; the ${workerRuns.length} most recent follow, newest first. A run is listed whether or not a record exists for it. A run's status is the run's own: "completed" means the run ended, not that its change merged or shipped.`,
        workerRuns,
        workflowRuns: workflow.map(r => ({ kind: 'workflow', ...r })),
        actionRuns: args.withFeedbackOnly ? [] : actionRows.map(r => ({ kind: 'action', code: nounCode('action', r.id), ...r })),
      }, null, 2);
    },
    {
      name: 'list_recent_runs',
      description: [
        'What the workspace\'s agents have run. Returns every worker run on record (external workers, lead ticks, red-team grades) with the total count, spend and count per status, then the newest N: id, kind, status, agent, the ask, the record, what it said it did, cost, the change it reported (PR, branch, commit, files, checks, task id, risk class), on a failed run the kept branch and PR and how to continue, and start and end times. Status "completed" means the run ended, never that its change merged or shipped.',
        'Use this to answer "what have you run", "what is running", "what did the workers do this week" — before concluding that nothing happened.',
        'Also lists recent workflow runs and action proposals; set `withFeedbackOnly` to see only workflow runs carrying a rating or note (the self-improver\'s use). `kinds`, `status` and `agentSlug` narrow the worker runs; bookkeeping runs (compact, snapshot) are left out unless `includeBookkeeping` is set.',
      ].join(' '),
      schema: z.object({
        limit: z.number().int().positive().max(100).optional().describe(`How many recent runs to return (default ${DEFAULT_LIMIT}).`),
        kinds: z.array(z.string()).optional().describe('Only these worker run kinds: worker, lead, board, red-team, compact, snapshot. An engineering build is `worker`.'),
        status: z.string().optional().describe('Only worker runs in this status: queued, running, paused, awaiting_review, completed, failed, cancelled, lost.'),
        agentSlug: z.string().optional().describe('Only worker runs by this agent.'),
        includeBookkeeping: z.boolean().optional().describe('Include compact and snapshot runs, which are left out by default.'),
        withFeedbackOnly: z.boolean().optional().describe('Only workflow runs carrying a rating or note; skips action proposals.'),
      }),
    },
  );
}

export function listRunFeedbackTool(ctx: RuntimeContext) {
  return tool(
    async (args) => {
      const [row] = await db
        .select()
        .from(workflowRunSchema)
        .where(and(eq(workflowRunSchema.orgId, ctx.orgId), eq(workflowRunSchema.id, args.runId)));
      if (!row) {
        return JSON.stringify({ error: 'not_found' });
      }
      return JSON.stringify({
        runId: row.id,
        status: row.status,
        rating: row.rating,
        feedbackNote: row.feedbackNote,
        feedbackBy: row.feedbackBy,
        feedbackAt: row.feedbackAt,
        stepResults: row.stepResults,
        workspaceSha: row.workspaceSha,
      }, null, 2);
    },
    {
      name: 'list_run_feedback',
      description: 'Return the feedback signal (rating + note + step results) for a single workflow run id. Use after list_recent_runs to study a specific case.',
      schema: z.object({ runId: z.number().int().positive() }),
    },
  );
}
