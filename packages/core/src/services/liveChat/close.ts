/**
 * Closing a chat's conversation on its provider, and recording how that
 * settled (`live_chat.provider_closed_at`, `live_chat.provider_close_outcome`).
 *
 * A chat that ends here (the user, a timeout, a failed start) still has a
 * conversation a rep can see on the provider, so it is closed there too. The
 * user's end and a failed start try at once; the sweep tries every close still
 * owed (`sweep.ts`), spaced ten minutes apart, and gives up after seven days.
 * Each try is one of these outcomes, sorted by the provider (`failureOf`):
 *
 * - `closed` and `already_gone` settle it.
 * - `refused` settles it too, and is logged: the provider would refuse again,
 *   so a rep may still hold the conversation. Alert on it.
 * - `try_again` and `source_failing` leave it for a later sweep, and stamp
 *   `updated_at`, which is what spaces the retries.
 */
import type { ChatRow, LiveChatDeps, ProviderCloseOutcome } from './chats';
import type { ConnectedLiveChatSource } from './sources';
import type { LiveChatCloseFailure, LiveChatCloseRequest } from '@/libs/liveChat/types';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import { liveChatSchema } from '@/models/Schema';
import { liveChatLogDetail, nowOf } from './chats';
import { connectLiveChatSource, liveChatSourceOfChat } from './sources';

/** The columns a close needs. */
export type ChatToClose = Pick<ChatRow, 'id' | 'orgId' | 'sourceSlug' | 'provider' | 'providerConversationId' | 'endedReason' | 'state'>;

/** How one try went, for the caller's counts. */
export type CloseTry = {
  outcome: LiveChatCloseFailure;
};

/**
 * Close one chat's conversation through its already connected source, and
 * settle the row when the outcome is final. Throws only when the database
 * does; a provider failure is an outcome.
 * @param chat - An ended or failed chat with a conversation.
 * @param conversationId - Its provider conversation.
 * @param source - Its source, connected.
 * @param deps - Injected for tests.
 */
export async function closeOnProvider(chat: ChatToClose, conversationId: string, source: ConnectedLiveChatSource, deps: LiveChatDeps): Promise<CloseTry> {
  if (!source.connection) {
    logger.warn('live chat close skipped: the source has no usable credential; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, provider: chat.provider, problem: source.problem });
    await markCloseTried(chat.id, nowOf(deps));
    return { outcome: 'try_again' };
  }
  try {
    await source.connection.close(closeRequestOf(chat, conversationId));
  } catch (err) {
    return recordCloseFailure(chat, err, source, deps);
  }
  await settleClose(chat.id, 'closed', nowOf(deps));
  return { outcome: 'closed' };
}

/**
 * Close several chats of one source in one call, for a provider with a bulk
 * close, and settle each by its own answer. A call that fails as a whole is
 * that failure for every chat in it.
 * @param chats - Ended or failed chats of this source, each with a conversation.
 * @param source - Their source, connected, whose connection has `closeMany`.
 * @param deps - Injected for tests.
 */
export async function closeManyOnProvider(chats: Array<{ chat: ChatToClose; conversationId: string }>, source: ConnectedLiveChatSource, deps: LiveChatDeps): Promise<CloseTry[]> {
  const connection = source.connection;
  if (!connection?.closeMany) {
    const tries: CloseTry[] = [];
    for (const item of chats) {
      tries.push(await closeOnProvider(item.chat, item.conversationId, source, deps));
    }
    return tries;
  }
  let answers: Map<string, { ok: true } | { ok: false; error: unknown }>;
  try {
    const results = await connection.closeMany(chats.map(closeRequestOfItem));
    answers = new Map();
    for (const result of results) {
      answers.set(result.conversationId, result.ok ? { ok: true } : { ok: false, error: result.error });
    }
  } catch (err) {
    const tries: CloseTry[] = [];
    for (const item of chats) {
      tries.push(await recordCloseFailure(item.chat, err, source, deps));
    }
    return tries;
  }
  const tries: CloseTry[] = [];
  for (const item of chats) {
    const answer = answers.get(item.conversationId);
    if (answer?.ok) {
      await settleClose(item.chat.id, 'closed', nowOf(deps));
      tries.push({ outcome: 'closed' });
      continue;
    }
    // A request the provider left out of its answer is not known to be closed.
    const error = answer ? answer.error : new Error('The provider\'s bulk close did not answer for this conversation.');
    tries.push(await recordCloseFailure(item.chat, error, source, deps));
  }
  return tries;
}

/**
 * Sort a failed close through the provider, log it, and settle or space it.
 * @param chat - The chat.
 * @param err - What the close threw, or the bulk answer's error for it.
 * @param source - Its source, whose provider sorts the failure.
 * @param deps - Injected for tests.
 */
async function recordCloseFailure(chat: ChatToClose, err: unknown, source: ConnectedLiveChatSource, deps: LiveChatDeps): Promise<CloseTry> {
  const logged = { orgId: chat.orgId, chatId: chat.id, provider: chat.provider };
  const failure = source.provider.failureOf(err);
  const outcome = failure.close;
  if (outcome === 'try_again' || outcome === 'source_failing') {
    logger.warn('live chat close on the provider failed; the sweep will retry', { ...logged, error: liveChatLogDetail(err, failure) });
    await markCloseTried(chat.id, nowOf(deps));
    return { outcome };
  }
  if (outcome === 'refused') {
    logger.warn('live chat close refused by the provider, so it is not tried again; a rep may still hold the conversation', { ...logged, error: liveChatLogDetail(err, failure) });
  }
  await settleClose(chat.id, outcome, nowOf(deps));
  return { outcome };
}

/**
 * What a provider is told when one chat's conversation is closed.
 * @param chat - The chat.
 * @param conversationId - Its conversation.
 */
function closeRequestOf(chat: ChatToClose, conversationId: string): LiveChatCloseRequest {
  return { conversationId, chatId: String(chat.id), reason: chat.endedReason ?? chat.state };
}

/**
 * {@link closeRequestOf} for one item of a bulk close.
 * @param item - The chat and its conversation.
 * @param item.chat - The chat.
 * @param item.conversationId - Its conversation.
 */
function closeRequestOfItem(item: { chat: ChatToClose; conversationId: string }): LiveChatCloseRequest {
  return closeRequestOf(item.chat, item.conversationId);
}

/**
 * Close a chat that just ended or failed, from a request or a start, and never
 * throw: the chat has already ended, so a close that fails for any reason is
 * logged and left to the sweep.
 * @param chat - The ended or failed chat.
 * @param deps - Injected for tests.
 */
export async function closeEndedChat(chat: ChatToClose, deps: LiveChatDeps): Promise<void> {
  if (!chat.providerConversationId) {
    // Never reached the provider, so there is nothing to close.
    return;
  }
  try {
    const source = await liveChatSourceOfChat(chat);
    if (!source) {
      logger.warn('live chat close skipped: the chat\'s provider is not registered; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, provider: chat.provider });
      return;
    }
    await closeOnProvider(chat, chat.providerConversationId, await connectLiveChatSource(source, deps), deps);
  } catch (err) {
    logger.warn('live chat close failed; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, error: liveChatLogDetail(err) });
  }
}

/**
 * Record how a close settled, once: a close settled by another path first keeps its outcome.
 * @param chatId - The chat.
 * @param outcome - How it settled.
 * @param now - The time to stamp.
 */
async function settleClose(chatId: number, outcome: Exclude<ProviderCloseOutcome, 'gave_up'>, now: Date): Promise<void> {
  await db.update(liveChatSchema)
    .set({ providerClosedAt: now, providerCloseOutcome: outcome, updatedAt: now })
    .where(and(eq(liveChatSchema.id, chatId), isNull(liveChatSchema.providerClosedAt)));
}

/**
 * Stamp a close as just tried, so the sweep waits its retry spacing before the
 * next. The stamp is always later than `ended_at`: the sweep reads
 * `updated_at <= ended_at` as "never tried" and owes that close at once, so a
 * try stamped in the same millisecond the chat ended must not read as untried.
 * @param chatId - The chat.
 * @param now - The time to stamp.
 */
async function markCloseTried(chatId: number, now: Date): Promise<void> {
  await db.update(liveChatSchema)
    .set({ updatedAt: sql`greatest(${now.toISOString()}::timestamp, ${liveChatSchema.endedAt} + interval '1 millisecond')` })
    .where(eq(liveChatSchema.id, chatId));
}
