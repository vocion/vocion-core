/**
 * EventService — the trigger runner. Turns inbound events (webhooks, internal
 * signals) into work.
 *
 * The spec is "event-driven first": most revenue work should happen when
 * something meaningful occurs — a prospect replies, a meeting ends, a deal
 * changes stage — not on a timer. Workflows already declare an event trigger
 * in their manifest (`trigger: { type: 'event', event, filter? }`); nothing
 * dispatched to them. This does: `emitEvent` records the event (deduped),
 * finds the workflows subscribed to that type whose filter matches, and starts
 * each one with the payload as input. Durability of the started run is the
 * workflow engine's job (the durable engine); this is the fan-out.
 */

import type { CausalChain, SkipReason } from '@/services/automations/fireGuards';
import { and, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { eventLogSchema, workflowSchema } from '@/models/Schema';
import { eventFireCeiling, selfTriggerReason } from '@/services/automations/fireGuards';
import { matchesFilter, subscribesTo } from '@/services/eventFilter';
import { startWorkflow } from '@/services/WorkflowService';
import { readWorkspacePauseWithName, refusalMessage } from '@/services/workspacePause';

// The pure half of subscription matching lives in a leaf, so the decision
// page can preview a match without loading the bus (`services/eventFilter`).
export { matchesFilter, subscribesTo };

export type EmitEventInput = {
  orgId: string;
  /** Event type, e.g. `prospect.reply`. Matches a workflow trigger's `event`. */
  type: string;
  payload?: Record<string, unknown>;
  /** Provider-namespaced idempotency key; a repeat no-ops. */
  dedupeKey?: string;
  invokedBy?: string;
  /**
   * How a subscribed automation's work runs. `inline` (the default) awaits the
   * whole fire, which for a mission check is the entire agent pass: right for
   * a worker with nobody waiting, wrong inside a request. `background` records
   * the fire, answers with its `automationRunId`, and completes the pass after
   * the response (Next's `after`), so a click that emits an event is never
   * held open for minutes. Only a caller in a request scope may pass it.
   *
   * `auto` is for an emitter that cannot know where it runs — a record
   * written from a chat turn, a job on the durable executor, an action a trust
   * rule executed inside another event's pass. Inside a request scope a
   * `job` automation (plain code, milliseconds) runs where the event was
   * raised and anything that runs an agent goes to the background; outside
   * one, everything runs inline, since nobody is waiting on the caller.
   */
  dispatchMode?: 'inline' | 'background' | 'auto';
  /**
   * Skip the per-automation fire ceiling for this event. Only for a caller
   * that is itself the pacing: the bulk regenerate workflow walks its leads
   * two at a time on the worker, so a ceiling meant to stop a storm of
   * request-time events would here drop every lead past the sixth and fold
   * them into one coalesced fire that briefs one lead (ticket 071).
   */
  ignoreCeiling?: boolean;
  /**
   * The automation fires whose work raised this event, newest first. A
   * mission run started by a check carries the check's automation; the
   * matcher skips every automation on the chain, so nothing is ever fired by
   * its own run's residue (`services/automations/fireGuards.ts`). Recorded on
   * the event row. Omit when no automation is behind the event.
   */
  causedBy?: CausalChain | null;
};

/**
 * Event types Vocion emits from its own code, as opposed to the ones an
 * outside caller invents and posts to `/api/v1/events`.
 *
 * They live here, beside `EmitEventInput.type`, because this is the only place
 * that defines what an event *is*; a workspace author writes one of these
 * strings into an automation's `when.event` (see `AutomationManifestSchema`)
 * and gets the payload documented below as the run's input. Renaming one
 * breaks every workspace that subscribes to it, so treat these as public API.
 */
export const SOURCE_SYNC_COMPLETED = 'source.sync_completed';

/**
 * Payload of a `source.sync_completed` event.
 *
 * These are the fields an automation's `when.filter` can match on and the keys
 * its workflow or mission receives as input, so they are a contract, not a
 * debug dump: every one is a scalar (filters compare with `===`) and none of
 * them carries document content.
 */
export type SourceSyncCompletedPayload = {
  /** `knowledge_source.id` of the source that finished syncing. */
  sourceId: number;
  /** Source slug — the stable, human-readable handle a filter should use. */
  sourceSlug: string;
  /** Connector slug behind the source, e.g. `web`, `notion`. */
  connector: string;
  /** True when only documents changed since the last run were requested. */
  incremental: boolean;
  created: number;
  updated: number;
  unchanged: number;
  tombstoned: number;
  /** Documents the run could not ingest. A completed sync can still be > 0. */
  errors: number;
  /** ISO timestamp of the run's cutoff, i.e. when the sync started reading. */
  completedAt: string;
};

// `source.connected` is named in a leaf, so the credential store can emit it
// without importing the bus (`services/eventNames.ts`).
export { SOURCE_CONNECTED } from '@/services/eventNames';

/**
 * Payload of a `source.connected` event. Scalars only, as with every event
 * payload: a `when.filter` compares with `===`.
 */
export type SourceConnectedPayload = {
  /** Connector slug the install is keyed by, e.g. `github`, `jira`, `slack`. */
  connector: string;
  /** `source_install.id` the credential hangs off. */
  installId: number;
  /** `source_credential.id` of the row just written. */
  credentialId: number;
  /** The person who connected it, or `system` for a seeded credential. */
  connectedBy: string;
  /** ISO timestamp of the write. */
  connectedAt: string;
};

/**
 * A lead that was enrolled in a sequence has done something a person should
 * pick up: replied to a send, or booked a meeting. Emitted by
 * `HandoffTriggerService` after a HubSpot contacts sync moves the lead's
 * reply or meeting timestamp past what the watcher had seen, and past the
 * enrollment decision. One event per new timestamp, deduped on it.
 */
/**
 * An artifact was created or a new version of it was written — by an agent, a
 * person or a system pass. Emitted fire-and-forget from `ArtifactService` so a
 * save never waits on its subscribers. The wiki plugin subscribes with
 * `filter: { folder: wiki }` to index pages for search (`index-artifact`).
 */
export const ARTIFACT_SAVED = 'artifact.saved';

/**
 * A business object was created — by a person in the app, an agent's
 * proposal, a worker over the API, or a service. Raised from every create
 * path (`services/objects/objectCreated.ts`), so a plugin can start work the
 * moment a record exists instead of waiting for a schedule to notice it (an
 * automation subscribes with `filter: { objectType: <type> }`). Deduped on
 * the object id.
 */
export const OBJECT_CREATED = 'object.created';

/**
 * A business object's fields were written (`objects.update_meta`): which type,
 * which fields, by whom. Domain-free — a plugin decides what a change means.
 * Payload: `objectId`, `objectType`, `fields`
 * (comma-joined, sorted: the fields whose value changed, less any path the
 * type keeps for itself — `x-bookkeeping`), `actor`, `byPerson`, `orgId`. A
 * write that changed none of them raises nothing. An automation names the
 * fields it reads with `when.filter.fieldsAny`.
 */
export const OBJECT_UPDATED = 'object.updated';

/** Payload of `object.created`. Scalars only — `when.filter` compares with `===`. */
export type ObjectCreatedPayload = {
  objectId: number;
  /** The fields it was born with, comma-joined and sorted — what `fieldsAny` filters read, as on `object.updated`. */
  fields: string;
  /** The object type's slug, e.g. `incident`. What a filter should match on. */
  objectType: string;
  title: string;
  /** `app` (a person in the dashboard) | `proposal` (an agent's approved proposal) | `api` | `service`. */
  source: string;
  /** The conversation the record was filed from, when it was filed in one. */
  conversationId: number | null;
  /** Who wrote it: a user id, `agent:<slug>`, `token:<id>`, or `system`. */
  actor: string;
  /** True when a person asked for it — their own write, or their turn in a conversation. */
  byPerson: boolean;
  /** `orgId` rides along so a job reading the payload never has to guess the tenant. */
  orgId: string;
};

/** Payload of `artifact.saved`. Scalars only — `when.filter` compares with `===`. */
export type ArtifactSavedPayload = {
  artifactId: number;
  kind: string;
  /** Top-level folder (`wiki`), or null. */
  folder: string | null;
  title: string;
  version: number;
  /** `created` for v1, `revised` after. */
  change: 'created' | 'revised';
  /** `agent` | `human` | `system`. */
  authorKind: string;
  recordType: string | null;
  recordId: string | null;
};

/**
 * A person answered an ask (docs/entities/ask.md) — approved it, rejected it,
 * chose an option, wrote an "other", or marked it done. Emitted fire-and-forget
 * from `AskService.decideAsk`, the one place a human's answer is written, so a
 * plugin can act on the decision without polling: an automation subscribes
 * with `filter: { agentSlug: <its seat>, kind: recommendation }` to write the
 * decision back on the record and assemble the next batch only once the last
 * one is decided. Distinct from the adoption stream's `ask.decided` row, which
 * is a metric, not a trigger.
 */
export const ASK_DECIDED = 'ask.decided';

/** Payload of `ask.decided`. Scalars, which `when.filter` compares with `===`, plus the records it was about. */
export type AskDecidedPayload = {
  askId: number;
  /** The ask's kind — `approval`, `merge`, `recommendation`, … */
  kind: string;
  /** The resulting status: `approved`, `rejected` or `done`. */
  status: string;
  /** `approve`, `reject`, `done`, `other`, or the option id chosen. */
  decision: string;
  /** Whether the asker owes a read of the note (an "other" on a ruling, approval or recommendation). */
  followUp: boolean;
  /** Who filed it, when an agent did; null for a service or an outside caller. */
  agentSlug: string | null;
  teamSlug: string | null;
  /** The decision sheet it belonged to, so a subscriber can tell when a whole batch is decided. */
  groupKey: string | null;
  /** The filer's idempotency key, when it was filed from outside. */
  sourceRef: string | null;
  /**
   * The records the ask was about — `[{ type, id }]`, an object type slug
   * and the object's id — so a subscriber can write the answer back onto
   * them. The one non-scalar here: `when.filter` cannot match on it, so
   * filter on `agentSlug` and `kind` and read the refs off the payload.
   */
  objectRefs: Array<{ type: string; id: string }>;
  decidedBy: string;
  /** ISO timestamp of the decision. */
  decidedAt: string;
};

/**
 * SEO work queued for the strategist's background run (`services/seo/work.ts`),
 * so writing and reviewing never run inside a person's chat turn. The SEO
 * plugin's `seo-continue` automation runs its standing mission on it.
 * Payload: `reason` — `write` (a person asked for the released pages),
 * `revise` (the editor sent a draft back: `pageId`, `round`, `findings`) or
 * `signoff` (a person answered: `askId`, `decision`, `kind` page | plan,
 * `signoff` or `plan`, `note`) — plus `batchId`, `projectId`, `writable`
 * and `line`. Deduped per hand-off.
 */
export const SEO_WORK_QUEUED = 'seo.work_queued';

/**
 * A record's status moved (`services/objects/statusField.ts` `markStatus`):
 * one event for every step a record takes, so whatever follows a record — a
 * notification, an automation — hears each move once, with the sentence the
 * step was written with. Scalars only.
 */
export const RECORD_STATUS_MARKED = 'record.status_marked';

/** Payload of `record.status_marked`. */
export type RecordStatusMarkedPayload = {
  recordId: number;
  /** The record's type slug, as the workspace declares it. */
  typeSlug: string;
  /** The status field's name on the record (`status`). */
  field: string;
  /** The value written. */
  value: string;
  /** The group the value belongs to, by its role: proposed, progress, done, archived. */
  groupRole: string;
  /** Whether this status waits on a person (the type's `x-needs-you`): a card is up, or the work stopped. */
  needsYou: boolean;
  /** The transition that named it. */
  transition: string;
  /** The sentence that went with it, or empty. */
  line: string;
  at: string;
};

export const LEAD_REPLIED = 'lead.replied';
export const LEAD_MEETING_BOOKED = 'lead.meeting_booked';

/**
 * Payload of `lead.replied` and `lead.meeting_booked`. Scalars only, for the
 * same reason as `SourceSyncCompletedPayload`: a `when.filter` compares with
 * `===`, and an automation's mission check receives these keys verbatim as
 * its trigger payload.
 */
export type LeadHandoffTriggerPayload = {
  /** `lead_brief.id` of the enrolled lead. */
  leadBriefId: number;
  /** CRM mirror ref, e.g. `contacts:9412`. What `save_handoff_brief` takes. */
  contactRef: string;
  /** The HubSpot contact id, for the live read tools. */
  hubspotId: string | null;
  contactName: string;
  /** Which signal moved: the handoff trigger the skill records. */
  trigger: 'reply' | 'meeting';
  /** ISO timestamp HubSpot stamped on the reply or the meeting activity. */
  observedAt: string;
};

/**
 * A reviewer pressed Regenerate on a lead brief. Emitted by the regenerate
 * route after the lead is reset to the queued lane with the reviewer's note;
 * an automation subscribed to it (`regenerate-brief-on-request` in the Metacto
 * workspace) briefs and drafts that one lead at once instead of waiting for
 * the hourly pass. Payload: `briefId`, `contactRef`, `contactName`, `note`.
 */
export const PERSONALIZATION_BRIEF_REGENERATE_REQUESTED = 'personalization.brief_regenerate_requested';

/**
 * A reviewer pressed Regenerate on ONE of a lead's three artifacts — the
 * research brief, the outreach recommendation, or the draft sequence
 * (`docs/specs/personalization-v2.md`). The brief's own event above is kept
 * because a workspace automation already subscribes to it and a brief
 * regeneration still resets the whole chain; this one carries `target` so an
 * automation can run only the stage that was asked for.
 *
 * Payload: `leadId`, `target` (`brief` | `recommendation` | `sequence`),
 * `contactRef`, `contactName`, `note` (the instruction, which also becomes the
 * new artifact version's change summary).
 */
export const PERSONALIZATION_ARTIFACT_REGENERATE_REQUESTED = 'personalization.artifact_regenerate_requested';

/**
 * The GitHub source's events — `pr.opened`, `pr.synchronized`,
 * `pr.checks_completed`, `pr.review_submitted`, `pr.merged`, `pr.closed` and
 * `run.failed` — live in `libs/github/events.ts` with their payload types,
 * beside the pure mapping both the poller and the webhook receiver share.
 * Same contract as the constants above: renaming one breaks subscribers.
 */

export type EmitEventResult = {
  eventId: number | null;
  deduped: boolean;
  triggered: Array<{ slug: string; runId: number }>;
  /** Automations that matched and were refused by a guard, with the `skipped` run row that says why. */
  skipped: Array<{ slug: string; automationRunId: number; reason: SkipReason }>;
};

/**
 * The slugs of this org's agents authored `initiative: low` — the ones that
 * sit debriefs out.
 * @param orgId - Tenant.
 */
async function lowInitiativeAgents(orgId: string): Promise<Set<string>> {
  const { agentSchema } = await import('@/models/Schema');
  const rows = await db
    .select({ slug: agentSchema.slug })
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.initiative, 'low')));
  return new Set(rows.map(r => r.slug));
}

/**
 * Completion events — the moments a piece of work is over and its residue is
 * worth reading back into the record. A debrief is an automation that
 * subscribes to one of these: the wiki researcher asking whether a standing
 * fact changed, the product manager writing what shipped on the request.
 *
 * All five payloads are scalar (filterable) and carry the ids a mission needs
 * to read the work itself, plus a `summary` short enough to sit in a brief.
 * Each is raised from the one place the terminal status is written, under a
 * dedupe key on the row id, so a retried write raises nothing twice.
 */
export const WORKER_RUN_COMPLETED = 'worker_run.completed';
export const WORKER_RUN_FAILED = 'worker_run.failed';
export const MISSION_RUN_COMPLETED = 'mission_run.completed';
export const CONVERSATION_ENDED = 'conversation.ended';
export const AUTOMATION_RUN_COMPLETED = 'automation_run.completed';
/**
 * A mission-check fire ended in an error — the model failed, the required
 * tool never landed, the mission was missing. `automation_run.completed` is
 * raised only for a check that produced a result, so without this a fire that
 * threw left nothing for its owner to answer: the work simply did not happen
 * and nobody was told why. Payload: `automationRunId`, `slug`, `kind`,
 * `error` (the first 500 characters), `completedAt`.
 */
export const AUTOMATION_RUN_FAILED = 'automation_run.failed';

/**
 * The event types that mean "work finished" — `pr.merged` from the GitHub
 * source included. An automation on any of these is a debrief, and an agent
 * whose `initiative` is `low` sits debriefs out: its automations on these
 * types are skipped, and the event log's `triggered` list says nothing fired.
 * A schedule or any other event is unaffected — a low-initiative curator
 * still runs its Friday pass.
 */
export const DEBRIEF_EVENTS: ReadonlySet<string> = new Set([
  WORKER_RUN_COMPLETED,
  WORKER_RUN_FAILED,
  MISSION_RUN_COMPLETED,
  CONVERSATION_ENDED,
  AUTOMATION_RUN_COMPLETED,
  AUTOMATION_RUN_FAILED,
  'pr.merged',
]);

/** Payload of `worker_run.completed` and `worker_run.failed`. */
export type WorkerRunEndedPayload = {
  workerRunId: number;
  agentSlug: string;
  /** `worker` | `lead` | `board` | `red-team` | `compact` | `snapshot`. */
  kind: string;
  /** `completed` | `cancelled` on the completed event; `failed` on the failed one. */
  status: string;
  /** The worker's own account of the run, or the error on a failure. Trimmed to 500 characters. */
  summary: string;
  /** The record the run was queued against, when the creator named one. */
  recordType: string | null;
  recordId: number | null;
  attempt: number;
  cents: number;
  completedAt: string;
};

/** Payload of `mission_run.completed`. */
export type MissionRunCompletedPayload = {
  missionRunId: number;
  missionId: number | null;
  missionSlug: string | null;
  title: string;
  /** The lead agent of the run's team. */
  agentSlug: string;
  /** `planned` for a brief a person or the planner decomposed; `check` for an automation's mission check. */
  mode: 'planned' | 'check';
  /** The last task's output, trimmed to 500 characters — the run's answer. */
  summary: string;
  tasksTotal: number;
  tasksFailed: number;
  completedAt: string;
};

/** Payload of `conversation.ended`. */
export type ConversationEndedPayload = {
  conversationId: number;
  agentSlug: string;
  title: string;
  /** `app` | `slack` | `email` | `mcp`. */
  surface: string;
  messageCount: number;
  /** When the last message landed; the idle window is measured from here. */
  lastMessageAt: string;
  /** `idle` — no turn for the sweep's window. The only way a conversation ends today. */
  endedBy: 'idle';
  /** The title, which the first message named. */
  summary: string;
  endedAt: string;
};

/** Payload of `automation_run.completed` — only for a `checkMission` fire that produced a result. */
export type AutomationRunCompletedPayload = {
  automationRunId: number;
  /** The automation's slug. */
  slug: string;
  /** What the run was doing, to what, in words (`libs/work/runLabel.ts`) — what a notification names it by. */
  label: string;
  kind: 'mission_check';
  missionRunId: number;
  missionRunStatus: string;
  tasksOk: number;
  tasksFailed: number;
  summary: string;
  completedAt: string;
};

/** Payload of `automation_run.failed`. */
export type AutomationRunFailedPayload = {
  automationRunId: number;
  slug: string;
  kind: 'mission_check';
  error: string;
  completedAt: string;
};

/**
 * Whether this code is running inside a request, where `after` can hold work
 * until the response is sent. Asked by scheduling nothing: `after` throws
 * outside a request scope (a script, the durable executor).
 */
async function inRequestScope(): Promise<boolean> {
  try {
    const { after } = await import('next/server');
    after(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * How one subscriber's fire runs for this event's dispatch mode.
 * @param mode - The emitter's `dispatchMode`.
 * @param doConfig - The automation's `do`; a `job` is plain code.
 * @param doConfig.job
 */
async function runsInBackground(mode: EmitEventInput['dispatchMode'], doConfig: { job?: string } | null | undefined): Promise<boolean> {
  if (mode === 'background') {
    return true;
  }
  if (mode !== 'auto' || doConfig?.job) {
    return false;
  }
  return inRequestScope();
}

/**
 * Dispatch an event: dedupe, find subscribed workflows, start each match.
 * @param input
 */
export async function emitEvent(input: EmitEventInput): Promise<EmitEventResult> {
  const payload = input.payload ?? {};

  // Idempotency — a redelivered webhook with the same key is a no-op.
  if (input.dedupeKey) {
    const [existing] = await db
      .select({ id: eventLogSchema.id })
      .from(eventLogSchema)
      .where(and(eq(eventLogSchema.orgId, input.orgId), eq(eventLogSchema.dedupeKey, input.dedupeKey)))
      .limit(1);
    if (existing) {
      return { eventId: existing.id, deduped: true, triggered: [], skipped: [] };
    }
  }

  // Find active workflows subscribed to this event type whose filter matches.
  const workflows = await db
    .select({ slug: workflowSchema.slug, trigger: workflowSchema.trigger, status: workflowSchema.status })
    .from(workflowSchema)
    .where(eq(workflowSchema.orgId, input.orgId));

  const matches = workflows.filter((w) => {
    if (w.status !== 'active') {
      return false;
    }
    const t = w.trigger as { type?: string; event?: string; filter?: unknown };
    return t?.type === 'event' && t.event === input.type && matchesFilter(payload, t.filter);
  });

  const triggered: Array<{ slug: string; runId: number }> = [];
  const skipped: EmitEventResult['skipped'] = [];
  // The workspace's off switch, read once per event rather than once per
  // subscriber. While it is held, the event is still RECORDED — a worker that
  // was already running finishes and reports, and its completion belongs in
  // the log — but it raises nothing: the fire is what a pause refuses.
  const workspacePause = await readWorkspacePauseWithName(input.orgId);
  for (const w of workspacePause ? [] : matches) {
    try {
      const run = await startWorkflow({
        orgId: input.orgId,
        slug: w.slug,
        input: payload,
        triggerContext: { event: input.type, ...payload },
        invokedBy: input.invokedBy ?? `event:${input.type}`,
      });
      triggered.push({ slug: w.slug, runId: run.id });
    } catch {
      // A single workflow failing to start shouldn't drop the whole event;
      // it's recorded in the event_log's `triggered` list only on success.
    }
  }

  // Automations are the first-class event subscribers ({when: {event}} ->
  // {do: workflow | checkMission}). The workflow-embedded triggers above
  // remain as a deprecated legacy path.
  const { automationSchema } = await import('@/models/Schema');
  const {
    beginAutomationFire,
    completeAutomationFire,
    countRecentEventFires,
    fireAutomation,
    recordSkippedFire,
    scheduleCoalescedFire,
  } = await import('@/services/AutomationService');
  const causedBy = input.causedBy && input.causedBy.length > 0 ? input.causedBy : null;
  const automations = await db
    .select()
    .from(automationSchema)
    .where(eq(automationSchema.orgId, input.orgId));
  // Debriefs are gated on the owning agent's initiative; the roster is read
  // once per event and only when an automation is actually a debrief.
  let lowInitiative: Set<string> | null = null;
  for (const a of automations) {
    if (a.status !== 'active' || !subscribesTo(a.whenConfig.event, input.type) || !matchesFilter(payload, a.whenConfig.filter)) {
      continue;
    }
    // A PAUSED AUTOMATION IS NOT SKIPPED SILENTLY (2026-10-01, #294: an
    // automation had been paused for ten days, the event it answers came, and
    // nothing anywhere said that nothing would answer it). The pause is a
    // person's choice and is honoured; the match is written as a `skipped`
    // row — "would have …, but <automation> is paused" — with the move that
    // resumes it.
    if (a.pausedAt) {
      if (!workspacePause) {
        const { recordPausedMatch } = await import('@/services/automations/pausedMatch');
        const paused = await recordPausedMatch(input.orgId, { slug: a.slug, name: a.name, pausedAt: a.pausedAt, pausedBy: a.pausedBy, pausedNote: a.pausedNote }, { event: input.type, payload, causedBy });
        if (paused.automationRunId !== null) {
          skipped.push({ slug: a.slug, automationRunId: paused.automationRunId, reason: 'automation_paused' });
        }
      }
      continue;
    }
    if (workspacePause) {
      // A refused match, written down. Unlike the per-automation pause above
      // — which is skipped silently, because the pause is already on that
      // automation's record — a workspace pause leaves no row on any
      // automation at all, so without this the log for the whole afternoon
      // would simply be empty and nobody could tell a stop from an outage.
      const detail = refusalMessage(workspacePause, 'automation_fire');
      const skipId = await recordSkippedFire(input.orgId, a.slug, {
        event: input.type,
        payload,
        result: { kind: 'skipped', reason: 'workspace_paused', detail, event: input.type, causedBy },
      });
      skipped.push({ slug: a.slug, automationRunId: skipId, reason: 'workspace_paused' });
      continue;
    }
    // A low-initiative agent does not debrief (`agent.initiative`): its
    // automations on completion events are skipped, not refused — nothing in
    // the run log, since the agent was authored not to volunteer.
    if (DEBRIEF_EVENTS.has(input.type) && a.ownerAgentSlug) {
      lowInitiative ??= await lowInitiativeAgents(input.orgId);
      if (lowInitiative.has(a.ownerAgentSlug)) {
        continue;
      }
    }
    try {
      // An automation never fires on its own run's event. The chain on the
      // event names the fires behind it; a candidate on that chain, or one
      // whose own mission just completed, is refused and the refusal logged.
      // Sixty `wiki-debrief` runs in minutes on 20 September is why.
      const selfTrigger = selfTriggerReason(a, { type: input.type, payload, causedBy });
      if (selfTrigger) {
        const skipId = await recordSkippedFire(input.orgId, a.slug, {
          event: input.type,
          payload,
          result: { kind: 'skipped', reason: 'self_trigger', detail: selfTrigger, event: input.type, causedBy },
        });
        skipped.push({ slug: a.slug, automationRunId: skipId, reason: 'self_trigger' });
        continue;
      }
      // The ceiling: past `when.maxFiresPer10m` event fires in the window,
      // the fire is held and one coalesced fire is arranged for after it.
      const ceiling = input.ignoreCeiling ? null : eventFireCeiling(a.whenConfig);
      if (ceiling !== null && await countRecentEventFires(input.orgId, a.slug) >= ceiling) {
        const coalesce = await scheduleCoalescedFire(input.orgId, a.slug);
        const skipId = await recordSkippedFire(input.orgId, a.slug, {
          event: input.type,
          payload,
          result: {
            kind: 'skipped',
            reason: 'rate_limited',
            detail: `over ${ceiling} event fire${ceiling === 1 ? '' : 's'} in ten minutes (when.maxFiresPer10m); ${coalesce === 'unreachable' ? 'the durable engine was unreachable, so this fire will not be replayed' : 'held for one coalesced fire after the window'}`,
            event: input.type,
            causedBy,
            ceiling,
            coalesce,
            coalescedInto: null,
          },
        });
        skipped.push({ slug: a.slug, automationRunId: skipId, reason: 'rate_limited' });
        continue;
      }
      if (await runsInBackground(input.dispatchMode, a.doConfig)) {
        // The fire's row exists before we answer; the pass itself runs after
        // the response. A mission check holds an agent loop for minutes, and
        // the caller here is a request a person is waiting on.
        const pending = await beginAutomationFire(input.orgId, a.slug, {
          input: payload,
          invokedBy: input.invokedBy ?? `event:${input.type}`,
          causedBy,
        });
        const { after } = await import('next/server');
        after(async () => {
          await completeAutomationFire(pending).catch(() => {
            /* recorded on the run row by completeAutomationFire */
          });
        });
        triggered.push({ slug: `automation:${a.slug}`, runId: pending.automationRunId });
      } else {
        const res = await fireAutomation(input.orgId, a.slug, {
          input: payload,
          invokedBy: input.invokedBy ?? `event:${input.type}`,
          causedBy,
        });
        triggered.push({ slug: `automation:${a.slug}`, runId: res.runId });
      }
    } catch (err) {
      // One bad automation never drops the event, and never vanishes either
      // (2026-09-30, PR #140: the automation meant to send a red CI back to
      // the engineer matched, threw before its run row existed, and the
      // event's `triggered` list was empty with no trace of why; the task
      // then sat "awaiting review" for seven hours). The failure is a run row
      // with its error, where the fire would have been, and a log line.
      const message = (err as Error)?.message ?? String(err);
      console.warn('[events] an automation matched and could not start', { orgId: input.orgId, slug: a.slug, event: input.type, message });
      const skipId = await recordSkippedFire(input.orgId, a.slug, {
        event: input.type,
        payload,
        result: { kind: 'skipped', reason: 'fire_failed', detail: `matched ${input.type} and could not start: ${message}`.slice(0, 500), event: input.type, causedBy },
        error: message,
      }).catch(() => null);
      if (skipId !== null) {
        skipped.push({ slug: a.slug, automationRunId: skipId, reason: 'fire_failed' });
      }
    }
  }

  const [row] = await db
    .insert(eventLogSchema)
    .values({ orgId: input.orgId, type: input.type, payload, dedupeKey: input.dedupeKey ?? null, triggered, invokedBy: input.invokedBy ?? null, causedBy })
    .returning({ id: eventLogSchema.id, createdAt: eventLogSchema.createdAt });

  // A RUN WAITING FOR THIS EVENT HEARS IT (backlog 054): the durable runs
  // that opened a wait matching it are sent it now. Never throws; a run that
  // misses the send finds the event here when its wait opens.
  const { forwardEvent } = await import('@/libs/durable');
  await forwardEvent(input.orgId, input.type, payload, row!.createdAt);

  // NOTIFICATIONS (backlog 048): a kind a plugin or the workspace declared
  // for this event tells the people it names. Only declared kinds notify —
  // an event no rule names reaches nobody. Raised past a workspace pause on
  // purpose: a pause refuses work, and a person hearing that something
  // stopped or shipped is not work. `notifyFromEvent` never throws; a failure
  // is written on the rule and logged, never taken out on the event.
  const { notifyFromEvent } = await import('@/services/notifications/rules');
  await notifyFromEvent({ orgId: input.orgId, type: input.type, payload, eventId: row!.id, dedupeKey: input.dedupeKey ?? null });

  return { eventId: row!.id, deduped: false, triggered, skipped };
}
