/**
 * Built-in automation jobs — deterministic server-side tasks an automation can
 * schedule via `do: { job: '<name>' }`, the counterpart to `workflow` (step
 * sequences) and `checkMission` (agent runs). Used for work that is plain code,
 * not an agent or a workflow.
 *
 * Jobs:
 *   - `daily-team-report` — the trailing-24h team activity report: stored as a
 *     workspace briefing and, when `VOCION_MAIL_ENABLED=1`, mailed to the
 *     workspace's accountable human (or `input.to`). `services/jobs/dailyTeamReport.ts`.
 *   - `notify-asks` — mails the accountable human about asks that opened since the
 *     last notification, grouped, throttled per org. `services/jobs/notifyAsks.ts`.
 *   - `refresh-evals` — starts an eval refresh for every dataset, or the ones
 *     named, so the trend line keeps growing without anyone pressing a button.
 *     `services/jobs/refreshEvals.ts`.
 *   - `index-artifact` — puts one artifact into the knowledge index so
 *     `search_knowledge` finds what was written, not only what was ingested.
 *     Subscribed to `artifact.saved` by the wiki plugin. `services/jobs/indexArtifact.ts`.
 *   - `sweep-idle-conversations` — ends conversations nobody has spoken in for
 *     the window and raises `conversation.ended` for each, so a debrief can
 *     read the thread. Scheduled by the wiki plugin. `services/jobs/sweepIdleConversations.ts`.
 *   - `record-duplicate-check` — on `object.created` for a type with
 *     `x-duplicate-check`: is the new record one already on file? Linked with
 *     Undo above the type's bar (ADR 0007: Jev first when the workspace says
 *     so). `services/objects/duplicateCheck.ts`.
 *   - `error-watch` — production errors from the error tracker become records
 *     of the type the automation names, opened or updated past a threshold,
 *     each with its cause read by the classifier, and the events it names
 *     raised for whatever listens. `services/jobs/errorWatch.ts`.
 *   - `team-thread` — opens a team thread: a lead's specialists argue one
 *     question out in rounds and the lead writes the outcome, recorded as one
 *     run with its cost. `services/jobs/teamThread.ts`.
 *   - `usage-review-check` — was the workspace used in the last day? Only
 *     then `usage.review_due` is raised and the workspace-manager plugin's
 *     review runs. `services/jobs/usageReviewCheck.ts`.
 *   - `meeting-followup` — a captured meeting (`meeting.transcript_ready`) is
 *     read by the classifier; one with a client or prospect after which a
 *     follow-up is owed raises `meeting.followup_owed` (its drafting runs
 *     inline), and each email that run proposed raises
 *     `meeting.followup_ready` for the meeting's owner. Subscribed by the
 *     meeting-followup plugin. `services/jobs/meetingFollowup.ts`.
 *   - `seo-opportunities` — each project with an SEO cadence is checked
 *     against its pages a month; one behind pace queues the strategist's
 *     background run for just the pages it is short, one on pace gets
 *     nothing. Scheduled weekly by the seo plugin. `services/seo/cadence.ts`.
 *
 * (Discovery-call detection, the job that used to live here, became
 * agent-driven — an hourly `checkMission` automation.)
 */

import { DAILY_TEAM_REPORT_JOB, runDailyTeamReportJob } from './dailyTeamReport';
import { ERROR_WATCH_JOB, runErrorWatch } from './errorWatch';
import { INDEX_ARTIFACT_JOB, runIndexArtifactJob } from './indexArtifact';
import { NOTIFY_ASKS_JOB, runNotifyAsksJob } from './notifyAsks';
import { REFRESH_EVALS_JOB, runRefreshEvalsJob } from './refreshEvals';
import { runSweepIdleConversationsJob, SWEEP_IDLE_CONVERSATIONS_JOB } from './sweepIdleConversations';
import { runTeamThreadJob, TEAM_THREAD_JOB } from './teamThread';

type BuiltInJob = (orgId: string, input: Record<string, unknown>) => Promise<unknown>;

const JOBS: Record<string, BuiltInJob> = {
  [DAILY_TEAM_REPORT_JOB]: runDailyTeamReportJob,
  [NOTIFY_ASKS_JOB]: runNotifyAsksJob,
  [REFRESH_EVALS_JOB]: runRefreshEvalsJob,
  [INDEX_ARTIFACT_JOB]: runIndexArtifactJob,
  [SWEEP_IDLE_CONVERSATIONS_JOB]: (orgId, input) => runSweepIdleConversationsJob(orgId, input),
  [ERROR_WATCH_JOB]: (orgId, input) => runErrorWatch(orgId, input),
  [TEAM_THREAD_JOB]: (orgId, input) => runTeamThreadJob(orgId, input),
  // Loaded when it runs: the registry is on many routes, and the job is not.
  'meeting-followup': async (orgId, input) => (await import('./meetingFollowup')).runMeetingFollowupJob(orgId, input),
  // `object.created` for a type with `x-duplicate-check`: is this one we already have?
  'record-duplicate-check': async (orgId, input) => (await import('@/services/objects/duplicateCheck')).checkNewRecordForDuplicate(orgId, input),
  // The Marketing plugin's four-hourly read of the ad account: raises an event only when something changed (ADR 0008).
  'ads-guard': async (orgId, input) => (await import('./adsGuard')).runAdsGuardJob(orgId, input),
  // The SEO plugin's weekly cadence check: queues the strategist only for a project behind its pages a month.
  'seo-opportunities': async (orgId, input) => (await import('@/services/seo/cadence')).runSeoOpportunitiesJob(orgId, input),
  // The Workspace manager's morning check: raises the daily usage review only on a day the workspace was used (ADR 0008).
  'usage-review-check': async (orgId, input) => (await (await import('@/libs/usageReviewBridge')).usageReview()).runUsageReviewCheckJob(orgId, input),
  // A connected system's updates (needs you, stopped, shipped) said once in the conversation that asked.
  'mcp-updates': async (orgId, input) => (await import('./mcpUpdates')).runMcpUpdatesJob(orgId, input),
};

export function builtInJobNames(): string[] {
  return Object.keys(JOBS);
}

export function isBuiltInJob(name: string): boolean {
  return name in JOBS;
}

export async function runBuiltInJob(name: string, orgId: string, input: Record<string, unknown>): Promise<unknown> {
  const fn = JOBS[name];
  if (!fn) {
    throw new Error(`unknown automation job: ${name}`);
  }
  return fn(orgId, input);
}
