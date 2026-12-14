import { defineJob } from '@/libs/durable/jobs';

/**
 * EVERY BACKGROUND JOB THIS BUILD RUNS (v0.6.0): what the durable executor used
 * to run, by name, with the retry each had. Schedules and one-off starts name
 * these (`libs/durable/jobs.ts`). Each handler imports its work lazily.
 */

export const JOB = {
  sourceSync: 'source.sync',
  crmSync: 'crm.sync',
  workflowTrigger: 'workflow.trigger',
  missionCheck: 'mission.check',
  automationFire: 'automation.fire',
  langfuseRetention: 'langfuse.retention',
  workerRunReaper: 'worker-run.reap',
  missionRunReaper: 'mission-run.reap',
  artifactImageSweep: 'artifact-image.sweep',
  evalRefresh: 'eval.refresh',
  bulkBriefRegenerate: 'brief.bulk-regenerate',
  durablePrune: 'durable.prune',
  needsYouSweep: 'needs-you.sweep',
  missionRunResume: 'mission-run.resume',
  orgReview: 'org.review',
  usageReviewRollup: 'usage-review.rollup',
  personalRhythmSweep: 'personal.rhythm-sweep',
  personalRhythm: 'personal.rhythm',
  mailThreadStateBackfill: 'mail.thread-state-backfill',
  sitePublishSettle: 'site.publish-settle',
  sitePublishMerge: 'site.publish-merge',
  askHandBack: 'ask.hand-back',
  thirdPartyLiveChatSweep: 'live-chat.sweep',
} as const;

const twice = { attempts: 2, intervalSeconds: 10, backoff: 2 };

defineJob<{ orgId: string; sourceId: number; incremental?: boolean }>(JOB.sourceSync, async (input) => {
  const { syncSourceActivity } = await import('./sourceSync');
  return syncSourceActivity({ orgId: input.orgId, sourceId: input.sourceId, incremental: input.incremental ?? true });
}, { retry: { attempts: 3, intervalSeconds: 5, backoff: 2 } });

defineJob<{ orgId: string; workflowSlug: string; input?: Record<string, unknown> }>(JOB.workflowTrigger, async (input) => {
  const { startWorkflowRunActivity } = await import('./startWorkflowRun');
  return startWorkflowRunActivity({ orgId: input.orgId, workflowSlug: input.workflowSlug, input: input.input ?? {} });
}, { retry: twice });

defineJob<{ orgId: string; missionSlug: string }>(JOB.missionCheck, async (input) => {
  const { startMissionRunActivity } = await import('./startMissionRun');
  return startMissionRunActivity({ orgId: input.orgId, missionSlug: input.missionSlug });
}, { retry: twice });

defineJob<import('./fireAutomation').FireAutomationActivityInput>(JOB.automationFire, async (input) => {
  const { fireAutomationActivity } = await import('./fireAutomation');
  return fireAutomationActivity(input);
}, { retry: twice });

defineJob(JOB.langfuseRetention, async () => {
  const { pruneLangfuseTracesActivity } = await import('./langfuseRetention');
  return pruneLangfuseTracesActivity();
}, { retry: { attempts: 3, intervalSeconds: 10, backoff: 2 } });

defineJob(JOB.workerRunReaper, async () => {
  const { reapWorkerRunsActivity } = await import('./reapWorkerRuns');
  return reapWorkerRunsActivity();
}, { retry: twice });

defineJob(JOB.missionRunReaper, async () => {
  const { reapMissionRunsActivity } = await import('./reapMissionRuns');
  return reapMissionRunsActivity();
}, { retry: twice });

defineJob(JOB.artifactImageSweep, async () => {
  const { sweepArtifactImagesActivity } = await import('./sweepArtifactImages');
  return sweepArtifactImagesActivity();
});

/** How long an eval batch is polled, and how often. */
const EVAL_POLL_MS = 60_000;
const EVAL_POLL_ATTEMPTS = 30;

defineJob<{ orgId: string; datasetSlug: string; concurrency?: number }>(JOB.evalRefresh, async (input, ctx) => {
  const { advanceEvalBatchActivity, runEvalDatasetActivity } = await import('./runEvalDataset');
  // The run's own id groups the results, so every retry of the step writes the same group.
  const result = await ctx.step('run', () => runEvalDatasetActivity({ orgId: input.orgId, datasetSlug: input.datasetSlug, runGroupId: ctx.runId, concurrency: input.concurrency }), { attempts: 3, intervalSeconds: 10, backoff: 2 });
  if (result.batchJobId === null) {
    return result;
  }
  for (let attempt = 0; attempt < EVAL_POLL_ATTEMPTS; attempt++) {
    await ctx.sleep(EVAL_POLL_MS);
    if (await ctx.step(`poll-${attempt}`, () => advanceEvalBatchActivity(result.batchJobId!), { attempts: 3, intervalSeconds: 10, backoff: 2 })) {
      return result;
    }
  }
  return result;
}, { whole: true });

/** Leads regenerated at once. */
export const BULK_BRIEF_REGENERATE_CONCURRENCY = 2;

defineJob<{ orgId: string; jobId: number; leadIds: number[]; note: string; by: string }>(JOB.bulkBriefRegenerate, async (input, ctx) => {
  const { finishBulkJobActivity, regenerateLeadBriefActivity } = await import('./bulkRegenerate');
  let landed = 0;
  let failed = 0;
  for (let i = 0; i < input.leadIds.length; i += BULK_BRIEF_REGENERATE_CONCURRENCY) {
    const chunk = input.leadIds.slice(i, i + BULK_BRIEF_REGENERATE_CONCURRENCY);
    const results = await Promise.all(chunk.map(leadId => ctx.step(`lead-${leadId}`, () => regenerateLeadBriefActivity({ orgId: input.orgId, jobId: input.jobId, leadId, note: input.note, by: input.by }), twice).catch(() => ({ state: 'failed' as const }))));
    for (const r of results) {
      if (r.state === 'landed') {
        landed += 1;
      } else {
        failed += 1;
      }
    }
  }
  await ctx.step('finish', () => finishBulkJobActivity({ orgId: input.orgId, jobId: input.jobId }));
  return { landed, failed };
}, { whole: true });

/** Finished background runs older than this are pruned from the durable tables. */
const PRUNE_AFTER_DAYS = 7;

defineJob(JOB.durablePrune, async () => {
  const { pruneFinishedJobRuns } = await import('@/libs/durable/prune');
  return pruneFinishedJobRuns(PRUNE_AFTER_DAYS);
});

// The clock on Needs you (`services/needsYou/`): open clocks, escalate, apply
// or hold defaults at their deadlines, then resume any parked run whose
// questions were answered. Every row it cannot process says why and is retried
// on the next pass, so a failure here never needs a retry of the whole job.
defineJob(JOB.needsYouSweep, async () => {
  const { sweepDecisionClocks } = await import('@/services/needsYou/DecisionClockService');
  const { healParkedGates } = await import('@/services/needsYou/ResumeGateService');
  const clocks = await sweepDecisionClocks();
  const gates = await healParkedGates();
  return { ...clocks, gates };
});

// A mission run parked on its questions, picked up again once they are answered
// (`ResumeGateService.resumeGate`). The claim is the run's own conditional write,
// so a second start of the same resume finds nothing to do.
defineJob<{ orgId: string; runId: number; gateId: number }>(JOB.missionRunResume, async (input) => {
  const { resumeParkedMissionRun } = await import('@/services/needsYou/ResumeGateService');
  return resumeParkedMissionRun(input);
});

// The weekly org review (`services/orgReview`): reads the workspace's evidence,
// files `org.change` proposals on Needs you, and runs the learning compaction
// when it is due. Retried once — a re-run refreshes the cards it already
// filed rather than doubling them (each proposal has a dedup key).
defineJob<{ orgId: string }>(JOB.orgReview, async (input) => {
  const { orgReviewLine, runOrgReview } = await import('@/services/orgReview/OrgReviewService');
  const result = await runOrgReview(input.orgId);
  console.warn(`[durable] ${orgReviewLine(result)}`);
  return result;
}, { retry: twice });

// The operator's daily roll-up of every workspace's usage review
// (`services/usageReview/rollup.ts`). Scheduled only where an extension names
// the operator; it reads the day's reports back and publishes, never re-judges.
defineJob(JOB.usageReviewRollup, async () => {
  const { usageReview } = await import('@/libs/usageReviewBridge');
  const { runOperatorRollup } = await usageReview();
  const out = await runOperatorRollup();
  console.warn('[durable] usage review roll-up', 'skipped' in out ? out : { workspaces: out.workspaces, published: out.published.length, mailed: out.mailed.sent });
  return out;
}, { retry: twice });

// A person's morning brief and evening wrap (docs/guides/morning-brief.md): the
// sweep is the scheduler — it starts each due one under a once-only id — and
// the delivery publishes it through the one personal-brief composer
// (`services/briefings/personal.ts`), then tells the person in their chat.
defineJob(JOB.personalRhythmSweep, async () => {
  const { sweepRhythms } = await import('@/services/personal/rhythm/schedule');
  const out = await sweepRhythms();
  // What is urgent for the people who push (docs/guides/push-to-you.md).
  const { sweepUrgent } = await import('@/services/personal/urgent');
  const urgent = await sweepUrgent();
  return { made: out.made, started: out.started.length, skipped: out.skipped, inactive: out.inactive, urgentPushed: urgent.pushed };
}, { retry: twice });

defineJob<{ userId: string; accountId: string; kind: 'brief' | 'wrap'; day: string; timeZone: string }>(JOB.personalRhythm, async (input) => {
  const { deliverPersonalBrief } = await import('@/services/briefings/personalDelivery');
  const out = await deliverPersonalBrief(input);
  return out.delivered ? { delivered: true, briefingId: out.briefingId, conversationId: out.conversationId } : { delivered: false, reason: out.reason };
}, { retry: twice });

/**
 * Thread state for mail synced before it existed (`services/mail/threadLabeller.ts`):
 * one Gmail source, the last `windowDays`, batch by batch as durable steps, so
 * a restart resumes after the last finished batch. Idempotent; charged to
 * `platform:retrieval.state` as it goes. Started by
 * `npm run mail:backfill-thread-state -- --apply --job`.
 */
defineJob<{ orgId: string; sourceId: number; windowDays?: number }>(JOB.mailThreadStateBackfill, async (input, ctx) => {
  const { planThreadStateBackfill, runThreadStateBackfill } = await import('@/services/mail/threadLabeller');
  const { logger } = await import('@/libs/Logger');
  const plan = await ctx.step('plan', () => planThreadStateBackfill({ orgId: input.orgId, sourceId: input.sourceId, windowDays: input.windowDays }));
  if (!plan) {
    return { skipped: 'no such Gmail source, or the mailbox could not be read' };
  }
  logger.info(`thread-state backfill ${plan.sourceSlug} (${plan.orgId}): ${plan.threadIds.length} threads in ${plan.windowDays} days, ${plan.alreadyLabelled} already labelled, at most ${plan.maxLabels} labels (~${(plan.maxCents / 100).toFixed(2)} USD)`);
  return runThreadStateBackfill(plan, { step: ctx.step, sleep: ctx.sleep, log: line => logger.info(line) });
}, { whole: true });

/** How often a Squarespace publish run is looked at, and for how long: a queue of runs ahead of it, each up to 15 minutes of work. */
const PUBLISH_POLL_MS = 20_000;
const PUBLISH_POLL_ATTEMPTS = 1_080;

// A page published to Squarespace (`services/publish/sitePublish.ts`): follow one run (a draft or
// going live), start it when its turn comes if it was queued, then read the post back from the
// site's public JSON and record it on the page. Each look is a step, so a deploy mid-wait carries on.
defineJob<import('@/services/publish/sitePublish').SettleInput>(JOB.sitePublishSettle, async (input, ctx) => {
  const { settlePublishRun } = await import('@/services/publish/sitePublish');
  for (let attempt = 0; attempt < PUBLISH_POLL_ATTEMPTS; attempt++) {
    await ctx.sleep(PUBLISH_POLL_MS);
    const out = await ctx.step(`look-${attempt}`, () => settlePublishRun(input), { attempts: 3, intervalSeconds: 10, backoff: 2 });
    if (out.done) {
      return out;
    }
  }
  return { done: false, line: 'Stopped following the publish run; its own page says how it ended.' };
}, { whole: true });

/** A page's pull request is looked at every half hour for two weeks: merging is the client's team's, on their schedule. */
const MERGE_POLL_MS = 30 * 60_000;
const MERGE_POLL_ATTEMPTS = 14 * 48;

// A page published as a pull request: published when the client's team merges it, approved again
// when they close it (`services/publish/sitePublish.ts` `settlePull`). Vocion never merges it.
defineJob<import('@/services/publish/sitePublish').PullFollow>(JOB.sitePublishMerge, async (input, ctx) => {
  const { settlePull } = await import('@/services/publish/sitePublish');
  for (let attempt = 0; attempt < MERGE_POLL_ATTEMPTS; attempt++) {
    await ctx.sleep(MERGE_POLL_MS);
    const out = await ctx.step(`look-${attempt}`, () => settlePull(input), { attempts: 3, intervalSeconds: 30, backoff: 2 });
    if (out.done) {
      return out;
    }
  }
  return { done: false, line: 'Stopped following the pull request after two weeks; the page stays publishing.' };
}, { whole: true });

// An answer to an agent's question, given anywhere but that conversation's own turn, goes back to
// the agent as a follow-up turn in its conversation (`services/inbox/handBack.ts`). Once per ask.
defineJob<import('@/services/inbox/handBack').HandBackInput>(JOB.askHandBack, async (input) => {
  const { runHandBack } = await import('@/services/inbox/handBack');
  return runHandBack(input);
}, { retry: { attempts: 2, intervalSeconds: 30, backoff: 2 } });

// Third-party live chat with a human rep (`services/thirdPartyLiveChat/sweep.ts`): ends idle and unanswered chats in bulk,
// fails starts that never finished, and closes ended chats on their provider. Never polls a provider.
// Not retried: every change is a conditional update, and the next tick is two minutes away.
defineJob(JOB.thirdPartyLiveChatSweep, async () => {
  const { runThirdPartyLiveChatSweep } = await import('@/services/thirdPartyLiveChat/sweep');
  return runThirdPartyLiveChatSweep();
});

// Every page and its cursor commit together. Replays resume the saved page,
// and a browser closing cannot abandon the import.
defineJob<{ orgId: string; userId: string }>(JOB.crmSync, async (input, ctx) => {
  const { syncCrmPage } = await import('@/services/crm/sync');
  for (let page = 0; page < 10000; page++) {
    const result = await ctx.step(`page-${page}`, () => syncCrmPage(input), { attempts: 3, intervalSeconds: 30, backoff: 2 });
    if (result.done) {
      return result;
    }
    await ctx.sleep(250);
  }
  throw new Error('CRM import reached its page limit. Resume from the saved cursor.');
}, { whole: true });
