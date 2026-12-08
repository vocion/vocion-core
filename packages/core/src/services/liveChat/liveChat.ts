/**
 * LIVE CHAT WITH A HUMAN REP, THROUGH ZENDESK (AG-3688).
 *
 * An app's end user asks for a person; a rep answers from Zendesk Agent
 * Workspace; the end user never sees Zendesk and the rep never logs into
 * Vocion. The design and the decisions behind it are in
 * `docs/design/zendesk-live-chat.md`. The rules this file keeps:
 *
 * - OUR OWN ID. A chat is a `live_chat` row, read by its serial id and always
 *   scoped by `(org_id, caller_id)`, so holding another person's id reads
 *   nothing. Zendesk never sees the id except as conversation metadata.
 *
 * - ONE OPEN CHAT PER PERSON. A start while the caller has a chat waiting or
 *   connected returns that chat, and a start repeated with the same
 *   idempotency key returns the chat that key made, whatever its state. The
 *   partial unique index decides a race, not a read in the app.
 *
 * - THE ORDER ON ZENDESK. Find or make the Conversations API user, open a
 *   personal conversation, pass control to Agent Workspace, and only then post
 *   the first message, so Zendesk's default responder never answers it.
 *
 * - STATES. `waiting` until the first rep reply, then `connected`; `ended` by
 *   the user, by the idle sweep, or by the rep's side letting go; `failed` when
 *   it could not be opened. Ending lets the Zendesk side go (`releaseControl`);
 *   when that call fails the chat still ends here and the sweep retries the
 *   release (`zendesk_released_at`), so a rep is not left answering a chat
 *   nobody is reading.
 *
 * - REP REPLIES ARRIVE BY WEBHOOK, and the sweep reconciles any the webhook
 *   lost. Both write through `recordRepReply`, and the unique key on
 *   `(chat_id, zendesk_message_id)` makes a reply delivered twice one row.
 *
 * - THE POLL CURSOR NEVER SKIPS A MESSAGE. Every message insert first locks its
 *   chat's row, so one chat's messages commit in id order, and the cursor a read
 *   hands back never moves past a message still `pending`, so its final status
 *   reaches the next read. A read can therefore repeat a message already seen;
 *   callers replace it by id.
 *
 * - CALLERS SEE FIXED SENTENCES. Zendesk's own words (which name the account
 *   and the calls made) go to the server log, never into a stored error or an
 *   API answer.
 *
 * - A MESSAGE IS NEVER SENT TWICE. The Conversations API has no idempotency key
 *   for a message, so a send that may have left is not retried
 *   (`libs/zendesk/conversations.ts`); its row is marked failed with a reason
 *   that says it may still have arrived.
 */
import type { ActionCaller } from '@/libs/actions/types';
import type { DbTransaction } from '@/libs/DbTransaction';
import type { ConversationsCredentials, ConversationsDeps, ConversationsMessage, ConversationsRetryPolicy } from '@/libs/zendesk/conversations';
import type { ResolvedLiveChatSettings } from '@/libs/zendesk/liveChatSettings';
import { createHash, timingSafeEqual } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { withAdvisoryLock } from '@/libs/advisoryLock';
import { connectorKindOf } from '@/libs/connectors/families';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import {
  AGENT_WORKSPACE_SWITCHBOARD,
  conversationsCredentialsFrom,
  ConversationsError,
  createConversation,
  findOrCreateUser,
  isRepReply,
  listRecentMessages,
  messageFrom,
  passControl,
  postUserMessage,
  releaseControl,
  switchboardHolderOf,
  worstCaseCallMs,
} from '@/libs/zendesk/conversations';
import { liveChatSettingsFrom } from '@/libs/zendesk/liveChatSettings';
import { knowledgeSourceSchema, liveChatMessageSchema, liveChatSchema } from '@/models/Schema';
import { ConnectorCredentialError, getCredentialsForSource } from '@/services/SourceCredentialService';

/** The longest message a user may send. Generous for chat, small enough that a paste of a whole document is refused at the door. */
export const MAX_LIVE_CHAT_MESSAGE_CHARS = 4000;
/** The most messages one read returns. */
export const MAX_LIVE_CHAT_PAGE = 200;
/** A read with no limit returns this many. */
const DEFAULT_LIVE_CHAT_PAGE = 100;

/** The states a chat is still open in. */
const OPEN_STATES = ['waiting', 'connected'] as const;
/** The connector kind live chat runs on. */
const ZENDESK_KIND = 'zendesk';

/** How long after control reached Agent Workspace a chat is left alone by the reconcile. */
const RECONCILE_GRACE_MS = 60_000;
/**
 * How often a failing release is tried again. Each failure is logged, and a key
 * that is wrong or a source that is gone will not fix itself between two runs.
 */
const RELEASE_RETRY_MS = 10 * 60_000;
/** A chat still with no Zendesk conversation this long after it was made was abandoned mid-start (a crash, a deploy), at the least. */
const ABANDONED_START_MS = 5 * 60_000;
/** The most Zendesk calls a start makes: create the user (and read it back on a 409), the conversation, then pass control. */
const START_CALLS = 4;
/**
 * A release still failing this long after the chat ended is given up: the
 * source or its key is gone, or Zendesk keeps refusing. The chat is stamped
 * released so the sweep stops picking it, and the give-up is logged.
 */
const RELEASE_GIVE_UP_MS = 7 * 24 * 60 * 60_000;
/** The most chats one sweep looks at, open and unreleased each. The rest wait for the next run, oldest-visited first. */
const SWEEP_BATCH = 200;
/**
 * How long one sweep may keep starting Zendesk work. The schedule runs every two
 * minutes; stopping at 90 seconds keeps runs from piling up when Zendesk is slow,
 * and the chats not reached go first next time (they are ordered by `updated_at`).
 */
const SWEEP_BUDGET_MS = 90_000;
/** Held while a sweep runs, so two never run at once (`libs/advisoryLock.ts`). */
const SWEEP_LOCK = 'live-chat-sweep';
/**
 * A rep reply that arrives this soon after Zendesk's side ended the chat is still
 * stored: Zendesk does not promise to deliver a closing reply before the release
 * that follows it.
 */
const LATE_REPLY_WINDOW_MS = 10 * 60_000;
/**
 * The largest id a chat or a message can have: both are 32-bit serials. A
 * larger chat id or cursor names nothing, and Postgres refuses it as out of
 * range, so it is answered before it reaches a query.
 */
export const MAX_LIVE_CHAT_ID = 2_147_483_647;
/** What a user message failure says when Zendesk may have taken it. */
const MAY_HAVE_SENT_SENTENCE = 'Zendesk did not confirm this message, so it may or may not have reached the rep.';
/** What a user message failure says when Zendesk did not take it. */
const NOT_SENT_SENTENCE = 'Zendesk did not take this message.';
/**
 * A user message still `pending` this long after it was stored was cut off mid-send
 * (a crash, a deploy): the sweep marks it failed, so the poll cursor, which waits on
 * pending messages, moves on. A live send gives up long before this (three attempts
 * of at most 15 seconds each, `libs/zendesk/conversations.ts`).
 */
const STUCK_PENDING_MS = 5 * 60_000;
/** What a start failure stores and answers when Zendesk refused a call. */
const START_REFUSED_SENTENCE = 'Zendesk refused to open the chat. A workspace admin can see why in the server log.';
/** What a start failure stores and answers when Zendesk did not answer. */
const START_UNAVAILABLE_SENTENCE = 'Zendesk could not be reached, so the chat was not opened. Try again.';
/** The most webhook events one delivery may carry before the rest are ignored. */
const MAX_WEBHOOK_EVENTS = 100;

export type LiveChatState = 'waiting' | 'connected' | 'ended' | 'failed';
export type LiveChatEndedReason = 'user' | 'idle' | 'rep';

export type LiveChatErrorCode
  /** The workspace has no zendesk source with `liveChat.enabled`. */
  = | 'LIVE_CHAT_OFF'
  /** Live chat is on but the Zendesk credential lacks the Conversations API key. */
    | 'LIVE_CHAT_NOT_CONFIGURED'
  /** No chat with this id for this caller in this workspace. */
    | 'CHAT_NOT_FOUND'
  /** The chat has ended or failed. */
    | 'CHAT_CLOSED'
  /** The chat is still being opened on Zendesk. */
    | 'CHAT_NOT_READY'
  /** Zendesk could not be reached, timed out, failed or rate limited. */
    | 'ZENDESK_UNAVAILABLE'
  /** Zendesk refused the call. */
    | 'ZENDESK_REFUSED';

/** A live chat failure, with a sentence a person can read and the chat it concerns, when there is one. */
export class LiveChatError extends Error {
  readonly code: LiveChatErrorCode;
  readonly chatId: number | null;
  constructor(code: LiveChatErrorCode, message: string, chatId: number | null = null) {
    super(message);
    this.name = 'LiveChatError';
    this.code = code;
    this.chatId = chatId;
  }
}

export type LiveChatMessageView = {
  id: number;
  /** `user` (the end user) or `rep`. */
  direction: string;
  body: string;
  /** `pending`, `sent` or `failed` for a user message; `received` for a rep's. */
  status: string;
  error: string | null;
  createdAt: string;
};

export type LiveChatView = {
  chatId: number;
  state: LiveChatState;
  endedReason: LiveChatEndedReason | null;
  error: string | null;
  createdAt: string;
  endedAt: string | null;
  messages: LiveChatMessageView[];
  /** Pass as `after` on the next read to get only newer messages. Null when the chat has none yet. */
  cursor: number | null;
};

/** The network and clocks, injected in tests. */
export type LiveChatDeps = {
  conversations?: ConversationsDeps;
  /** The time stamped on rows and measured against windows. */
  now?: () => Date;
  /** Milliseconds for the sweep's time budget ({@link SWEEP_BUDGET_MS}); `Date.now` by default. */
  wallClock?: () => number;
};

type ChatRow = typeof liveChatSchema.$inferSelect;

/** What a chat needs from its source to talk to Zendesk. */
type ChatTarget = {
  settings: ResolvedLiveChatSettings;
  credentials: ConversationsCredentials | null;
  /** Why `credentials` is null. */
  problem: string | null;
};

/**
 * Open a chat for this end user, or hand back the one they already have.
 * @param input - Who, under which key, and an optional first message.
 * @param input.orgId - The workspace.
 * @param input.caller - The end user, as the calling app knows them.
 * @param input.idempotencyKey - The caller's key for this start; a repeat returns the same chat.
 * @param input.message - Posted once the chat is with Agent Workspace.
 * @param deps - Injected for tests.
 */
export async function startLiveChat(
  input: { orgId: string; caller: ActionCaller; idempotencyKey: string; message?: string },
  deps: LiveChatDeps = {},
): Promise<{ created: boolean; chat: LiveChatView }> {
  const { orgId, caller, idempotencyKey } = input;
  const earlier = await existingChatFor(orgId, caller.id, idempotencyKey);
  if (earlier) {
    return { created: false, chat: await viewOf(earlier) };
  }
  const source = await enabledLiveChatSource(orgId);
  if (!source) {
    throw new LiveChatError('LIVE_CHAT_OFF', 'Live chat is not turned on for this workspace.');
  }
  const target = await targetFor(orgId, source.slug, source.config);
  if (!target.credentials) {
    throw new LiveChatError('LIVE_CHAT_NOT_CONFIGURED', target.problem ?? 'Live chat has no Zendesk Conversations API key.');
  }

  const [inserted] = await db.insert(liveChatSchema).values({
    orgId,
    callerId: caller.id,
    idempotencyKey,
    sourceSlug: source.slug,
    state: 'waiting',
    createdAt: nowOf(deps),
    updatedAt: nowOf(deps),
    lastActivityAt: nowOf(deps),
  }).onConflictDoNothing().returning();
  if (!inserted) {
    // A second start won the race (same key, or another open chat for this caller).
    const winner = await existingChatFor(orgId, caller.id, idempotencyKey);
    if (!winner) {
      throw new LiveChatError('ZENDESK_UNAVAILABLE', 'Another start for this person was underway. Try again.');
    }
    return { created: false, chat: await viewOf(winner) };
  }

  try {
    await openOnZendesk(inserted, caller, target.credentials, target.settings.retry, deps);
  } catch (err) {
    const code = codeOf(err);
    const sentence = code === 'ZENDESK_REFUSED' ? START_REFUSED_SENTENCE : START_UNAVAILABLE_SENTENCE;
    logger.warn('live chat start failed', { orgId, chatId: inserted.id, error: liveChatLogDetail(err) });
    const [failed] = await db.update(liveChatSchema)
      .set({ state: 'failed', lastError: sentence, endedAt: nowOf(deps), updatedAt: nowOf(deps) })
      .where(and(eq(liveChatSchema.id, inserted.id), inArray(liveChatSchema.state, [...OPEN_STATES])))
      .returning();
    if (failed) {
      // A conversation made before the failure may already sit with Agent Workspace.
      await releaseOnZendesk(failed, deps);
    }
    throw new LiveChatError(code, sentence, inserted.id);
  }

  if (input.message) {
    const opened = await chatById(inserted.id);
    if (opened && isOpen(opened.state)) {
      await postOnChat(opened, target.credentials, target.settings.retry, input.message, deps);
    }
  }
  const fresh = await chatById(inserted.id);
  return { created: true, chat: await viewOf(fresh ?? inserted) };
}

/**
 * Send the end user's message to the rep. The message is stored first, so the
 * person sees it at once and a failure is kept with its reason.
 * @param input - The chat and the text.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.chatId - Our chat id.
 * @param input.text - The message, already checked for length.
 * @param deps - Injected for tests.
 */
export async function sendLiveChatMessage(
  input: { orgId: string; callerId: string; chatId: number; text: string },
  deps: LiveChatDeps = {},
): Promise<LiveChatMessageView> {
  const chat = await callerChat(input.orgId, input.callerId, input.chatId);
  if (!isOpen(chat.state)) {
    throw new LiveChatError('CHAT_CLOSED', 'This chat has ended. Start a new one to talk to someone.', chat.id);
  }
  if (!chat.zendeskOpenedAt || !chat.zendeskConversationId || !chat.zendeskUserId) {
    throw new LiveChatError('CHAT_NOT_READY', 'This chat is still being opened. Try again in a moment.', chat.id);
  }
  const target = await targetFor(chat.orgId, chat.sourceSlug);
  if (!target.credentials) {
    throw new LiveChatError('LIVE_CHAT_NOT_CONFIGURED', target.problem ?? 'Live chat has no Zendesk Conversations API key.', chat.id);
  }
  return postOnChat(chat, target.credentials, target.settings.retry, input.text, deps);
}

/**
 * End the chat for the user. Ending an ended chat changes nothing and returns
 * it, so a double click is harmless.
 * @param input - The chat.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.chatId - Our chat id.
 * @param deps - Injected for tests.
 */
export async function endLiveChat(input: { orgId: string; callerId: string; chatId: number }, deps: LiveChatDeps = {}): Promise<LiveChatView> {
  const chat = await callerChat(input.orgId, input.callerId, input.chatId);
  const ended = await endChat(chat.id, 'user', nowOf(deps));
  if (ended) {
    await releaseOnZendesk(ended, deps);
  }
  return viewOf((await chatById(chat.id)) ?? chat);
}

/**
 * The chat's state and its messages newer than `after`, oldest first.
 * @param input - The chat and the page.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.chatId - Our chat id.
 * @param input.after - The cursor from the last read; omitted reads from the start.
 * @param input.limit - At most this many messages, capped at {@link MAX_LIVE_CHAT_PAGE}.
 */
export async function getLiveChat(input: { orgId: string; callerId: string; chatId: number; after?: number; limit?: number }): Promise<LiveChatView> {
  const chat = await callerChat(input.orgId, input.callerId, input.chatId);
  return viewOf(chat, input.after, input.limit);
}

/**
 * Whether a presented webhook secret matches the one stored on this source's
 * Zendesk credential, compared in constant time. A source with no stored
 * secret accepts nothing.
 * @param orgId - The workspace, from the URL.
 * @param sourceSlug - The zendesk source, from the URL.
 * @param presented - The `X-API-Key` header Zendesk sent.
 */
export async function webhookSecretMatches(orgId: string, sourceSlug: string, presented: string | null): Promise<boolean> {
  if (!presented) {
    return false;
  }
  const [source] = await db
    .select({ kind: knowledgeSourceSchema.kind, config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, sourceSlug)))
    .limit(1);
  if (!source || connectorKindOf(source.kind, source.config) !== ZENDESK_KIND) {
    return false;
  }
  const bag = await credentialBagFor(orgId, sourceSlug);
  const stored = typeof bag?.conversationsWebhookSecret === 'string' ? bag.conversationsWebhookSecret.trim() : '';
  return stored !== '' && secretsEqual(stored, presented);
}

/**
 * Apply one webhook delivery: rep replies are stored on their open chat (once,
 * however often Zendesk delivers them), and a released conversation ends its
 * chat. Everything else, including the end user's own messages echoed back, is
 * ignored. The body has been authenticated by the caller.
 * @param orgId - The workspace.
 * @param sourceSlug - The zendesk source the webhook belongs to.
 * @param body - The parsed delivery, `{ events: [...] }`.
 * @param deps - Injected for tests.
 */
export async function applyLiveChatWebhook(orgId: string, sourceSlug: string, body: unknown, deps: LiveChatDeps = {}): Promise<{ events: number; applied: number }> {
  const raw = (body as { events?: unknown } | null)?.events;
  const events = Array.isArray(raw) ? raw.slice(0, MAX_WEBHOOK_EVENTS) : [];
  let applied = 0;
  for (const event of events) {
    if (await applyWebhookEvent(orgId, sourceSlug, event, nowOf(deps))) {
      applied += 1;
    }
  }
  return { events: events.length, applied };
}

/**
 * One webhook event; true when it changed a chat.
 * @param orgId - The workspace.
 * @param sourceSlug - The zendesk source.
 * @param event - One entry of `events`.
 * @param now - The time to stamp.
 */
async function applyWebhookEvent(orgId: string, sourceSlug: string, event: unknown, now: Date): Promise<boolean> {
  const { type, payload } = (event ?? {}) as { type?: unknown; payload?: Record<string, unknown> };
  const conversationId = (payload?.conversation as { id?: unknown } | undefined)?.id;
  if (typeof conversationId !== 'string') {
    return false;
  }
  if (type === 'conversation:message') {
    const message = messageFrom(payload?.message);
    if (!message || !isRepReply(message)) {
      return false;
    }
    const chat = await latestChatForConversation(orgId, sourceSlug, conversationId);
    return chat ? recordRepReply(chat.id, message, now) : false;
  }
  if (type === 'switchboard:releaseControl') {
    const chat = await openChatForConversation(orgId, sourceSlug, conversationId);
    // Released on Zendesk's side already, so there is nothing left to let go.
    return chat ? (await endChat(chat.id, 'rep', now, { releasedAt: now })) !== null : false;
  }
  return false;
}

export type LiveChatSweepResult = {
  /** True when another sweep held the lock, so this one did nothing. */
  skipped: boolean;
  /** Open chats looked at. */
  looked: number;
  endedIdle: number;
  endedByRep: number;
  failedStarts: number;
  /** Rep replies the webhook had missed. */
  repliesRecovered: number;
  /** Chats whose Zendesk side was let go this run. */
  released: number;
  /** Chats a Zendesk call failed for; each is tried again on a later run. */
  errors: number;
  /** Chats left for the next run because this one ran out of time or their source was failing. */
  deferred: number;
  /** User messages cut off mid-send and marked failed ({@link STUCK_PENDING_MS}). */
  stuckMessagesFailed: number;
  /**
   * Releases stamped and no longer tried: still failing {@link RELEASE_GIVE_UP_MS}
   * after their chat ended, or refused by Zendesk in a way it would repeat.
   */
  releasesGivenUp: number;
};

/**
 * The durable sweep (`live-chat.sweep`): end chats idle past their source's
 * window, fail starts that never finished, reconcile open chats against
 * Zendesk (rep replies a webhook lost, a conversation Zendesk already let go),
 * retry releases that failed every {@link RELEASE_RETRY_MS}, for ended and failed
 * chats alike (giving up after {@link RELEASE_GIVE_UP_MS}), and mark failed any
 * user message a crash left `pending` ({@link STUCK_PENDING_MS}). A chat is
 * reconciled only once control reached Agent Workspace (`zendesk_opened_at`);
 * one that never got there is left to its start for as long as the start's
 * calls can take under the source's retry policy, then failed.
 *
 * Bounded three ways, because a slow Zendesk must not make runs pile up: one
 * sweep at a time (an advisory lock), at most {@link SWEEP_BUDGET_MS} of
 * starting new Zendesk work, and a source that fails to answer (no answer, a
 * 429 or a 5xx) is not called again in the same run. Chats are visited oldest
 * `updated_at` first and each visit moves its chat to the back, so a run that
 * stops early, or a chat that keeps failing, never starves the rest. Idle
 * ending needs no Zendesk call, so it happens even while Zendesk is down; the
 * release then waits for a later run. Every state change is a conditional
 * update, so a chat a webhook changes mid-sweep is never changed twice.
 * @param deps - Injected for tests.
 */
export async function runLiveChatSweep(deps: LiveChatDeps = {}): Promise<LiveChatSweepResult> {
  const locked = await withAdvisoryLock(SWEEP_LOCK, () => sweepUnderLock(deps));
  if (!locked.ran) {
    return { ...emptySweepResult(), skipped: true };
  }
  const result = locked.value;
  if (result.errors + result.releasesGivenUp > 0) {
    logger.warn('live chat sweep finished with errors', { ...result });
  } else if (result.endedIdle + result.endedByRep + result.failedStarts + result.repliesRecovered + result.released + result.stuckMessagesFailed > 0) {
    logger.info('live chat sweep', { ...result });
  }
  return result;
}

/** A sweep result with nothing counted yet. */
function emptySweepResult(): LiveChatSweepResult {
  return { skipped: false, looked: 0, endedIdle: 0, endedByRep: 0, failedStarts: 0, repliesRecovered: 0, released: 0, errors: 0, deferred: 0, stuckMessagesFailed: 0, releasesGivenUp: 0 };
}

/**
 * The sweep's work, run while it holds the lock.
 * @param deps - Injected for tests.
 */
async function sweepUnderLock(deps: LiveChatDeps): Promise<LiveChatSweepResult> {
  const now = nowOf(deps);
  const wallClock = deps.wallClock ?? Date.now;
  const deadline = wallClock() + SWEEP_BUDGET_MS;
  const result = emptySweepResult();
  const targets = new Map<string, Promise<ChatTarget>>();
  const failingSources = new Set<string>();

  const open = await db.select().from(liveChatSchema).where(inArray(liveChatSchema.state, [...OPEN_STATES])).orderBy(asc(liveChatSchema.updatedAt)).limit(SWEEP_BATCH);
  result.looked = open.length;
  for (const chat of open) {
    if (wallClock() > deadline) {
      result.deferred += 1;
      continue;
    }
    try {
      const target = await cachedTarget(targets, chat);
      // Read the clock per chat: a run can take ninety seconds, and what this
      // visit stores (a recovered reply's time, an end) should say when it happened.
      await sweepOpenChat(chat, target, nowOf(deps), result, deps, failingSources);
    } catch (err) {
      noteSweepFailure(chat, err, result, failingSources);
    }
    await moveToBackOfSweep(chat.id, now);
  }

  const givenUp = await db.update(liveChatSchema)
    .set({ zendeskReleasedAt: now, updatedAt: now })
    .where(and(
      inArray(liveChatSchema.state, ['ended', 'failed']),
      isNull(liveChatSchema.zendeskReleasedAt),
      isNotNull(liveChatSchema.zendeskConversationId),
      lt(liveChatSchema.endedAt, new Date(now.getTime() - RELEASE_GIVE_UP_MS)),
    ))
    .returning({ id: liveChatSchema.id, orgId: liveChatSchema.orgId });
  for (const chat of givenUp) {
    logger.warn('live chat release on Zendesk given up after seven days of failures', { orgId: chat.orgId, chatId: chat.id });
  }
  // Added to: a release refused outright earlier in this run counted already.
  result.releasesGivenUp += givenUp.length;

  const unreleased = await db.select().from(liveChatSchema).where(and(
    inArray(liveChatSchema.state, ['ended', 'failed']),
    isNull(liveChatSchema.zendeskReleasedAt),
    isNotNull(liveChatSchema.zendeskConversationId),
    lt(liveChatSchema.updatedAt, new Date(now.getTime() - RELEASE_RETRY_MS)),
  )).orderBy(asc(liveChatSchema.updatedAt)).limit(SWEEP_BATCH);
  for (const chat of unreleased) {
    const sourceKey = sourceKeyOf(chat);
    if (wallClock() > deadline) {
      result.deferred += 1;
      continue;
    }
    if (failingSources.has(sourceKey)) {
      // To the back, so a healthy source's chats behind these are reached next time.
      result.deferred += 1;
      await moveToBackOfSweep(chat.id, now);
      continue;
    }
    const release = await releaseOnZendesk(chat, deps);
    if (release === 'released') {
      result.released += 1;
      continue;
    }
    if (release === 'given-up') {
      result.releasesGivenUp += 1;
      continue;
    }
    result.errors += 1;
    if (release === 'source-failing') {
      failingSources.add(sourceKey);
    }
    await moveToBackOfSweep(chat.id, now);
  }

  const stuck = await db.update(liveChatMessageSchema)
    .set({ status: 'failed', lastError: MAY_HAVE_SENT_SENTENCE })
    .where(and(eq(liveChatMessageSchema.status, 'pending'), lt(liveChatMessageSchema.createdAt, new Date(now.getTime() - STUCK_PENDING_MS))))
    .returning({ id: liveChatMessageSchema.id });
  result.stuckMessagesFailed = stuck.length;
  return result;
}

/**
 * One open chat's turn in the sweep.
 * @param chat - The chat.
 * @param target - Its source's settings and credential.
 * @param now - The sweep's time.
 * @param result - Counters, updated in place.
 * @param deps - Injected for tests.
 * @param failingSources - Sources that failed this run (see `isSourceFailing`): no more calls to them. Added to here.
 */
async function sweepOpenChat(chat: ChatRow, target: ChatTarget, now: Date, result: LiveChatSweepResult, deps: LiveChatDeps, failingSources: Set<string>): Promise<void> {
  if (!chat.zendeskOpenedAt) {
    // Still starting, or a start that stopped part-way (a crash, a deploy). A
    // start may talk to Zendesk for as long as its calls can take.
    const startWindow = START_CALLS * worstCaseCallMs(target.settings.retry);
    if (now.getTime() - chat.createdAt.getTime() > Math.max(ABANDONED_START_MS, startWindow)) {
      const [failed] = await db.update(liveChatSchema)
        .set({ state: 'failed', lastError: 'The chat did not finish opening on Zendesk.', endedAt: now, updatedAt: now })
        .where(and(eq(liveChatSchema.id, chat.id), inArray(liveChatSchema.state, [...OPEN_STATES]), isNull(liveChatSchema.zendeskOpenedAt)))
        .returning();
      if (failed) {
        result.failedStarts += 1;
        await releaseInSweep(failed, result, deps, failingSources);
      }
    }
    return;
  }
  const idleCutoff = new Date(now.getTime() - target.settings.idleMinutes * 60_000);
  if (chat.lastActivityAt.getTime() < idleCutoff.getTime()) {
    // A rep reply a lost webhook missed is activity too, so read Zendesk first.
    await recoverBeforeIdleEnd(chat, target, result, deps, failingSources);
    // Checked again in the update: the person, or a reply just recovered, may
    // have moved the chat's last activity past the cutoff.
    const ended = await endChat(chat.id, 'idle', now, { idleBefore: idleCutoff });
    if (!ended) {
      return;
    }
    result.endedIdle += 1;
    await releaseInSweep(ended, result, deps, failingSources);
    return;
  }
  if (!target.credentials || !chat.zendeskConversationId || now.getTime() - chat.zendeskOpenedAt.getTime() < RECONCILE_GRACE_MS) {
    return;
  }
  if (failingSources.has(sourceKeyOf(chat))) {
    result.deferred += 1;
    return;
  }
  try {
    await reconcileWithZendesk(chat, chat.zendeskConversationId, target.credentials, target.settings.retry, now, result, deps);
  } catch (err) {
    if (!(err instanceof ConversationsError && err.status === 404)) {
      throw err;
    }
    // Zendesk no longer has the conversation, so nobody holds it and there is
    // nothing to let go (a release counts a 404 as released too).
    logger.warn('live chat conversation not found on Zendesk; the chat is ended', { orgId: chat.orgId, chatId: chat.id });
    if ((await endChat(chat.id, 'rep', now, { releasedAt: now })) !== null) {
      result.endedByRep += 1;
    }
  }
}

/**
 * Before an idle chat ends, store any rep reply a lost webhook missed, when
 * its source can be read this run. A failure is counted and logged, and the
 * chat still ends: a quiet chat must not stay open because Zendesk is down. A
 * conversation Zendesk no longer has (404) is not a failure here; the end and
 * its release follow as usual.
 * @param chat - The idle chat.
 * @param target - Its source's settings and credential.
 * @param result - Counters, updated in place.
 * @param deps - Injected for tests.
 * @param failingSources - Sources that failed this run (see `isSourceFailing`). Added to here.
 */
async function recoverBeforeIdleEnd(chat: ChatRow, target: ChatTarget, result: LiveChatSweepResult, deps: LiveChatDeps, failingSources: Set<string>): Promise<void> {
  if (!target.credentials || !chat.zendeskConversationId || failingSources.has(sourceKeyOf(chat))) {
    return;
  }
  try {
    await recoverRepReplies(chat.id, chat.zendeskConversationId, target.credentials, target.settings.retry, result, deps);
  } catch (err) {
    if (!(err instanceof ConversationsError && err.status === 404)) {
      noteSweepFailure(chat, err, result, failingSources);
    }
  }
}

/**
 * Count and log a Zendesk call that failed for one chat in the sweep, and stop
 * calling its source this run when the failure would repeat.
 * @param chat - The chat.
 * @param err - What was thrown.
 * @param result - Counters, updated in place.
 * @param failingSources - Sources that failed this run. Added to here.
 */
function noteSweepFailure(chat: ChatRow, err: unknown, result: LiveChatSweepResult, failingSources: Set<string>): void {
  result.errors += 1;
  if (isSourceFailing(err)) {
    failingSources.add(sourceKeyOf(chat));
  }
  logger.warn('live chat sweep failed for a chat', { orgId: chat.orgId, chatId: chat.id, error: liveChatLogDetail(err) });
}

/**
 * Bring one open chat up to date with Zendesk: store rep replies a webhook
 * missed, and end the chat when nobody holds its conversation any more.
 * @param chat - The chat.
 * @param conversationId - Its Zendesk conversation.
 * @param credentials - Its source's Conversations API key.
 * @param retry - Its source's retry policy.
 * @param now - This visit's time.
 * @param result - Counters, updated in place.
 * @param deps - Injected for tests.
 */
async function reconcileWithZendesk(chat: ChatRow, conversationId: string, credentials: ConversationsCredentials, retry: ConversationsRetryPolicy, now: Date, result: LiveChatSweepResult, deps: LiveChatDeps): Promise<void> {
  await recoverRepReplies(chat.id, conversationId, credentials, retry, result, deps);
  // Zendesk lets go of a conversation when its Agent Workspace ticket closes
  // (the switchboard guide). Only "nobody holds it" ends the chat: a holder this
  // code cannot name never ends a chat a rep may be answering.
  const holder = await switchboardHolderOf(credentials, conversationId, deps.conversations, retry);
  if (holder.kind === 'none' && (await endChat(chat.id, 'rep', now, { releasedAt: now })) !== null) {
    result.endedByRep += 1;
  }
}

/**
 * Store the rep replies on the newest page of a conversation that are not
 * stored yet. Each is stored with the clock read after the page came back, so
 * a reply's time is never clamped to before the read that found it.
 * @param chatId - The chat.
 * @param conversationId - Its Zendesk conversation.
 * @param credentials - Its source's Conversations API key.
 * @param retry - Its source's retry policy.
 * @param result - Counters, updated in place.
 * @param deps - Injected for tests.
 */
async function recoverRepReplies(chatId: number, conversationId: string, credentials: ConversationsCredentials, retry: ConversationsRetryPolicy, result: LiveChatSweepResult, deps: LiveChatDeps): Promise<void> {
  const messages = await listRecentMessages(credentials, conversationId, deps.conversations, retry);
  const replies = messages.filter(isRepReply);
  const stored = await storedReplyIds(chatId, replies.map(zendeskIdOf));
  for (const message of replies) {
    if (!stored.has(message.id) && await recordRepReply(chatId, message, nowOf(deps))) {
      result.repliesRecovered += 1;
    }
  }
}

/**
 * Let go of a chat the sweep just ended or failed, unless its source already
 * failed to answer this run; a release that fails is tried again later.
 * @param chat - The ended or failed chat.
 * @param result - Counters, updated in place.
 * @param deps - Injected for tests.
 * @param failingSources - Sources that failed to answer this run. Added to here.
 */
async function releaseInSweep(chat: ChatRow, result: LiveChatSweepResult, deps: LiveChatDeps, failingSources: Set<string>): Promise<void> {
  const sourceKey = sourceKeyOf(chat);
  if (!chat.zendeskConversationId || failingSources.has(sourceKey)) {
    return;
  }
  const release = await releaseOnZendesk(chat, deps);
  if (release === 'released') {
    result.released += 1;
    return;
  }
  if (release === 'given-up') {
    result.releasesGivenUp += 1;
    return;
  }
  result.errors += 1;
  if (release === 'source-failing') {
    failingSources.add(sourceKey);
  }
}

/**
 * The rep replies of a chat already stored, of those named: the reconcile reads
 * a page of the conversation each run, and most of it is already here.
 * @param chatId - The chat.
 * @param zendeskIds - Zendesk's message ids on the page.
 */
async function storedReplyIds(chatId: number, zendeskIds: string[]): Promise<Set<string>> {
  if (zendeskIds.length === 0) {
    return new Set();
  }
  const rows = await db.select({ id: liveChatMessageSchema.zendeskMessageId }).from(liveChatMessageSchema).where(and(eq(liveChatMessageSchema.chatId, chatId), inArray(liveChatMessageSchema.zendeskMessageId, zendeskIds)));
  return new Set(rows.map(zendeskIdOfRow));
}

/**
 * A message's Zendesk id.
 * @param message - The message.
 */
function zendeskIdOf(message: ConversationsMessage): string {
  return message.id;
}

/**
 * A stored row's Zendesk id, or empty when it has none.
 * @param row - The row.
 * @param row.id - Its Zendesk message id.
 */
function zendeskIdOfRow(row: { id: string | null }): string {
  return row.id ?? '';
}

/**
 * Stamp a chat as just visited, so the next sweep reaches the chats it did not.
 * @param chatId - The chat.
 * @param now - The sweep's time.
 */
async function moveToBackOfSweep(chatId: number, now: Date): Promise<void> {
  await db.update(liveChatSchema).set({ updatedAt: now }).where(eq(liveChatSchema.id, chatId));
}

/** Thrown inside a transaction to undo it when a reply was already stored. */
class AlreadyStored extends Error {}

/**
 * Store a rep reply once, and move a waiting chat to connected. True when this
 * call stored it. The chat's row is locked (updated) before the message is
 * inserted, so messages on one chat commit in id order, and only a chat still
 * open, or ended by Zendesk's side within {@link LATE_REPLY_WINDOW_MS}, takes
 * it. A reply already stored undoes the whole transaction, so a redelivery
 * changes nothing. A reply recovered late moves the idle clock only as far as
 * Zendesk's own `received` time.
 * @param chatId - The chat.
 * @param message - A rep reply ({@link isRepReply}).
 * @param now - The time to stamp.
 */
export async function recordRepReply(chatId: number, message: ConversationsMessage, now: Date): Promise<boolean> {
  try {
    return await db.transaction(tx => storeRepReply(tx, chatId, message, now));
  } catch (err) {
    if (err instanceof AlreadyStored) {
      return false;
    }
    throw err;
  }
}

/**
 * {@link recordRepReply}'s transaction: lock the chat by updating it, then insert.
 * @param tx - The transaction.
 * @param chatId - The chat.
 * @param message - The rep reply.
 * @param now - The time to stamp.
 */
async function storeRepReply(tx: DbTransaction, chatId: number, message: ConversationsMessage, now: Date): Promise<boolean> {
  const received = receivedAt(message, now);
  const receivedIso = received.toISOString();
  const [chat] = await tx.update(liveChatSchema)
    .set({
      state: sql`case when ${liveChatSchema.state} = 'waiting' then 'connected' else ${liveChatSchema.state} end`,
      lastActivityAt: sql`greatest(${liveChatSchema.lastActivityAt}, ${receivedIso}::timestamp)`,
      updatedAt: now,
    })
    .where(and(eq(liveChatSchema.id, chatId), takesRepReplies(now)))
    .returning({ id: liveChatSchema.id });
  if (!chat) {
    return false;
  }
  const inserted = await tx.insert(liveChatMessageSchema).values({
    chatId,
    direction: 'rep',
    body: message.text ?? '',
    status: 'received',
    zendeskMessageId: message.id,
    // When Zendesk got it, so a reply the sweep recovers late keeps its time.
    createdAt: received,
  }).onConflictDoNothing().returning({ id: liveChatMessageSchema.id });
  if (inserted.length === 0) {
    throw new AlreadyStored();
  }
  return true;
}

/**
 * The chats a rep reply may land on: open ones, and ones Zendesk's side ended
 * within the late-reply window.
 * @param now - The time to measure from.
 */
function takesRepReplies(now: Date) {
  return or(
    inArray(liveChatSchema.state, [...OPEN_STATES]),
    and(eq(liveChatSchema.state, 'ended'), eq(liveChatSchema.endedReason, 'rep'), gt(liveChatSchema.endedAt, new Date(now.getTime() - LATE_REPLY_WINDOW_MS))),
  );
}

/**
 * When Zendesk received a message, or `now` when it did not say or said a time
 * still to come.
 * @param message - The message.
 * @param now - The fallback.
 */
function receivedAt(message: ConversationsMessage, now: Date): Date {
  const parsed = message.received ? new Date(message.received) : null;
  return parsed && Number.isFinite(parsed.getTime()) && parsed.getTime() <= now.getTime() ? parsed : now;
}

/**
 * Whether a failure would repeat on every call to that source this run, so the
 * rest of a sweep leaves the source alone: Zendesk is not answering (no
 * answer, a 429 or a 5xx) or refuses the key (a 401 or 403).
 * @param err - What was thrown.
 */
function isSourceFailing(err: unknown): boolean {
  return err instanceof ConversationsError && (err.status === null || err.status === 401 || err.status === 403 || err.status === 429 || err.status >= 500);
}

/**
 * The key a sweep groups chats by: one workspace's one source.
 * @param chat - The chat.
 */
function sourceKeyOf(chat: Pick<ChatRow, 'orgId' | 'sourceSlug'>): string {
  return `${chat.orgId}\n${chat.sourceSlug}`;
}

/**
 * Make the Zendesk side of a new chat: user, conversation, then control to
 * Agent Workspace, storing each id as soon as Zendesk gives it.
 * @param chat - The new row.
 * @param caller - The end user.
 * @param credentials - The Conversations API key.
 * @param retry - The source's retry policy.
 * @param deps - Injected for tests.
 */
async function openOnZendesk(chat: ChatRow, caller: ActionCaller, credentials: ConversationsCredentials, retry: ConversationsRetryPolicy, deps: LiveChatDeps): Promise<void> {
  const user = await findOrCreateUser(credentials, { externalId: externalIdFor(chat.orgId, caller.id), givenName: caller.name, email: caller.email }, deps.conversations, retry);
  await db.update(liveChatSchema).set({ zendeskUserId: user.id, updatedAt: nowOf(deps) }).where(eq(liveChatSchema.id, chat.id));
  const metadata = { vocionChatId: String(chat.id) };
  const conversation = await createConversation(credentials, user.id, metadata, deps.conversations, retry);
  await db.update(liveChatSchema).set({ zendeskConversationId: conversation.id, updatedAt: nowOf(deps) }).where(eq(liveChatSchema.id, chat.id));
  await passControl(credentials, conversation.id, AGENT_WORKSPACE_SWITCHBOARD, metadata, deps.conversations, retry);
  const [stillOpen] = await db.update(liveChatSchema)
    .set({ zendeskOpenedAt: nowOf(deps), lastActivityAt: nowOf(deps), lastError: null, updatedAt: nowOf(deps) })
    .where(and(eq(liveChatSchema.id, chat.id), inArray(liveChatSchema.state, [...OPEN_STATES])))
    .returning({ id: liveChatSchema.id });
  if (!stillOpen) {
    // Ended (by the person, or by the sweep) while the start was still talking to
    // Zendesk, so any release before this one came too early: let it go again.
    const ended = await chatById(chat.id);
    if (ended) {
      await releaseOnZendesk(ended, deps);
    }
  }
}

/**
 * Store the user's message, post it, and record how that went.
 * @param chat - An open chat with its Zendesk ids.
 * @param credentials - The Conversations API key.
 * @param retry - The source's retry policy.
 * @param text - The message.
 * @param deps - Injected for tests.
 */
async function postOnChat(chat: ChatRow, credentials: ConversationsCredentials, retry: ConversationsRetryPolicy, text: string, deps: LiveChatDeps): Promise<LiveChatMessageView> {
  const row = await db.transaction(tx => storePendingMessage(tx, chat.id, text, nowOf(deps)));
  if (!row) {
    throw new LiveChatError('CHAT_CLOSED', 'This chat has ended. Start a new one to talk to someone.', chat.id);
  }
  let posted: { id: string };
  try {
    posted = await postUserMessage(credentials, chat.zendeskConversationId!, chat.zendeskUserId!, text, deps.conversations, retry);
  } catch (err) {
    const reason = err instanceof ConversationsError && err.mayHaveSent ? MAY_HAVE_SENT_SENTENCE : NOT_SENT_SENTENCE;
    const [failed] = await db.update(liveChatMessageSchema)
      .set({ status: 'failed', lastError: reason })
      .where(eq(liveChatMessageSchema.id, row.id))
      .returning();
    logger.warn('live chat message not sent', { orgId: chat.orgId, chatId: chat.id, messageId: row.id, error: liveChatLogDetail(err) });
    return messageViewOf(failed ?? row);
  }
  // Outside the try: Zendesk has the message, so a failure to record that must
  // never be stored as "not sent", which would invite the person to send it again.
  const [sent] = await db.update(liveChatMessageSchema)
    .set({ status: 'sent', zendeskMessageId: posted.id, lastError: null })
    .where(eq(liveChatMessageSchema.id, row.id))
    .returning();
  return messageViewOf(sent ?? row);
}

/**
 * {@link postOnChat}'s transaction: lock the chat by moving its idle clock, then
 * store the message as pending. Null when the chat closed in the meantime.
 * @param tx - The transaction.
 * @param chatId - The chat.
 * @param text - The message.
 * @param now - The time to stamp.
 */
async function storePendingMessage(tx: DbTransaction, chatId: number, text: string, now: Date): Promise<typeof liveChatMessageSchema.$inferSelect | null> {
  const [open] = await tx.update(liveChatSchema)
    .set({ lastActivityAt: now, updatedAt: now })
    .where(and(eq(liveChatSchema.id, chatId), inArray(liveChatSchema.state, [...OPEN_STATES])))
    .returning({ id: liveChatSchema.id });
  if (!open) {
    return null;
  }
  const [row] = await tx.insert(liveChatMessageSchema).values({ chatId, direction: 'user', body: text, status: 'pending', createdAt: now }).returning();
  return row ?? null;
}

/**
 * End an open chat, or do nothing if it is not open. Returns the ended row, or
 * null when another path ended it first (or, with `idleBefore`, when it was
 * active again).
 * @param chatId - The chat.
 * @param reason - Why.
 * @param now - The time to stamp.
 * @param options - Conditions and extra stamps.
 * @param options.releasedAt - Set when Zendesk has already let the conversation go.
 * @param options.idleBefore - End only if the chat's last activity is still before this.
 */
async function endChat(chatId: number, reason: LiveChatEndedReason, now: Date, options: { releasedAt?: Date; idleBefore?: Date } = {}): Promise<ChatRow | null> {
  const [ended] = await db.update(liveChatSchema)
    .set({ state: 'ended', endedReason: reason, endedAt: now, updatedAt: now, ...(options.releasedAt ? { zendeskReleasedAt: options.releasedAt } : {}) })
    .where(and(
      eq(liveChatSchema.id, chatId),
      inArray(liveChatSchema.state, [...OPEN_STATES]),
      options.idleBefore ? lt(liveChatSchema.lastActivityAt, options.idleBefore) : undefined,
    ))
    .returning();
  return ended ?? null;
}

/**
 * How a release went: `released` and `given-up` are stamped and done;
 * `try-again` is left for the sweep, and `source-failing` also stops calls to
 * that source for the rest of the run (`isSourceFailing`).
 */
type ReleaseOutcome = 'released' | 'given-up' | 'try-again' | 'source-failing';

/**
 * Let the Zendesk side of an ended or failed chat go, and stamp when. A chat
 * that never reached Zendesk has nothing to let go, and neither does a
 * conversation Zendesk no longer has (404). A failure is logged and left for
 * the sweep, unless it is one Zendesk would repeat (`releaseFailureOutcome`).
 * @param chat - The ended or failed chat.
 * @param deps - Injected for tests.
 */
async function releaseOnZendesk(chat: ChatRow, deps: LiveChatDeps): Promise<ReleaseOutcome> {
  if (!chat.zendeskConversationId) {
    return 'released';
  }
  let outcome: ReleaseOutcome = 'released';
  try {
    const target = await targetFor(chat.orgId, chat.sourceSlug);
    if (!target.credentials) {
      logger.warn('live chat release on Zendesk skipped: the source has no usable Conversations API key; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, problem: target.problem });
      return 'try-again';
    }
    await releaseControl(target.credentials, chat.zendeskConversationId, { vocionChatId: String(chat.id), endedReason: chat.endedReason ?? chat.state }, deps.conversations, target.settings.retry);
  } catch (err) {
    outcome = releaseFailureOutcome(err);
    if (outcome === 'try-again' || outcome === 'source-failing') {
      logger.warn('live chat release on Zendesk failed; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, error: liveChatLogDetail(err) });
      return outcome;
    }
    if (outcome === 'given-up') {
      logger.warn('live chat release on Zendesk given up: Zendesk refused it, so it is not tried again; a rep may still hold the conversation', { orgId: chat.orgId, chatId: chat.id, error: liveChatLogDetail(err) });
    }
  }
  await db.update(liveChatSchema).set({ zendeskReleasedAt: nowOf(deps) }).where(eq(liveChatSchema.id, chat.id));
  return outcome;
}

/**
 * What a failed release call means for its chat. A 404 (the conversation is
 * gone) and a 2xx whose body could not be read (Zendesk did it) count as
 * released. A refusal Zendesk would repeat, a 4xx other than 401, 403, 404,
 * 408 or 429, is given up at once, rather than tried every ten minutes for
 * seven days. Anything else is tried again.
 * @param err - What the release threw.
 */
function releaseFailureOutcome(err: unknown): ReleaseOutcome {
  if (isSourceFailing(err)) {
    return 'source-failing';
  }
  if (!(err instanceof ConversationsError) || err.status === null) {
    return 'try-again';
  }
  if (err.status === 404 || (err.status >= 200 && err.status < 300)) {
    return 'released';
  }
  if (err.status >= 400 && err.status < 500 && err.status !== 408) {
    return 'given-up';
  }
  return 'try-again';
}

/**
 * The chat this caller made with this key, else their open chat, else null.
 * @param orgId - The workspace.
 * @param callerId - The end user's id.
 * @param idempotencyKey - The start's key.
 */
async function existingChatFor(orgId: string, callerId: string, idempotencyKey: string): Promise<ChatRow | null> {
  const [sameKey] = await db.select().from(liveChatSchema).where(and(eq(liveChatSchema.orgId, orgId), eq(liveChatSchema.callerId, callerId), eq(liveChatSchema.idempotencyKey, idempotencyKey))).limit(1);
  if (sameKey) {
    return sameKey;
  }
  const [open] = await db.select().from(liveChatSchema).where(and(eq(liveChatSchema.orgId, orgId), eq(liveChatSchema.callerId, callerId), inArray(liveChatSchema.state, [...OPEN_STATES]))).limit(1);
  return open ?? null;
}

/**
 * The caller's chat by id, or `CHAT_NOT_FOUND`: a chat of another caller or
 * workspace is the same answer as none, and so is an id past any a chat can
 * have.
 * @param orgId - The workspace.
 * @param callerId - The end user's id.
 * @param chatId - Our chat id.
 */
async function callerChat(orgId: string, callerId: string, chatId: number): Promise<ChatRow> {
  if (chatId > MAX_LIVE_CHAT_ID) {
    throw new LiveChatError('CHAT_NOT_FOUND', 'No such chat.');
  }
  const [chat] = await db.select().from(liveChatSchema).where(and(eq(liveChatSchema.id, chatId), eq(liveChatSchema.orgId, orgId), eq(liveChatSchema.callerId, callerId))).limit(1);
  if (!chat) {
    throw new LiveChatError('CHAT_NOT_FOUND', 'No such chat.');
  }
  return chat;
}

/**
 * A chat by id, unscoped: only for rows this module already holds.
 * @param chatId - Our chat id.
 */
async function chatById(chatId: number): Promise<ChatRow | null> {
  const [chat] = await db.select().from(liveChatSchema).where(eq(liveChatSchema.id, chatId)).limit(1);
  return chat ?? null;
}

/**
 * The newest chat on a Zendesk conversation, in any state, within one workspace
 * and source: a rep reply may land after the chat ended (`recordRepReply` decides).
 * @param orgId - The workspace.
 * @param sourceSlug - The zendesk source.
 * @param conversationId - Zendesk's conversation id.
 */
async function latestChatForConversation(orgId: string, sourceSlug: string, conversationId: string): Promise<ChatRow | null> {
  const [chat] = await db.select().from(liveChatSchema).where(and(
    eq(liveChatSchema.zendeskConversationId, conversationId),
    eq(liveChatSchema.orgId, orgId),
    eq(liveChatSchema.sourceSlug, sourceSlug),
  )).orderBy(desc(liveChatSchema.id)).limit(1);
  return chat ?? null;
}

/**
 * The open chat a Zendesk conversation belongs to, within one workspace and source.
 * @param orgId - The workspace.
 * @param sourceSlug - The zendesk source.
 * @param conversationId - Zendesk's conversation id.
 */
async function openChatForConversation(orgId: string, sourceSlug: string, conversationId: string): Promise<ChatRow | null> {
  const [chat] = await db.select().from(liveChatSchema).where(and(
    eq(liveChatSchema.zendeskConversationId, conversationId),
    eq(liveChatSchema.orgId, orgId),
    eq(liveChatSchema.sourceSlug, sourceSlug),
    inArray(liveChatSchema.state, [...OPEN_STATES]),
  )).limit(1);
  return chat ?? null;
}

/**
 * The workspace's zendesk source with live chat on: the oldest, when several
 * are, the rule the Help Center tools use too.
 * @param orgId - The workspace.
 */
async function enabledLiveChatSource(orgId: string): Promise<{ slug: string; config: Record<string, unknown> } | null> {
  const rows = await db
    .select({ slug: knowledgeSourceSchema.slug, kind: knowledgeSourceSchema.kind, config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), sql`${knowledgeSourceSchema.configJson} ? 'liveChat'`))
    .orderBy(asc(knowledgeSourceSchema.id));
  for (const row of rows) {
    if (connectorKindOf(row.kind, row.config) === ZENDESK_KIND && liveChatSettingsFrom(row.config).enabled) {
      return { slug: row.slug, config: row.config };
    }
  }
  return null;
}

/**
 * A source's live chat settings and Conversations API key. The settings are
 * read even when live chat is off, because an open chat must still end.
 * @param orgId - The workspace.
 * @param sourceSlug - The zendesk source.
 * @param knownConfig - The source's config, when the caller already read it.
 */
async function targetFor(orgId: string, sourceSlug: string, knownConfig?: Record<string, unknown>): Promise<ChatTarget> {
  let config = knownConfig;
  if (!config) {
    const [row] = await db.select({ config: knowledgeSourceSchema.configJson }).from(knowledgeSourceSchema).where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, sourceSlug))).limit(1);
    config = row?.config ?? {};
  }
  const settings = liveChatSettingsFrom(config);
  const parsed = conversationsCredentialsFrom(await credentialBagFor(orgId, sourceSlug));
  return parsed.ok
    ? { settings, credentials: parsed.credentials, problem: null }
    : { settings, credentials: null, problem: parsed.message };
}

/**
 * One target per source per sweep, so fifty chats on one source decrypt its credential once.
 * @param targets - The sweep's cache.
 * @param chat - The chat whose source is wanted.
 */
function cachedTarget(targets: Map<string, Promise<ChatTarget>>, chat: ChatRow): Promise<ChatTarget> {
  const key = sourceKeyOf(chat);
  let target = targets.get(key);
  if (!target) {
    target = targetFor(chat.orgId, chat.sourceSlug);
    targets.set(key, target);
  }
  return target;
}

/**
 * The source's decrypted credential bag, or undefined when it has none usable.
 * @param orgId - The workspace.
 * @param sourceSlug - The zendesk source.
 */
async function credentialBagFor(orgId: string, sourceSlug: string): Promise<Record<string, unknown> | undefined> {
  try {
    return await getCredentialsForSource(orgId, sourceSlug, 'any') as Record<string, unknown> | undefined;
  } catch (err) {
    if (err instanceof ConnectorCredentialError) {
      return undefined;
    }
    throw err;
  }
}

/**
 * The chat as the caller reads it, with its messages after `after`.
 * @param chat - The row.
 * @param after - The cursor; omitted reads from the start.
 * @param limit - Page size.
 */
async function viewOf(chat: ChatRow, after?: number, limit?: number): Promise<LiveChatView> {
  const pageSize = Math.min(Math.max(1, Math.floor(limit ?? DEFAULT_LIVE_CHAT_PAGE)), MAX_LIVE_CHAT_PAGE);
  const rows = await db.select().from(liveChatMessageSchema).where(and(eq(liveChatMessageSchema.chatId, chat.id), after !== undefined ? gt(liveChatMessageSchema.id, after) : undefined)).orderBy(asc(liveChatMessageSchema.id)).limit(pageSize);
  const messages = rows.map(messageViewOf);
  const firstPending = messages.find(isPending);
  const last = messages.at(-1);
  // Held just before a pending message, so its final status reaches the next read.
  const cursor = firstPending ? firstPending.id - 1 : (last?.id ?? after ?? null);
  return {
    chatId: chat.id,
    state: chat.state as LiveChatState,
    endedReason: (chat.endedReason as LiveChatEndedReason | null) ?? null,
    error: chat.lastError,
    createdAt: chat.createdAt.toISOString(),
    endedAt: chat.endedAt?.toISOString() ?? null,
    messages,
    cursor,
  };
}

/**
 * Whether a message is still waiting on Zendesk.
 * @param message - The message.
 */
function isPending(message: LiveChatMessageView): boolean {
  return message.status === 'pending';
}

/**
 * A message row as the caller reads it.
 * @param row - The row.
 */
function messageViewOf(row: typeof liveChatMessageSchema.$inferSelect): LiveChatMessageView {
  return { id: row.id, direction: row.direction, body: row.body, status: row.status, error: row.lastError, createdAt: row.createdAt.toISOString() };
}

/**
 * The Conversations API `externalId` for an end user: stable per workspace and
 * person, so their second chat finds the same Zendesk user.
 * @param orgId - The workspace.
 * @param callerId - The calling app's id for the person.
 */
export function externalIdFor(orgId: string, callerId: string): string {
  return `vocion:${orgId}:${callerId}`;
}

/**
 * Whether a state is open.
 * @param state - The stored state.
 */
function isOpen(state: string): boolean {
  return (OPEN_STATES as readonly string[]).includes(state);
}

/**
 * Two secrets compared in constant time. Each is hashed first, so the
 * comparison takes the same time whatever their lengths.
 * @param stored - The secret on the credential.
 * @param presented - The secret in the request.
 */
function secretsEqual(stored: string, presented: string): boolean {
  const a = createHash('sha256').update(stored).digest();
  const b = createHash('sha256').update(presented).digest();
  return timingSafeEqual(a, b);
}

/**
 * The error code for a failure on the Zendesk side.
 * @param err - What was thrown.
 */
function codeOf(err: unknown): LiveChatErrorCode {
  if (err instanceof ConversationsError && err.status !== null && err.status !== 429 && err.status < 500) {
    return 'ZENDESK_REFUSED';
  }
  return 'ZENDESK_UNAVAILABLE';
}

/**
 * What a log line says about a failure. Only this module's own errors and the
 * Conversations client's are quoted: theirs are written for a log (Zendesk's
 * words with the key blanked out). Anything else, a database error above all,
 * can carry a query's parameters, which hold people's messages and ids, so only
 * its name and code are kept.
 * @param err - What was thrown.
 */
export function liveChatLogDetail(err: unknown): string {
  if (err instanceof ConversationsError || err instanceof LiveChatError) {
    return err.message;
  }
  if (!(err instanceof Error)) {
    return 'a non-Error value was thrown';
  }
  const code = codeFieldOf(err) ?? codeFieldOf(err.cause);
  return code ? `${err.name} (${code})` : err.name;
}

/**
 * An error's `code`, like a Postgres SQLSTATE or a Node errno name.
 * @param value - An error, or its cause.
 */
function codeFieldOf(value: unknown): string | null {
  const code = (value as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : null;
}

/**
 * Now, from the injected clock when there is one.
 * @param deps - Injected for tests.
 */
function nowOf(deps: LiveChatDeps): Date {
  return deps.now ? deps.now() : new Date();
}

/** The HTTP status each failure answers with on `/api/v1/live-chats`. */
const HTTP_STATUS_BY_CODE: Record<LiveChatErrorCode, number> = {
  LIVE_CHAT_OFF: 409,
  LIVE_CHAT_NOT_CONFIGURED: 409,
  CHAT_NOT_FOUND: 404,
  CHAT_CLOSED: 409,
  CHAT_NOT_READY: 409,
  ZENDESK_UNAVAILABLE: 503,
  ZENDESK_REFUSED: 502,
};

/**
 * The HTTP status for a live chat failure.
 * @param code - The failure.
 */
export function liveChatHttpStatus(code: LiveChatErrorCode): number {
  return HTTP_STATUS_BY_CODE[code];
}
