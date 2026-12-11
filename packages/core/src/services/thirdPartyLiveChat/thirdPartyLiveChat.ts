/**
 * THIRD-PARTY LIVE CHAT WITH A HUMAN REP (AG-3688): start, send, end and read.
 *
 * An app's end user asks for a person; a rep answers from their support desk
 * (Zendesk Agent Workspace, for the first provider); the end user never sees
 * the desk and the rep never logs into Vocion. The provider is whichever
 * `libs/thirdPartyLiveChat/` provider the workspace's third-party live chat source runs on, and
 * nothing here names one. The design and the decisions behind it are in
 * `docs/design/third-party-live-chat.md`. The rules this file keeps:
 *
 * - OUR OWN ID. A chat is a `third_party_live_chat` row, read by its serial id and always
 *   scoped by `(org_id, caller_id)`, so holding another person's id reads
 *   nothing. The provider never sees the id except as conversation metadata.
 *
 * - ONE OPEN CHAT PER CONVERSATION. A Vocion conversation is the thread with
 *   the AI assistant; a third-party live chat is the chat with a person on a
 *   support desk that a tap in it opens. A chat belongs to the one
 *   conversation it opened from and never spans two. A start while the caller
 *   has a chat waiting or connected in the same conversation returns that
 *   chat; a tap in another conversation opens another chat. A REST start has
 *   no conversation, and those share one open chat per caller. A start
 *   repeated with the same idempotency key returns the chat that key made,
 *   whatever its state. Two partial unique indexes decide a race, not a read
 *   in the app (`third_party_live_chat_open_conversation_uq`,
 *   `third_party_live_chat_open_rest_uq`), and `existingChatFor` reads by the
 *   same rule.
 *
 * - THE TIMEOUTS TRAVEL WITH THE CHAT. A start copies the source's
 *   `idleMinutes` and `waitingMinutes` onto the row, so the sweep ends every
 *   overdue chat in one statement and a YAML change never moves an open chat.
 *
 * - STATES. `waiting` until the first rep reply (`webhook.ts`), then
 *   `connected`; `ended` by the user, a timeout (`sweep.ts`) or the rep's side;
 *   `failed` when it could not be opened. Ending closes the conversation on the
 *   provider (`close.ts`); when that fails the chat still ends here and the
 *   sweep retries the close, so a rep is not left answering a chat nobody is
 *   reading.
 *
 * - THE CLIENT POLLS. Rep replies and the chat ending reach the calling app
 *   only through `getThirdPartyLiveChat` (`GET /api/v1/third-party-live-chats/{id}`); nothing calls
 *   the app back.
 *
 * - THE APP NEED NOT KEEP THE CHAT ID. A chat opened from a conversation (a
 *   card tap) records it, and `thirdPartyLiveChatsInConversation` finds the person's
 *   chats from that conversation, so Vocion stays the one place that knows
 *   which chat is whose and an app holding no copy has none to go stale.
 *
 * - THE POLL CURSOR NEVER SKIPS A MESSAGE. Every message insert first locks its
 *   chat's row, so one chat's messages commit in id order, and the cursor a read
 *   hands back never moves past a message still `pending`, so its final status
 *   reaches the next read. A read can therefore repeat a message already seen;
 *   callers replace it by id.
 *
 * - CALLERS SEE FIXED SENTENCES. The provider's own words (which name the
 *   account and the calls made) go to the server log, never into a stored error
 *   or an API answer.
 *
 * - A MESSAGE IS NEVER SENT TWICE. A provider never retries a send that may
 *   have left; its row is marked failed with a reason that says it may still
 *   have arrived.
 *
 * - A CHAT OPENS WITH THE PERSON'S FIRST MESSAGE. The provider posts it before
 *   handing the conversation to its reps, because a desk may let go of an
 *   empty one at once (Zendesk's Agent Workspace does: AG-3688 spike). So a
 *   start always carries a message, stored first like any other.
 *
 * - A MESSAGE GOES ONLY WHERE A REP STILL HOLDS THE CONVERSATION. Before each
 *   send the provider is asked (`stillWithReps`). When the rep's side has let
 *   the conversation go and Vocion has not heard yet (a webhook still on its
 *   way, or lost), posting would open a new case the person never sees
 *   answered, so the message is refused and the chat ends as `rep`.
 */
import type { ChatRow, ThirdPartyLiveChatDeps, ThirdPartyLiveChatEndedReason, ThirdPartyLiveChatState } from './chats';
import type { ActionCaller } from '@/libs/actions/types';
import type { DbTransaction } from '@/libs/DbTransaction';
import type { ThirdPartyLiveChatConnection, ThirdPartyLiveChatProvider, ThirdPartyLiveChatStartProgress } from '@/libs/thirdPartyLiveChat/types';
import { and, asc, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import { thirdPartyLiveChatMessageSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import { chatById, endChat, isOpen, nowOf, OPEN_STATES, ThirdPartyLiveChatError, thirdPartyLiveChatLogDetail, updatedAtWhileOpen } from './chats';
import { closeEndedChat } from './close';
import { connectThirdPartyLiveChatSource, enabledThirdPartyLiveChatSource, thirdPartyLiveChatSourceOfChat } from './sources';

/** The longest message a user may send. Generous for chat, small enough that a paste of a whole document is refused at the door. */
export const MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS = 4000;
/** The most messages one read returns. */
export const MAX_THIRD_PARTY_LIVE_CHAT_PAGE = 200;
/** A read with no limit returns this many. */
const DEFAULT_THIRD_PARTY_LIVE_CHAT_PAGE = 100;
/**
 * The largest id a chat or a message can have: both are 32-bit serials, like
 * the conversation a chat was opened from. A larger chat id, cursor or
 * conversation id names nothing, and Postgres refuses it as out of range, so
 * it is answered before it reaches a query.
 */
export const MAX_THIRD_PARTY_LIVE_CHAT_ID = 2_147_483_647;
/** The most chats one list returns: the newest, since each one in a conversation took a tap after the last had ended. */
export const MAX_THIRD_PARTY_LIVE_CHATS_LISTED = 50;

/** What a user message failure says when the support desk may have taken it. */
export const MAY_HAVE_SENT_SENTENCE = 'The support desk did not confirm this message, so it may or may not have reached the rep. Check for a reply before sending it again.';
/** What a user message failure says when the support desk did not take it. */
export const NOT_SENT_SENTENCE = 'The support desk did not take this message. Try sending it again.';
/** What a start failure stores and answers when the support desk refused a call. Why it refused goes to the server log, for an admin, not to the end user. */
const START_REFUSED_SENTENCE = 'The support desk would not open the chat. Try again later, or contact support if it keeps happening.';
/** What a start failure stores and answers when the support desk did not answer. */
const START_UNAVAILABLE_SENTENCE = 'The support desk could not be reached, so the chat was not opened. Try again.';
/** What a start the sweep found cut off before it opened stores. */
export const ABANDONED_START_SENTENCE = 'The chat did not finish opening with the support desk. Start a new chat.';
/** What a message to a chat that is over answers. */
const CHAT_CLOSED_SENTENCE = 'This chat has ended. Start a new one to talk to a rep.';
/**
 * What a message refused because no rep holds the conversation any more
 * answers, and stores on the message. It doesn't say the rep ended it: the
 * desk may also have dropped the conversation, and Vocion can't tell which.
 */
export const REP_ENDED_SENTENCE = 'This chat has ended, so this message was not sent. Start a new chat to talk to a rep.';
/** What a start's first message stores when the chat did not open: no rep will see it, whether or not the desk took it. */
const FIRST_MESSAGE_NOT_DELIVERED_SENTENCE = 'The chat did not open, so this message did not reach a rep.';
/**
 * What a start or a message answers when the source's credential lacks what
 * third-party live chat needs. The end user may read it, so it names no setting; what is
 * missing goes to the server log for a workspace admin.
 */
const NOT_CONFIGURED_SENTENCE = 'Live chat is not set up for this workspace yet, so the chat could not be opened. Try again later or contact support.';
/** What a message answers when the support desk its chat was opened on is no longer one Vocion can reach. */
const DESK_GONE_SENTENCE = 'Live chat is not available for this chat\'s support desk any more. Contact support if you still need help.';

export type ThirdPartyLiveChatMessageView = {
  id: number;
  /** `user` (the end user) or `rep`. */
  direction: string;
  body: string;
  /** `pending`, `sent` or `failed` for a user message; `received` for a rep's. */
  status: string;
  error: string | null;
  /** The rep's name as the support desk showed it, on a rep's message; null on the user's own, or when the desk sent none. */
  authorName: string | null;
  createdAt: string;
};

/** A chat without its messages: what a list of a person's chats holds. Read one with `getThirdPartyLiveChat` for its messages. */
export type ThirdPartyLiveChatSummary = {
  chatId: number;
  state: ThirdPartyLiveChatState;
  endedReason: ThirdPartyLiveChatEndedReason | null;
  error: string | null;
  createdAt: string;
  endedAt: string | null;
};

export type ThirdPartyLiveChatView = ThirdPartyLiveChatSummary & {
  messages: ThirdPartyLiveChatMessageView[];
  /** Pass as `after` on the next read to get only newer messages. Null when the chat has none yet. */
  cursor: number | null;
};

/**
 * Open a chat for this end user with their first message, or hand back the
 * one they already have (posting nothing).
 * @param input - Who, under which key, and their first message.
 * @param input.orgId - The workspace.
 * @param input.caller - The end user, as the calling app knows them.
 * @param input.idempotencyKey - The caller's key for this start; a repeat returns the same chat.
 * @param input.message - The first message, posted before the conversation reaches the reps.
 * @param input.conversationId - The conversation the person asked from, when there is one (a card tap); stored so the app can find the chat by it.
 * @param deps - Injected for tests.
 */
export async function startThirdPartyLiveChat(
  input: { orgId: string; caller: ActionCaller; idempotencyKey: string; message: string; conversationId?: number | null },
  deps: ThirdPartyLiveChatDeps = {},
): Promise<{ created: boolean; chat: ThirdPartyLiveChatView }> {
  const { orgId, caller, idempotencyKey } = input;
  const conversationId = input.conversationId ?? null;
  const earlier = await existingChatFor(orgId, caller.id, idempotencyKey, conversationId);
  if (earlier) {
    return { created: false, chat: await viewOf(earlier) };
  }
  const source = await enabledThirdPartyLiveChatSource(orgId);
  if (!source) {
    throw new ThirdPartyLiveChatError('THIRD_PARTY_LIVE_CHAT_OFF', 'Live chat is not turned on for this workspace. Contact support if you expected it to be.');
  }
  const connected = await connectThirdPartyLiveChatSource(source, deps);
  if (!connected.connection) {
    logger.warn('third-party live chat start refused: the source\'s credential lacks what third-party live chat needs', { orgId, sourceSlug: source.slug, provider: source.provider.kind, problem: connected.problem });
    throw new ThirdPartyLiveChatError('THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED', NOT_CONFIGURED_SENTENCE);
  }

  const [inserted] = await db.insert(thirdPartyLiveChatSchema).values({
    orgId,
    callerId: caller.id,
    conversationId,
    idempotencyKey,
    provider: source.provider.kind,
    sourceSlug: source.slug,
    state: 'waiting',
    idleMinutes: source.settings.idleMinutes,
    waitingMinutes: source.settings.waitingMinutes,
    createdAt: nowOf(deps),
    updatedAt: nowOf(deps),
    lastActivityAt: nowOf(deps),
  }).onConflictDoNothing().returning();
  if (!inserted) {
    // A second start won the race (same key, or another open chat for this caller in this conversation).
    const winner = await existingChatFor(orgId, caller.id, idempotencyKey, conversationId);
    if (!winner) {
      throw new ThirdPartyLiveChatError('START_IN_PROGRESS', 'Another start for this person was underway. Try again.');
    }
    return { created: false, chat: await viewOf(winner) };
  }

  const firstMessage = await db.transaction(tx => storePendingMessage(tx, inserted.id, input.message, nowOf(deps)));
  if (!firstMessage) {
    // Ended before the start reached the provider (the person, holding the id
    // a racing start handed back, ended it): there is nothing to open.
    return { created: true, chat: await viewOf((await chatById(inserted.id)) ?? inserted) };
  }

  try {
    await openOnProvider(inserted, caller, connected.connection, { id: firstMessage.id, text: input.message }, source.settings.environmentTag, deps);
  } catch (err) {
    const failure = source.provider.failureOf(err);
    const code = failure.refused ? 'PROVIDER_REFUSED' : 'PROVIDER_UNAVAILABLE';
    const sentence = failure.refused ? START_REFUSED_SENTENCE : START_UNAVAILABLE_SENTENCE;
    logger.warn('third-party live chat start failed', { orgId, chatId: inserted.id, provider: inserted.provider, error: thirdPartyLiveChatLogDetail(err, failure) });
    // One clock read for both: the sweep reads a close as never tried while updated_at <= ended_at.
    const failedAt = nowOf(deps);
    const [failed] = await db.update(thirdPartyLiveChatSchema)
      .set({ state: 'failed', lastError: sentence, endedAt: failedAt, updatedAt: failedAt })
      .where(and(eq(thirdPartyLiveChatSchema.id, inserted.id), inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES])))
      .returning();
    // Whatever the desk did with it (a posted one keeps its provider id), the
    // conversation never reached a rep, so the person is told it did not either.
    await db.update(thirdPartyLiveChatMessageSchema)
      .set({ status: 'failed', lastError: FIRST_MESSAGE_NOT_DELIVERED_SENTENCE })
      .where(eq(thirdPartyLiveChatMessageSchema.id, firstMessage.id));
    if (failed) {
      // A conversation made before the failure may already be with the reps.
      await closeEndedChat(failed, deps);
    }
    throw new ThirdPartyLiveChatError(code, sentence, inserted.id);
  }

  const fresh = await chatById(inserted.id);
  return { created: true, chat: await viewOf(fresh ?? inserted) };
}

/**
 * Send the end user's message to the rep. The message is stored first, so the
 * person sees it at once and a failure is kept with its reason. When the rep's
 * side has already let the conversation go, the message is kept as failed,
 * the chat ends as `rep`, and this throws `CHAT_CLOSED`.
 * @param input - The chat and the text.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.chatId - Our chat id.
 * @param input.text - The message, already checked for length.
 * @param deps - Injected for tests.
 */
export async function sendThirdPartyLiveChatMessage(
  input: { orgId: string; callerId: string; chatId: number; text: string },
  deps: ThirdPartyLiveChatDeps = {},
): Promise<ThirdPartyLiveChatMessageView> {
  const chat = await callerChat(input.orgId, input.callerId, input.chatId);
  if (!isOpen(chat.state)) {
    throw new ThirdPartyLiveChatError('CHAT_CLOSED', CHAT_CLOSED_SENTENCE, chat.id);
  }
  if (!chat.providerOpenedAt || !chat.providerConversationId) {
    throw new ThirdPartyLiveChatError('CHAT_NOT_READY', 'This chat is still being opened. Try again in a moment.', chat.id);
  }
  const source = await thirdPartyLiveChatSourceOfChat(chat);
  if (!source) {
    throw new ThirdPartyLiveChatError('THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED', DESK_GONE_SENTENCE, chat.id);
  }
  const connected = await connectThirdPartyLiveChatSource(source, deps);
  if (!connected.connection) {
    logger.warn('third-party live chat message refused: the source\'s credential lacks what third-party live chat needs', { orgId: chat.orgId, chatId: chat.id, sourceSlug: chat.sourceSlug, provider: chat.provider, problem: connected.problem });
    throw new ThirdPartyLiveChatError('THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED', NOT_CONFIGURED_SENTENCE, chat.id);
  }
  return postOnChat(chat, chat.providerConversationId, connected.connection, source.provider, input.text, deps);
}

/**
 * End the chat for the user and close it on the provider at once. Ending an
 * ended chat changes nothing and returns it, so a double click is harmless. A
 * close that fails is left to the sweep.
 * @param input - The chat.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.chatId - Our chat id.
 * @param deps - Injected for tests.
 */
export async function endThirdPartyLiveChat(input: { orgId: string; callerId: string; chatId: number }, deps: ThirdPartyLiveChatDeps = {}): Promise<ThirdPartyLiveChatView> {
  const chat = await callerChat(input.orgId, input.callerId, input.chatId);
  const ended = await endChat(chat.id, 'user', nowOf(deps));
  if (ended) {
    await closeEndedChat(ended, deps);
  }
  return viewOf((await chatById(chat.id)) ?? chat);
}

/**
 * The chat's state and its messages newer than `after`, oldest first. This is
 * how the calling app learns a rep replied or the chat ended.
 * @param input - The chat and the page.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.chatId - Our chat id.
 * @param input.after - The cursor from the last read; omitted reads from the start.
 * @param input.limit - At most this many messages, capped at {@link MAX_THIRD_PARTY_LIVE_CHAT_PAGE}.
 */
export async function getThirdPartyLiveChat(input: { orgId: string; callerId: string; chatId: number; after?: number; limit?: number }): Promise<ThirdPartyLiveChatView> {
  const chat = await callerChat(input.orgId, input.callerId, input.chatId);
  return viewOf(chat, input.after, input.limit);
}

/** Records each id a start gets from the provider as it goes. Exported for its test. */
/**
 * This person's chats opened from one conversation, oldest first, without
 * their messages: how an app that keeps no chat id finds the chat to show in
 * that conversation (`GET /api/v1/third-party-live-chats?callerId=&conversationId=`). The
 * open chat, when there is one, is the last. Empty when the person opened
 * none there; another person's or another workspace's chats count the same
 * as none, and so does a chat started without a conversation.
 *
 * One person can open several in one conversation (each after the last one
 * ended), so the newest {@link MAX_THIRD_PARTY_LIVE_CHATS_LISTED} are returned. The read
 * is served by `third_party_live_chat_idempotency_uq`, which leads with
 * `(org_id, caller_id)`: it scans one person's chats, never the table.
 * @param input - Whose chats, from where.
 * @param input.orgId - The workspace.
 * @param input.callerId - The end user's id.
 * @param input.conversationId - The conversation the chats were opened from.
 */
export async function thirdPartyLiveChatsInConversation(input: { orgId: string; callerId: string; conversationId: number }): Promise<ThirdPartyLiveChatSummary[]> {
  const newestFirst = await db.select().from(thirdPartyLiveChatSchema).where(and(eq(thirdPartyLiveChatSchema.orgId, input.orgId), eq(thirdPartyLiveChatSchema.callerId, input.callerId), eq(thirdPartyLiveChatSchema.conversationId, input.conversationId))).orderBy(desc(thirdPartyLiveChatSchema.id)).limit(MAX_THIRD_PARTY_LIVE_CHATS_LISTED);
  return newestFirst.reverse().map(summaryOf);
}

export class StartProgressRecorder implements ThirdPartyLiveChatStartProgress {
  private readonly chatId: number;
  private readonly firstMessageId: number;
  private readonly deps: ThirdPartyLiveChatDeps;

  constructor(chatId: number, firstMessageId: number, deps: ThirdPartyLiveChatDeps) {
    this.chatId = chatId;
    this.firstMessageId = firstMessageId;
    this.deps = deps;
  }

  /**
   * Mark the stored first message sent, with the provider's id for it.
   * @param providerMessageId - The id.
   */
  async firstMessagePosted(providerMessageId: string): Promise<void> {
    await db.update(thirdPartyLiveChatMessageSchema)
      .set({ status: 'sent', providerMessageId, lastError: null })
      .where(eq(thirdPartyLiveChatMessageSchema.id, this.firstMessageId));
  }

  /**
   * Store the provider's user id.
   * @param providerUserId - The id.
   */
  async userCreated(providerUserId: string): Promise<void> {
    await db.update(thirdPartyLiveChatSchema).set({ providerUserId, updatedAt: updatedAtWhileOpen(nowOf(this.deps)) }).where(eq(thirdPartyLiveChatSchema.id, this.chatId));
  }

  /**
   * Store the provider's conversation id, so the sweep can close a conversation a start left behind.
   * @param providerConversationId - The id.
   */
  async conversationCreated(providerConversationId: string): Promise<void> {
    await db.update(thirdPartyLiveChatSchema).set({ providerConversationId, updatedAt: updatedAtWhileOpen(nowOf(this.deps)) }).where(eq(thirdPartyLiveChatSchema.id, this.chatId));
  }
}

/**
 * Open the provider's side of a new chat with its first message, then mark it
 * open for messages.
 * @param chat - The new row.
 * @param caller - The end user.
 * @param connection - The source's provider connection.
 * @param firstMessage - The stored first message.
 * @param firstMessage.id - Its row.
 * @param firstMessage.text - What the person wrote.
 * @param environmentTag - The source's `thirdPartyLiveChat.environmentTag`, or null.
 * @param deps - Injected for tests.
 */
async function openOnProvider(chat: ChatRow, caller: ActionCaller, connection: ThirdPartyLiveChatConnection, firstMessage: { id: number; text: string }, environmentTag: string | null, deps: ThirdPartyLiveChatDeps): Promise<void> {
  await connection.start(
    { chatId: String(chat.id), person: { externalId: externalIdFor(chat.orgId, caller.id), name: caller.name, email: caller.email }, firstMessage: firstMessage.text, environmentTag },
    new StartProgressRecorder(chat.id, firstMessage.id, deps),
  );
  const [stillOpen] = await db.update(thirdPartyLiveChatSchema)
    .set({ providerOpenedAt: nowOf(deps), lastActivityAt: nowOf(deps), lastError: null, updatedAt: nowOf(deps) })
    .where(and(eq(thirdPartyLiveChatSchema.id, chat.id), inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES])))
    .returning({ id: thirdPartyLiveChatSchema.id });
  if (!stillOpen) {
    // Ended (by the person, or by the sweep) while the start was still talking
    // to the provider, so any close before this one came too early: close again.
    const ended = await chatById(chat.id);
    if (ended) {
      await closeEndedChat(ended, deps);
    }
  }
}

/**
 * Store the user's message, check the rep's side still holds the
 * conversation, post it, and record how that went.
 * @param chat - An open chat.
 * @param conversationId - Its provider conversation.
 * @param connection - Its source's provider connection.
 * @param provider - Its provider, which sorts a failed send.
 * @param text - The message.
 * @param deps - Injected for tests.
 */
async function postOnChat(chat: ChatRow, conversationId: string, connection: ThirdPartyLiveChatConnection, provider: ThirdPartyLiveChatProvider, text: string, deps: ThirdPartyLiveChatDeps): Promise<ThirdPartyLiveChatMessageView> {
  const row = await db.transaction(tx => storePendingMessage(tx, chat.id, text, nowOf(deps)));
  if (!row) {
    throw new ThirdPartyLiveChatError('CHAT_CLOSED', CHAT_CLOSED_SENTENCE, chat.id);
  }
  let withReps: boolean;
  try {
    withReps = await connection.stillWithReps({ conversationId });
  } catch (err) {
    // Nothing was posted, so the person may safely send it again.
    const failure = provider.failureOf(err);
    logger.warn('third-party live chat message not sent: could not read whether a rep still holds the conversation', { orgId: chat.orgId, chatId: chat.id, messageId: row.id, provider: chat.provider, error: thirdPartyLiveChatLogDetail(err, failure) });
    return markMessageFailed(row, NOT_SENT_SENTENCE);
  }
  if (!withReps) {
    await markMessageFailed(row, REP_ENDED_SENTENCE);
    // The rep's side let the conversation go, so there is nothing left to close there.
    await endChat(chat.id, 'rep', nowOf(deps), 'closed');
    logger.info('third-party live chat message refused: the rep\'s side had already let the conversation go; chat ended as rep', { orgId: chat.orgId, chatId: chat.id, messageId: row.id, provider: chat.provider });
    throw new ThirdPartyLiveChatError('CHAT_CLOSED', REP_ENDED_SENTENCE, chat.id);
  }
  let posted: { id: string };
  try {
    posted = await connection.sendUserMessage({ conversationId, userId: chat.providerUserId, text });
  } catch (err) {
    const failure = provider.failureOf(err);
    logger.warn('third-party live chat message not sent', { orgId: chat.orgId, chatId: chat.id, messageId: row.id, provider: chat.provider, error: thirdPartyLiveChatLogDetail(err, failure) });
    return markMessageFailed(row, failure.mayHaveSent ? MAY_HAVE_SENT_SENTENCE : NOT_SENT_SENTENCE);
  }
  // Outside the try: the provider has the message, so a failure to record that
  // must never be stored as "not sent", which would invite the person to send it again.
  const [sent] = await db.update(thirdPartyLiveChatMessageSchema)
    .set({ status: 'sent', providerMessageId: posted.id, lastError: null })
    .where(eq(thirdPartyLiveChatMessageSchema.id, row.id))
    .returning();
  return messageViewOf(sent ?? row);
}

/**
 * Mark a stored user message failed with the sentence the person reads.
 * @param row - The message, as stored.
 * @param reason - Why it failed.
 */
async function markMessageFailed(row: typeof thirdPartyLiveChatMessageSchema.$inferSelect, reason: string): Promise<ThirdPartyLiveChatMessageView> {
  const [failed] = await db.update(thirdPartyLiveChatMessageSchema)
    .set({ status: 'failed', lastError: reason })
    .where(eq(thirdPartyLiveChatMessageSchema.id, row.id))
    .returning();
  return messageViewOf(failed ?? { ...row, status: 'failed', lastError: reason });
}

/**
 * {@link postOnChat}'s transaction: lock the chat by moving its idle clock, then
 * store the message as pending. Null when the chat closed in the meantime.
 * @param tx - The transaction.
 * @param chatId - The chat.
 * @param text - The message.
 * @param now - The time to stamp.
 */
async function storePendingMessage(tx: DbTransaction, chatId: number, text: string, now: Date): Promise<typeof thirdPartyLiveChatMessageSchema.$inferSelect | null> {
  const [open] = await tx.update(thirdPartyLiveChatSchema)
    .set({ lastActivityAt: now, updatedAt: now })
    .where(and(eq(thirdPartyLiveChatSchema.id, chatId), inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES])))
    .returning({ id: thirdPartyLiveChatSchema.id });
  if (!open) {
    return null;
  }
  const [row] = await tx.insert(thirdPartyLiveChatMessageSchema).values({ chatId, direction: 'user', body: text, status: 'pending', createdAt: now }).returning();
  return row ?? null;
}

/**
 * The chat this caller made with this key, else their open chat in the same
 * conversation, else null. "Same conversation" is the rule the two open-chat
 * indexes keep: the same Vocion conversation id, or, for a REST start with no
 * conversation, another chat with none. A read that ignored the conversation
 * would hand a tap in conversation B the chat still open in conversation A.
 * @param orgId - The workspace.
 * @param callerId - The end user's id.
 * @param idempotencyKey - The start's key.
 * @param conversationId - The Vocion conversation the start came from, or null for a REST start.
 */
async function existingChatFor(orgId: string, callerId: string, idempotencyKey: string, conversationId: number | null): Promise<ChatRow | null> {
  const [sameKey] = await db.select().from(thirdPartyLiveChatSchema).where(and(eq(thirdPartyLiveChatSchema.orgId, orgId), eq(thirdPartyLiveChatSchema.callerId, callerId), eq(thirdPartyLiveChatSchema.idempotencyKey, idempotencyKey))).limit(1);
  if (sameKey) {
    return sameKey;
  }
  const sameConversation = conversationId === null ? isNull(thirdPartyLiveChatSchema.conversationId) : eq(thirdPartyLiveChatSchema.conversationId, conversationId);
  const [open] = await db.select().from(thirdPartyLiveChatSchema).where(and(eq(thirdPartyLiveChatSchema.orgId, orgId), eq(thirdPartyLiveChatSchema.callerId, callerId), sameConversation, inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES]))).limit(1);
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
  if (chatId > MAX_THIRD_PARTY_LIVE_CHAT_ID) {
    throw new ThirdPartyLiveChatError('CHAT_NOT_FOUND', 'No such chat.');
  }
  const [chat] = await db.select().from(thirdPartyLiveChatSchema).where(and(eq(thirdPartyLiveChatSchema.id, chatId), eq(thirdPartyLiveChatSchema.orgId, orgId), eq(thirdPartyLiveChatSchema.callerId, callerId))).limit(1);
  if (!chat) {
    throw new ThirdPartyLiveChatError('CHAT_NOT_FOUND', 'No such chat.');
  }
  return chat;
}

/**
 * The chat as the caller reads it, with its messages after `after`.
 * @param chat - The row.
 * @param after - The cursor; omitted reads from the start.
 * @param limit - Page size.
 */
async function viewOf(chat: ChatRow, after?: number, limit?: number): Promise<ThirdPartyLiveChatView> {
  const pageSize = Math.min(Math.max(1, Math.floor(limit ?? DEFAULT_THIRD_PARTY_LIVE_CHAT_PAGE)), MAX_THIRD_PARTY_LIVE_CHAT_PAGE);
  const rows = await db.select().from(thirdPartyLiveChatMessageSchema).where(and(eq(thirdPartyLiveChatMessageSchema.chatId, chat.id), after !== undefined ? gt(thirdPartyLiveChatMessageSchema.id, after) : undefined)).orderBy(asc(thirdPartyLiveChatMessageSchema.id)).limit(pageSize);
  const messages = rows.map(messageViewOf);
  const firstPending = messages.find(isPending);
  const last = messages.at(-1);
  // Held just before a pending message, so its final status reaches the next read.
  const cursor = firstPending ? firstPending.id - 1 : (last?.id ?? after ?? null);
  return { ...summaryOf(chat), messages, cursor };
}

/**
 * The chat as the caller reads it, without its messages.
 * @param chat - The row.
 */
function summaryOf(chat: ChatRow): ThirdPartyLiveChatSummary {
  return {
    chatId: chat.id,
    state: chat.state as ThirdPartyLiveChatState,
    endedReason: (chat.endedReason as ThirdPartyLiveChatEndedReason | null) ?? null,
    error: chat.lastError,
    createdAt: chat.createdAt.toISOString(),
    endedAt: chat.endedAt?.toISOString() ?? null,
  };
}

/**
 * Whether a message is still waiting on the provider.
 * @param message - The message.
 */
function isPending(message: ThirdPartyLiveChatMessageView): boolean {
  return message.status === 'pending';
}

/**
 * A message row as the caller reads it.
 * @param row - The row.
 */
function messageViewOf(row: typeof thirdPartyLiveChatMessageSchema.$inferSelect): ThirdPartyLiveChatMessageView {
  return { id: row.id, direction: row.direction, body: row.body, status: row.status, error: row.lastError, authorName: row.authorName, createdAt: row.createdAt.toISOString() };
}

/**
 * The provider's external id for an end user: stable per workspace and
 * person, so their second chat finds the same user on the provider.
 * @param orgId - The workspace.
 * @param callerId - The calling app's id for the person.
 */
export function externalIdFor(orgId: string, callerId: string): string {
  return `vocion:${orgId}:${callerId}`;
}
