import type { AskKind, AskObjectRef, AskOption, AskOutcomes, AskRisk } from '@/models/Schema';
import type { WorkspaceAddress } from '@/services/ProjectService';
import { and, asc, desc, eq, inArray, isNull, like, lte, or, sql } from 'drizzle-orm';
import { verbosityHints } from '@/features/dashboard/inbox/askText';
import { getAction } from '@/libs/actions/registry';
import { slugifyOption } from '@/libs/asks/optionId';
import { db } from '@/libs/DB';
import { workspaceUrl } from '@/libs/links';
import { DEFAULT_DECIDER } from '@/libs/needsYou/deadlines';
import { ASK_KINDS, ASK_RISKS, askSchema } from '@/models/Schema';
import { track } from '@/services/adoption/track';
import { recordAskAlignment } from '@/services/alignment/AlignmentService';

import { proposeLearningFromDecision } from '@/services/feedback/askFeedbackQueue';
import { askDecidedPayload } from '@/services/inbox/askDecided';

export type { AskKind, AskObjectRef, AskOption, AskOutcomes, AskRisk } from '@/models/Schema';
// The vocabulary lives beside the row (see `models/Schema.ts`); this is its home for readers.
export { ASK_KINDS, ASK_RISKS };

/**
 * AskService — the record of every QUESTION waiting on a HUMAN, and the one
 * place a human's answer is written.
 *
 * An ask is not an action. `action_run` is a proposed connector write that
 * executes when approved; an ask executes nothing. It is a ruling to make, a
 * credential to paste, a PR to merge by hand, a team change to bless, a gate
 * to open. Whoever filed it — an agent, an external worker, a sync script —
 * reads the answer back and acts on it.
 *
 * The shape is a question answered from a phone (the reference is how Claude
 * Code's remote control asks its operator): a short body, named options with
 * at most one recommended, and always a free-text "other" answer. Several
 * asks can share a `groupKey` and be answered as one decision sheet.
 *
 * Asks are filed from three directions, and all land on the same row:
 *   - in-process, by a service, with no `sourceRef`
 *   - by an agent, through the `ask.file` action (`libs/actions/ask-file.ts`)
 *     — proposed, gated by the trust ladder like any other write, and keyed
 *     by `sourceRef` to the action run that filed it
 *   - from outside, over `/api/v1/asks`, keyed by `sourceRef` so re-filing the
 *     same item (a file in an external approval queue, a PR) updates the open
 *     row rather than doubling it. A decided row is never reopened by a re-file.
 *
 * Every read and write here is scoped by orgId.
 */

export const ASK_STATUSES = ['open', 'approved', 'rejected', 'done', 'superseded', 'skipped'] as const;
export type AskStatus = typeof ASK_STATUSES[number];

/**
 * The statuses a decided ask can hold — everything but `open`. `skipped` is a
 * Decision the person chose not to answer: closed, with no answer, and the
 * asking agent carried on without one (`libs/decisions/decision.ts`).
 */
export const DECIDED_STATUSES = ['approved', 'rejected', 'done', 'superseded', 'skipped'] as const satisfies readonly AskStatus[];
export type DecidedStatus = typeof DECIDED_STATUSES[number];

/** The answers every ask accepts on top of its own options. */
export const FIXED_DECISIONS = ['approve', 'reject', 'done', 'other'] as const;
export type FixedDecision = typeof FIXED_DECISIONS[number];

/** Kinds where an "other" answer means the asker has to read the note and may re-ask. */
export const FOLLOW_UP_KINDS: readonly AskKind[] = ['ruling', 'approval', 'recommendation'];

/**
 * Who may answer an ask that is not a person: the trust bar (`ask.file`
 * done for you) and the deadline (`libs/needsYou/deadlines.ts`). Neither is
 * evidence — the recommendation agreeing with itself teaches nothing — and
 * neither runs an option's action as a person.
 */
const SYSTEM_DECIDERS: ReadonlySet<string> = new Set(['trust-ladder', DEFAULT_DECIDER]);

export type Ask = typeof askSchema.$inferSelect;

/** Errors the API maps 1:1 onto HTTP — the code names the situation, the status the response. */
export class AskError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_FAILED',
    message: string,
    public readonly status: 404 | 409 | 400,
  ) {
    super(message);
    this.name = 'AskError';
  }
}

export function isAskKind(value: unknown): value is AskKind {
  return typeof value === 'string' && (ASK_KINDS as readonly string[]).includes(value);
}

export function isAskRisk(value: unknown): value is AskRisk {
  return typeof value === 'string' && (ASK_RISKS as readonly string[]).includes(value);
}

export function isAskStatus(value: unknown): value is AskStatus {
  return typeof value === 'string' && (ASK_STATUSES as readonly string[]).includes(value);
}

export { slugifyOption };

/**
 * Refuse an option whose effect is an action only an end user's tap can run
 * (`cardRunnable.tapOnly`, such as `third_party_live_chat.start`). A person choosing it
 * here has no tap behind the choice, so the run could only be refused
 * (`proposeAction`): the option would be an answer that can only fail.
 * @param optionId - The option.
 * @param actionId - Its effect's action.
 */
function refuseTapOnlyEffect(optionId: string, actionId: string): void {
  const action = getAction(actionId);
  if (action?.cardRunnable?.tapOnly) {
    throw new AskError('VALIDATION_FAILED', `option "${optionId}" cannot run ${action.name}: it runs only when an end user taps it in an app's chat, so choosing it here could only fail. Offer it as a card in that app's chat instead, or leave this option without an effect.`, 400);
  }
}

/**
 * Normalise what a caller sent as `options` — bare strings, objects, or a mix —
 * into `AskOption[]`. Throws a 400 `AskError` on anything that is not one of
 * those, on a duplicate id, on more than one `recommended`, or on an effect
 * only an end user's tap can run.
 * @param raw
 */
export function normaliseOptions(raw: unknown): AskOption[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new AskError('VALIDATION_FAILED', 'options must be an array of strings or { id, label, description?, recommended?, confidence? } objects', 400);
  }
  const out: AskOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let option: AskOption;
    if (typeof item === 'string') {
      const label = item.trim();
      if (!label) {
        throw new AskError('VALIDATION_FAILED', 'an option label cannot be empty', 400);
      }
      option = { id: slugifyOption(label), label };
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      const label = typeof o.label === 'string' ? o.label.trim() : '';
      if (!label) {
        throw new AskError('VALIDATION_FAILED', 'every option needs a label', 400);
      }
      const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : slugifyOption(label);
      option = { id, label };
      if (typeof o.description === 'string' && o.description.trim()) {
        option.description = o.description.trim();
      }
      if (o.recommended === true) {
        option.recommended = true;
      }
      const act = o.action as { id?: unknown; input?: unknown } | undefined;
      if (act && typeof act === 'object' && typeof act.id === 'string' && act.id.trim()) {
        option.action = { id: act.id.trim(), input: act.input && typeof act.input === 'object' && !Array.isArray(act.input) ? act.input as Record<string, unknown> : {} };
        refuseTapOnlyEffect(id, option.action.id);
      }
      // A link option opens an in-app flow (a login, a token form); only an
      // in-app path is kept, so an option can never send a person off-site.
      if (typeof o.href === 'string' && /^\/(?!\/)/.test(o.href) && !o.href.includes('\\')) {
        option.href = o.href;
      }
      if (typeof o.look === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(o.look) && option.action) {
        option.look = o.look;
      }
      if (o.confidence !== undefined && o.confidence !== null) {
        if (typeof o.confidence !== 'number' || Number.isNaN(o.confidence) || o.confidence < 0 || o.confidence > 1) {
          throw new AskError('VALIDATION_FAILED', `option "${id}" confidence must be a number between 0 and 1`, 400);
        }
        option.confidence = o.confidence;
      }
    } else {
      throw new AskError('VALIDATION_FAILED', 'options must be strings or { id, label, description?, recommended?, confidence? } objects', 400);
    }
    if (seen.has(option.id)) {
      throw new AskError('VALIDATION_FAILED', `duplicate option id "${option.id}"`, 400);
    }
    seen.add(option.id);
    out.push(option);
  }
  if (out.filter(o => o.recommended).length > 1) {
    throw new AskError('VALIDATION_FAILED', 'at most one option may be recommended', 400);
  }
  return out;
}

/** How many records one ask may be about. A question about more than this is a report, not an ask. */
const MAX_OBJECT_REFS = 20;

/**
 * Normalise what a caller sent as `objectRefs` — `[{ type, id }]` with the id
 * as a string or a number — into `AskObjectRef[]`. Throws a 400 `AskError` on
 * anything else, on a duplicate ref, or on more than {@link MAX_OBJECT_REFS}.
 * @param raw
 */
export function normaliseObjectRefs(raw: unknown): AskObjectRef[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new AskError('VALIDATION_FAILED', 'objectRefs must be an array of { type, id } records', 400);
  }
  if (raw.length > MAX_OBJECT_REFS) {
    throw new AskError('VALIDATION_FAILED', `objectRefs may name at most ${MAX_OBJECT_REFS} records`, 400);
  }
  const out: AskObjectRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AskError('VALIDATION_FAILED', 'each objectRef must be a { type, id } record', 400);
    }
    const o = item as Record<string, unknown>;
    const type = typeof o.type === 'string' ? o.type.trim() : '';
    const id = typeof o.id === 'string' ? o.id.trim() : typeof o.id === 'number' && Number.isFinite(o.id) ? String(o.id) : '';
    if (!type || !id) {
      throw new AskError('VALIDATION_FAILED', 'each objectRef needs a type (an object type slug) and an id', 400);
    }
    const key = `${type}:${id}`;
    if (seen.has(key)) {
      throw new AskError('VALIDATION_FAILED', `duplicate objectRef "${key}"`, 400);
    }
    seen.add(key);
    out.push({ type, id });
  }
  return out;
}

/**
 * Where a person decides one ask — `/w/<workspace>/dashboard/inbox/<id>`,
 * absolute when `NEXT_PUBLIC_APP_URL` is set. The one definition of that
 * link: the API's `url` field and an agent's `file_ask` receipt both read it,
 * so a link pasted into Slack from either opens the same screen.
 * @param workspace - The workspace's slug and account (`workspaceAddressById`).
 * @param askId - The ask.
 */
export function askUrlFor(workspace: WorkspaceAddress, askId: number): string {
  return workspaceUrl(workspace.slug, `/dashboard/inbox/${askId}`, { absolute: true, accountSlug: workspace.accountSlug });
}

/**
 * The fields a filer may set, and may change on a re-file. Status is never
 * among them. On a re-file, a field left `undefined` is left as it was and a
 * field set to `null` is cleared — so a caller re-filing only `{ kind, title,
 * sourceRef }` never wipes the body, owner, risk or options it filed before.
 */
export type AskInput = {
  kind: AskKind;
  title: string;
  /** Markdown, short — the question plus a few lines of why. */
  body?: string | null;
  sourceRef?: string | null;
  agentSlug?: string | null;
  teamSlug?: string | null;
  risk?: AskRisk | null;
  /** Already normalised — see `normaliseOptions`. */
  options?: AskOption[];
  /** Already normalised — see `normaliseObjectRefs`. The records the question is about. */
  objectRefs?: AskObjectRef[];
  /** Minutes of a person's attention the decision is estimated to take. */
  decisionCost?: number | null;
  groupKey?: string | null;
  groupTitle?: string | null;
  contextUrl?: string | null;
  contextMd?: string | null;
  dueAt?: Date | null;
  notifyAt?: Date | null;
  projectId?: string | null;
  /** The conversation the Decision docks in, above its composer. */
  conversationId?: number | null;
  /** The accountable person it waits on. */
  ownerUserId?: string | null;
  /** Whether a free-text "Something else" answer is offered. */
  allowOther?: boolean;
  /** Whether several options may be chosen together. */
  multiSelect?: boolean;
  /** What each answer does, one line each, when the answer resumes work (`AskOutcomes`). */
  outcomes?: AskOutcomes | null;
};

/**
 * File an ask. With a `sourceRef` that this org has already filed, the existing
 * row is updated in place (everything a filer may set) and `created` is false
 * — its status, decision and notification state are left exactly as they were,
 * so a re-file can never reopen something a person has already decided.
 * @param opts - Tenant, the ask, and who filed it.
 * @param opts.orgId
 * @param opts.ask
 * @param opts.createdBy
 */
export async function upsertAsk(opts: { orgId: string; ask: AskInput; createdBy?: string | null }): Promise<{ ask: Ask; created: boolean }> {
  const { orgId, ask } = opts;
  // A hint, not a refusal: the screen clamps whatever arrives, but a filer
  // reading its own log learns to write the question short and put the long
  // form in contextMd.
  const hints = verbosityHints(ask);
  if (hints.length > 0) {
    console.warn(`[AskService] verbose ask "${ask.title.slice(0, 60)}"${ask.sourceRef ? ` (${ask.sourceRef})` : ''}: ${hints.join('; ')}`);
  }
  // Only the keys the caller actually sent. `undefined` means "not mentioned",
  // and an unmentioned field must survive a re-file.
  const mutable = Object.fromEntries(
    Object.entries({
      kind: ask.kind,
      title: ask.title,
      body: ask.body,
      agentSlug: ask.agentSlug,
      teamSlug: ask.teamSlug,
      risk: ask.risk,
      options: ask.options,
      objectRefs: ask.objectRefs,
      decisionCost: ask.decisionCost,
      groupKey: ask.groupKey,
      groupTitle: ask.groupTitle,
      contextUrl: ask.contextUrl,
      contextMd: ask.contextMd,
      dueAt: ask.dueAt,
      notifyAt: ask.notifyAt,
      projectId: ask.projectId,
      conversationId: ask.conversationId,
      ownerUserId: ask.ownerUserId,
      allowOther: ask.allowOther,
      multiSelect: ask.multiSelect,
      outcomes: ask.outcomes,
    }).filter(([, v]) => v !== undefined),
  ) as Partial<Pick<Ask, 'kind' | 'title' | 'body' | 'agentSlug' | 'teamSlug' | 'risk' | 'options' | 'objectRefs' | 'decisionCost' | 'groupKey' | 'groupTitle' | 'contextUrl' | 'contextMd' | 'dueAt' | 'notifyAt' | 'projectId' | 'conversationId' | 'ownerUserId' | 'allowOther' | 'multiSelect' | 'outcomes'>> & Pick<Ask, 'kind' | 'title'>;

  const sourceRef = ask.sourceRef?.trim() || null;
  if (sourceRef) {
    const [existing] = await db
      .select({ id: askSchema.id })
      .from(askSchema)
      .where(and(eq(askSchema.orgId, orgId), eq(askSchema.sourceRef, sourceRef)))
      .limit(1);
    if (existing) {
      const [row] = await db
        .update(askSchema)
        .set({ ...mutable, updatedAt: new Date() })
        .where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, existing.id)))
        .returning();
      return { ask: row!, created: false };
    }
  }

  // ONE QUESTION, ONE ROW (review sweep, 2026-09-26: 89 open asks, most of
  // them the same question filed again — "Approve build: Send e2e runner" four
  // times, "CRITICAL (check 10)" escalations of an unanswered one). An open ask
  // of the same kind and title in this workspace IS this ask: it is refreshed, not
  // doubled, and the person answers it once.
  const [same] = await db
    .select({ id: askSchema.id })
    .from(askSchema)
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.status, 'open'), eq(askSchema.kind, ask.kind), sql`lower(trim(${askSchema.title})) = lower(trim(${ask.title}))`))
    .limit(1);
  if (same) {
    const [row] = await db
      .update(askSchema)
      .set({ ...mutable, updatedAt: new Date() })
      .where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, same.id)))
      .returning();
    return { ask: row!, created: false };
  }

  const [row] = await db
    .insert(askSchema)
    .values({ ...mutable, orgId, sourceRef, createdBy: opts.createdBy ?? null })
    .returning();
  return { ask: row!, created: true };
}

/**
 * One ask, or `null` when this org does not own it. Scoping by org is what
 * makes a wrong id a 404 rather than another tenant's row.
 * @param orgId
 * @param id
 */
export async function getAsk(orgId: string, id: number): Promise<Ask | null> {
  const [row] = await db.select().from(askSchema).where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, id))).limit(1);
  return row ?? null;
}

/**
 * The ask already filed under a sourceRef, whatever its status. A caller that
 * dedupes on a sourceRef — an escalation is the one that must — reads this
 * FIRST and only lets `upsertAsk` merge into what comes back when it is
 * `open`; a decided, superseded or otherwise closed row is history, not a
 * slot the next filing may silently rewrite (prod, 2026-09-29: ask #220).
 * @param orgId
 * @param sourceRef
 */
export async function getAskBySourceRef(orgId: string, sourceRef: string): Promise<Ask | null> {
  const [row] = await db.select().from(askSchema).where(and(eq(askSchema.orgId, orgId), eq(askSchema.sourceRef, sourceRef))).limit(1);
  return row ?? null;
}

/**
 * Put two asks in the same decision sheet after the fact — used when a new
 * ask is filed as the follow-up to one already decided, so a person opening
 * either one sees the other. A no-op past `groupKey` already set is never
 * overwritten, so an ask a person grouped on purpose keeps its group.
 * @param orgId
 * @param id
 * @param groupKey
 */
export async function linkAskGroup(orgId: string, id: number, groupKey: string): Promise<void> {
  await db.update(askSchema)
    .set({ groupKey, updatedAt: new Date() })
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, id), isNull(askSchema.groupKey)));
}

/**
 * Every ask in one decision sheet, oldest first — open and decided alike, so
 * the sheet can show its receipt. Empty when the org has no such group.
 * @param orgId
 * @param groupKey
 */
export async function listAskGroup(orgId: string, groupKey: string): Promise<Ask[]> {
  return db.select().from(askSchema).where(and(eq(askSchema.orgId, orgId), eq(askSchema.groupKey, groupKey))).orderBy(asc(askSchema.id));
}

/**
 * How many asks are still open in each of several groups — the open-items
 * count a board shows per room, in one query. Groups with nothing open are
 * absent from the map.
 * @param orgId
 * @param groupKeys
 */
export async function countOpenAsksByGroup(orgId: string, groupKeys: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (groupKeys.length === 0) {
    return out;
  }
  const rows = await db
    .select({ groupKey: askSchema.groupKey, n: sql<number>`count(*)::int` })
    .from(askSchema)
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.status, 'open'), inArray(askSchema.groupKey, groupKeys)))
    .groupBy(askSchema.groupKey);
  for (const r of rows) {
    if (r.groupKey) {
      out.set(r.groupKey, Number(r.n));
    }
  }
  return out;
}

/**
 * `open` | `decided` | `all`, or one exact status.
 * `decided` is every status a person has already answered with.
 */
export type AskStatusFilter = 'open' | 'decided' | 'all' | AskStatus;

export function isAskStatusFilter(value: unknown): value is AskStatusFilter {
  return value === 'open' || value === 'decided' || value === 'all' || isAskStatus(value);
}

export type ListAsksOptions = {
  status?: AskStatusFilter;
  /** Prefix match on `sourceRef` — `workforce:` narrows to one filer. */
  source?: string;
  agentSlug?: string;
  kind?: AskKind;
  groupKey?: string;
  limit?: number;
  offset?: number;
};

/**
 * Escape `%` and `_` so a prefix is matched literally by LIKE.
 * @param prefix
 */
function likePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
}

/**
 * A page of asks, newest first, with the total the filters matched. The
 * default is the open queue — what still needs a person.
 * @param orgId
 * @param opts
 */
export async function listAsks(orgId: string, opts: ListAsksOptions = {}): Promise<{ items: Ask[]; total: number; limit: number; offset: number }> {
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;
  const status = opts.status ?? 'open';
  const filters = [eq(askSchema.orgId, orgId)];
  if (status === 'open') {
    filters.push(eq(askSchema.status, 'open'));
  } else if (status === 'decided') {
    filters.push(inArray(askSchema.status, [...DECIDED_STATUSES]));
  } else if (status !== 'all') {
    filters.push(eq(askSchema.status, status));
  }
  if (opts.source) {
    filters.push(like(askSchema.sourceRef, likePrefix(opts.source)));
  }
  if (opts.agentSlug) {
    filters.push(eq(askSchema.agentSlug, opts.agentSlug));
  }
  if (opts.kind) {
    filters.push(eq(askSchema.kind, opts.kind));
  }
  if (opts.groupKey) {
    filters.push(eq(askSchema.groupKey, opts.groupKey));
  }
  const where = and(...filters);

  const [items, [counted]] = await Promise.all([
    db.select().from(askSchema).where(where).orderBy(desc(askSchema.id)).limit(limit).offset(offset),
    db.select({ total: sql<number>`count(*)::int` }).from(askSchema).where(where),
  ]);
  return { items, total: counted?.total ?? 0, limit, offset };
}

/**
 * How many asks are open for this org — the number the sidebar shows.
 * @param orgId
 */
export async function countOpenAsks(orgId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(askSchema)
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.status, 'open')));
  return row?.total ?? 0;
}

/** What one decision resolves to. */
type Resolved = { status: Exclude<DecidedStatus, 'skipped' | 'superseded'>; followUp: boolean };

/**
 * Resolve a decision against the ask. `approve` / `reject` / `done` / `other`
 * are always accepted; anything else must be one of the ask's option ids. An
 * option chosen, or `other`, is recorded as `done` with the decision naming
 * it. `other` needs a note — the note IS the answer — and on a ruling,
 * approval or recommendation flags `followUp`, because the asker has to read
 * it and may need to ask again.
 * @param ask
 * @param decision
 * @param note
 */
function resolveDecision(ask: Ask, decision: string, note: string | null): Resolved {
  switch (decision) {
    case 'approve':
      return { status: 'approved', followUp: false };
    case 'reject':
      return { status: 'rejected', followUp: false };
    case 'done':
      return { status: 'done', followUp: false };
    case 'other':
      if (!note) {
        throw new AskError('VALIDATION_FAILED', 'an "other" answer needs a note — the note is the answer', 400);
      }
      return { status: 'done', followUp: FOLLOW_UP_KINDS.includes(ask.kind as AskKind) };
    default:
      if (!ask.options.some(o => o.id === decision)) {
        const ids = ask.options.map(o => o.id);
        throw new AskError(
          'VALIDATION_FAILED',
          ids.length > 0
            ? `decision must be approve, reject, done, other, or one of: ${ids.join(', ')}`
            : 'decision must be approve, reject, done, or other',
          400,
        );
      }
      return { status: 'done', followUp: false };
  }
}

/**
 * Record a person's answer. Only an `open` ask can be decided — a second
 * decision is a 409, never a silent overwrite, because the first answer may
 * already have been acted on by whoever filed the ask.
 * @param opts
 * @param opts.orgId
 * @param opts.id
 * @param opts.decision - `approve` | `reject` | `done` | `other` | an option id.
 * @param opts.note - Required with `other`; optional otherwise.
 * @param opts.decidedBy - The actor id from the API caller.
 * @param opts.via - Where it was answered (`card`, `composer`, `needs_you` …), when the caller knows.
 * @param opts.chosenOptionIds - Every option chosen, on a Decision that takes several; the first must be `decision`.
 */
export async function decideAsk(opts: { orgId: string; id: number; decision: string; note?: string | null; decidedBy: string; via?: string | null; chosenOptionIds?: string[] }): Promise<Ask> {
  const { READ_ONLY_RECEIPT, noteWrite, settleTurn, writesRefused } = await import('@/services/agents/turnScope');
  await settleTurn();
  if (writesRefused()) {
    throw new AskError('CONFLICT', READ_ONLY_RECEIPT, 409);
  }
  noteWrite();
  const ask = await getAsk(opts.orgId, opts.id);
  if (!ask) {
    throw new AskError('NOT_FOUND', `No ask ${opts.id}`, 404);
  }
  if (ask.status !== 'open') {
    throw new AskError('CONFLICT', `Ask ${opts.id} was already decided (${ask.status})`, 409);
  }
  const decision = opts.decision.trim();
  const note = opts.note?.trim() || null;
  const { status, followUp } = resolveDecision(ask, decision, note);
  const chosenOptionIds = chosenOf(ask, decision, opts.chosenOptionIds);
  const now = new Date();
  const [row] = await db
    .update(askSchema)
    .set({ status, decision, decisionNote: note, followUp, decidedBy: opts.decidedBy, decidedAt: now, updatedAt: now, chosenOptionIds, decidedVia: opts.via ?? null })
    .where(and(eq(askSchema.orgId, opts.orgId), eq(askSchema.id, opts.id), eq(askSchema.status, 'open')))
    .returning();
  if (!row) {
    // Lost the race to another decider between the read and the write.
    throw new AskError('CONFLICT', `Ask ${opts.id} was already decided`, 409);
  }
  await Promise.all([
    // The kind, the asker and the records it was about ride the event, so a
    // subscriber can act on "this agent's recommendations about that request"
    // without reading the row back.
    track(
      { orgId: opts.orgId, userId: opts.decidedBy },
      'ask.decided',
      { agentSlug: ask.agentSlug, resource: ['ask', ask.id], meta: { kind: ask.kind as AskKind, status, objectRefs: ask.objectRefs ?? [] } },
    ),
    // A correction with a reason is a rule waiting to be written — and every
    // answer is alignment evidence: did the person choose the option the team
    // recommended? Read back on the sheet and by the ladder. Neither when the
    // trust bar chose: the recommendation agreeing with itself is no evidence.
    ...(SYSTEM_DECIDERS.has(opts.decidedBy)
      ? []
      : [
          // An SEO sign-off's note is routed by the SEO app itself — to the
          // client's project or, as a candidate tagged with the project, to
          // its learning step (`seo_record_feedback`) — so the generic path
          // would ask twice and file a client's note for every client.
          ...(isSeoSignoffSource(ask.sourceRef) ? [] : [proposeLearningFromDecision({ ask, decision, note, decidedBy: opts.decidedBy })]),
          recordAskAlignment({ ask, decision, note, decidedBy: opts.decidedBy }),
        ]),
  ]);
  announceDecided(row);
  const effect = await carryOutChosenOption(row, opts.decidedBy);
  await settleWaitersOn(row);
  return effect ? (await getAsk(opts.orgId, opts.id)) ?? row : row;
}

/**
 * Every option chosen, in order, or null when the answer named no option.
 * Several only where the ask takes several; the first is always `decision`.
 * @param ask - The ask.
 * @param decision - The resolved decision.
 * @param chosen - What the caller said was chosen.
 */
function chosenOf(ask: Ask, decision: string, chosen: string[] | undefined): string[] | null {
  const isOption = ask.options.some(o => o.id === decision);
  if (!chosen || chosen.length <= 1) {
    return isOption ? [decision] : null;
  }
  if (!ask.multiSelect) {
    throw new AskError('VALIDATION_FAILED', 'this decision takes one option', 400);
  }
  if (chosen[0] !== decision || chosen.some(id => !ask.options.some(o => o.id === id)) || new Set(chosen).size !== chosen.length) {
    throw new AskError('VALIDATION_FAILED', `every chosen option must be one of: ${ask.options.map(o => o.id).join(', ')}`, 400);
  }
  return chosen;
}

/**
 * The person chose not to answer: the Decision closes as `skipped`, with no
 * answer, and whoever asked carries on without one. Only an `open` ask can be
 * skipped — the same 409 a second answer gets.
 * @param opts - The skip.
 * @param opts.orgId - The workspace.
 * @param opts.id - The ask.
 * @param opts.by - Who skipped it.
 * @param opts.via - Where.
 */
export async function skipAsk(opts: { orgId: string; id: number; by: string; via?: string | null }): Promise<Ask> {
  const now = new Date();
  const [row] = await db
    .update(askSchema)
    .set({ status: 'skipped', decision: null, decidedBy: opts.by, decidedAt: now, decidedVia: opts.via ?? null, updatedAt: now })
    .where(and(eq(askSchema.orgId, opts.orgId), eq(askSchema.id, opts.id), eq(askSchema.status, 'open')))
    .returning();
  if (!row) {
    const ask = await getAsk(opts.orgId, opts.id);
    throw ask
      ? new AskError('CONFLICT', `Ask ${opts.id} was already decided (${ask.status})`, 409)
      : new AskError('NOT_FOUND', `No ask ${opts.id}`, 404);
  }
  await settleWaitersOn(row);
  return row;
}

/**
 * Whether an ask is one of the SEO app's sign-offs (`seo-page:` or `seo-plan:`).
 * @param ref - `ask.source_ref`.
 */
function isSeoSignoffSource(ref: string | null | undefined): boolean {
  return Boolean(ref && (ref.startsWith('seo-page:') || ref.startsWith('seo-plan:')));
}

/**
 * A decided or withdrawn ask may be what a parked run was waiting for: tell
 * the resume gates (`services/needsYou/ResumeGateService.ts`), which resume
 * the run once nothing it waits on is open. Never throws — the answer is
 * already written; a gate that could not move says why on its own row and is
 * retried by the needs-you sweep.
 * @param row - The ask as written.
 */
async function settleWaitersOn(row: Ask): Promise<void> {
  if (row.sourceRef?.startsWith('routine-')) {
    // An automation's run, check or finding waits on this answer (`services/routines/RoutineService.ts`).
    void import('@/services/routines/RoutineService').then(m => m.onRoutineAskSettled(row)).catch(async (err) => {
      const { logger } = await import('@/libs/Logger');
      logger.warn('an automation could not hear an answered ask', { askId: row.id, error: err instanceof Error ? err.message : String(err) });
    });
  }
  if (row.sourceRef?.startsWith('workflow-run:')) {
    // A workflow run waits at an approve step on this answer: approving
    // resumes it, rejecting stops it (`services/workflows/approvals.ts`).
    void import('@/services/workflows/approvals').then(m => m.onWorkflowAskSettled(row)).catch(async (err) => {
      const { logger } = await import('@/libs/Logger');
      logger.warn('a workflow run could not hear an answered ask', { askId: row.id, error: err instanceof Error ? err.message : String(err) });
    });
  }
  if (row.sourceRef?.startsWith('workflow-run:') && row.sourceRef.endsWith(':signoff')) {
    // An SEO page's sign-off on its workflow run: sent back, it is redrafted
    // from the person's note (`services/seo/signoff.ts`).
    await import('@/services/seo/signoff').then(m => m.onSeoWorkflowAskSettled(row)).catch(() => undefined);
  }
  if (isSeoSignoffSource(row.sourceRef)) {
    // An SEO sign-off — a drafted page or a batch's keyword plan: the page or
    // batch moves, its project's gate is read again, and the strategist is
    // queued to continue (`services/seo/signoff.ts`).
    await import('@/services/seo/signoff').then(m => m.onSeoAskSettled(row)).catch(() => undefined);
  }
  // An agent's question answered anywhere but its own conversation's turn:
  // the answer goes back to it as a follow-up turn (`services/inbox/handBack.ts`).
  void import('@/services/inbox/handBack').then(m => m.handBackAnswer(row)).catch(() => undefined);
  try {
    const { onAskSettled } = await import('@/services/needsYou/ResumeGateService');
    await onAskSettled(row);
  } catch (err) {
    const { logger } = await import('@/libs/Logger');
    logger.warn('a resume gate could not hear an answered ask; the sweep retries it', { askId: row.id, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * THE CHOSEN OPTION'S ACTION RUNS, AS THE PERSON WHO CHOSE IT. Proposed under
 * their name and executed with them as reviewer — exactly what pressing
 * Approve on that action's card does — so the trust ladder, the action's own
 * precheck and its Undo all apply. A failure is written on the ask's
 * decision note, where the person reads it, and never unwinds the answer.
 * @param row - The decided ask.
 * @param decidedBy - The person.
 */
export async function carryOutChosenOption(row: Ask, decidedBy: string): Promise<{ runId: number; status: string } | null> {
  // Every option chosen runs its own effect, in the order chosen; the first
  // run that started is the one Undo names on the row (`effect_run_id`).
  const ids = row.chosenOptionIds && row.chosenOptionIds.length > 0 ? row.chosenOptionIds : row.decision ? [row.decision] : [];
  let first: { runId: number; status: string } | null = null;
  for (const id of ids) {
    const started = await carryOutOne(row, id, decidedBy);
    first ??= started;
  }
  if (first) {
    await db.update(askSchema).set({ effectRunId: first.runId }).where(and(eq(askSchema.orgId, row.orgId), eq(askSchema.id, row.id)));
  }
  return first;
}

/**
 * One chosen option's action, run as the person.
 * @param row - The decided ask.
 * @param optionId - The option.
 * @param decidedBy - The person.
 */
async function carryOutOne(row: Ask, optionId: string, decidedBy: string): Promise<{ runId: number; status: string } | null> {
  const chosen = (row.options ?? []).find(o => o.id === optionId);
  if (!chosen?.action || !decidedBy.startsWith('usr-')) {
    return null;
  }
  try {
    const { executeAction, proposeAction } = await import('@/services/ActionService');
    const res = await proposeAction({
      orgId: row.orgId,
      actionId: chosen.action.id,
      input: chosen.action.input,
      principal: { kind: 'user', id: decidedBy, role: 'member', scope: { orgId: row.orgId } },
      invokedBy: decidedBy,
      proposal: { rationale: `Chosen on ask #${row.id}: ${chosen.label}`, suggestedDecision: 'approve' },
      // The thread the card sat in and the person who pressed it, so an action
      // that works for a person (a hand-off ticket is filed for whoever asked)
      // knows who that is. Without it a press in chat reached the action with
      // nobody behind it (1 Dec 2026: every "Allow once" on a ticket failed).
      origin: { conversationId: row.conversationId ?? null, userId: decidedBy, byPerson: true },
    } as never) as { runId: number; status: string };
    const done = res.status === 'pending' ? await executeAction(res.runId, row.orgId, { reviewedBy: decidedBy }) as { runId?: number; status: string } : res;
    await db.update(askSchema).set({ decisionNote: [row.decisionNote, `${chosen.label}: started (run #${res.runId}).`].filter(Boolean).join('\n'), updatedAt: new Date() }).where(and(eq(askSchema.orgId, row.orgId), eq(askSchema.id, row.id)));
    return { runId: res.runId, status: done.status };
  } catch (err) {
    await db.update(askSchema).set({ decisionNote: [row.decisionNote, `${chosen.label}: could not start — ${(err as Error).message}`].filter(Boolean).join('\n'), updatedAt: new Date() }).where(and(eq(askSchema.orgId, row.orgId), eq(askSchema.id, row.id)));
    return null;
  }
}

/**
 * Tell the rest of the system an ask was decided — the `ask.decided` event an
 * automation can subscribe to (`when.event`, docs/entities/automation.md).
 * Fire-and-forget, the way `ArtifactService` announces a save: the person's
 * decision is already written and returned, a subscriber that fails is logged
 * and never surfaces to the decider, and the dynamic import keeps this module
 * out of the event bus's dependency graph.
 * @param row - The decided ask, as written.
 */
function announceDecided(row: Ask): void {
  void (async () => {
    try {
      const { ASK_DECIDED, emitEvent } = await import('@/services/EventService');
      await emitEvent({
        orgId: row.orgId,
        type: ASK_DECIDED,
        // The same payload the decision page previews its answers against.
        payload: askDecidedPayload(row),
        dedupeKey: `ask.decided:${row.id}`,
        invokedBy: row.decidedBy ?? `ask:${row.id}`,
      });
    } catch (err) {
      const { logger } = await import('@/libs/Logger');
      logger.warn('ask.decided announcement failed', { askId: row.id, error: err instanceof Error ? err.message : String(err) });
    }
  })();
}

/**
 * Close an open ask without a human answer — the thing it asked about went
 * away (the PR merged on its own, the file was withdrawn). Idempotent on an
 * already-decided row: it is left as it is and returned.
 * @param orgId
 * @param id
 * @param note
 */
export async function supersedeAsk(orgId: string, id: number, note?: string | null): Promise<Ask> {
  const ask = await getAsk(orgId, id);
  if (!ask) {
    throw new AskError('NOT_FOUND', `No ask ${id}`, 404);
  }
  if (ask.status !== 'open') {
    return ask;
  }
  const now = new Date();
  const [row] = await db
    .update(askSchema)
    .set({ status: 'superseded', decisionNote: note?.trim() || null, decidedAt: now, updatedAt: now })
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, id)))
    .returning();
  await settleWaitersOn(row!);
  return row!;
}

/**
 * Take back an answer the trust bar gave (`ask.file` done for you, undone):
 * the ask is open again, undecided, in front of people. Only an ask the trust
 * bar decided — a person's answer is never unwritten here — and idempotent on
 * one already open.
 * @param orgId - The workspace.
 * @param id - The ask.
 */
export async function reopenLadderDecision(orgId: string, id: number): Promise<Ask> {
  const ask = await getAsk(orgId, id);
  if (!ask) {
    throw new AskError('NOT_FOUND', `No ask ${id}`, 404);
  }
  if (ask.status === 'open' || ask.decidedBy !== 'trust-ladder') {
    return ask;
  }
  const [row] = await db
    .update(askSchema)
    .set({ status: 'open', decision: null, decisionNote: null, followUp: false, decidedBy: null, decidedAt: null, updatedAt: new Date() })
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, id), eq(askSchema.decidedBy, 'trust-ladder')))
    .returning();
  return row ?? ask;
}

/**
 * Put a superseded ask back in front of people — the undo of a withdrawal
 * (`ask.withdraw`). Only a `superseded` row reopens: a person's own answer is
 * never unwritten by this, so an ask someone approved or rejected is left as
 * it is and returned. Idempotent on an already-open row.
 * @param orgId
 * @param id
 */
export async function reopenAsk(orgId: string, id: number): Promise<Ask> {
  const ask = await getAsk(orgId, id);
  if (!ask) {
    throw new AskError('NOT_FOUND', `No ask ${id}`, 404);
  }
  if (ask.status !== 'superseded') {
    return ask;
  }
  const [row] = await db
    .update(askSchema)
    .set({ status: 'open', decisionNote: null, decidedAt: null, updatedAt: new Date() })
    .where(and(eq(askSchema.orgId, orgId), eq(askSchema.id, id), eq(askSchema.status, 'superseded')))
    .returning();
  return row ?? ask;
}

/**
 * Open asks nobody has been told about yet, whose `notifyAt` (if any) has
 * passed — what a mailer or chat hook should ping about. Oldest first. Pass
 * `orgId` for one tenant, or omit it for a deployment-wide sweep. The caller
 * marks them with `markNotified` once the ping is out; nothing here sends.
 * @param opts
 * @param opts.orgId
 * @param opts.now
 * @param opts.limit
 */
export async function pendingNotifications(opts: { orgId?: string; now?: Date; limit?: number } = {}): Promise<Ask[]> {
  const now = opts.now ?? new Date();
  return db
    .select()
    .from(askSchema)
    .where(and(
      opts.orgId ? eq(askSchema.orgId, opts.orgId) : undefined,
      eq(askSchema.status, 'open'),
      eq(askSchema.notified, false),
      or(isNull(askSchema.notifyAt), lte(askSchema.notifyAt, now)),
    ))
    .orderBy(asc(askSchema.id))
    .limit(opts.limit ?? 100);
}

/**
 * Record that a notification went out for these asks.
 * @param orgId
 * @param ids
 */
export async function markNotified(orgId: string, ids: number[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await db
    .update(askSchema)
    .set({ notified: true, updatedAt: new Date() })
    .where(and(eq(askSchema.orgId, orgId), inArray(askSchema.id, ids)));
}
