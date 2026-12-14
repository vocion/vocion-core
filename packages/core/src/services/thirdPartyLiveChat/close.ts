/**
 * Closing a chat's conversation on its provider, and recording how that
 * settled (`third_party_live_chat.provider_closed_at`, `third_party_live_chat.provider_close_outcome`).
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
 *
 * When the chat ended on Vocion's side (the end user, or a timeout), the rep is
 * told first, with a note in the conversation (`tellRep`), because closing it
 * does not tell them: on Zendesk the ticket stays open and looks live (AG-3688
 * spike). The note goes out on the first try only, since a close the provider
 * keeps failing is retried every ten minutes for a week and the rep would get
 * a note each time. "First" is claimed in one conditional write before the
 * note (`claimFirstCloseTry`: `updated_at` moves past `ended_at` only if it
 * was still at it, the sweep's own "never tried" test), so the person's end
 * and a sweep closing the same chat at the same moment post one note between
 * them. A note that fails is logged and the close goes ahead: the close is
 * what takes the conversation off the rep's desk.
 */
import type { ChatRow, ProviderCloseOutcome, ThirdPartyLiveChatDeps, ThirdPartyLiveChatEndedReason } from './chats';
import type { ConnectedThirdPartyLiveChatSource } from './sources';
import type { ThirdPartyLiveChatCloseFailure, ThirdPartyLiveChatCloseRequest, ThirdPartyLiveChatConnection } from '@/libs/thirdPartyLiveChat/types';
import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import { thirdPartyLiveChatSchema } from '@/models/Schema';
import { nowOf, thirdPartyLiveChatLogDetail } from './chats';
import { connectThirdPartyLiveChatSource, thirdPartyLiveChatSourceOfChat } from './sources';

/** The columns a close needs. */
export type ChatToClose = Pick<ChatRow, 'id' | 'orgId' | 'sourceSlug' | 'provider' | 'providerConversationId' | 'endedReason' | 'state' | 'updatedAt' | 'endedAt'>;

/**
 * What the rep is told when a chat ends on Vocion's side, by why it ended.
 * Each says replies will not reach the customer, because after the close a
 * rep's reply is dropped (`webhook.ts` stores replies only on an open chat or
 * one the rep's side ended). A chat the rep's side ended needs no note, and a
 * failed start never reached a rep.
 */
export const REP_NOTICE_BY_REASON: Partial<Record<ThirdPartyLiveChatEndedReason, string>> = {
  user: 'The customer left the chat. Replies here will not reach them.',
  idle: 'The chat ended after a while with no messages. Replies here will not reach the customer.',
  no_rep: 'The chat ended because no rep answered in time. Replies here will not reach the customer.',
};

/** How one try went, for the caller's counts. */
export type CloseTry = {
  outcome: ThirdPartyLiveChatCloseFailure;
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
export async function closeOnProvider(chat: ChatToClose, conversationId: string, source: ConnectedThirdPartyLiveChatSource, deps: ThirdPartyLiveChatDeps): Promise<CloseTry> {
  if (!source.connection) {
    logger.warn('third-party live chat close skipped: the source has no usable credential; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, provider: chat.provider, problem: source.problem });
    await markCloseTried(chat.id, nowOf(deps));
    return { outcome: 'try_again' };
  }
  await tellRepWhyItEnded(chat, conversationId, source.connection, source, deps);
  try {
    await source.connection.close(closeRequestOf(chat, conversationId));
  } catch (err) {
    return recordCloseFailure(chat, err, source, deps);
  }
  await settleClose(chat.id, 'closed', nowOf(deps));
  return { outcome: 'closed' };
}

/**
 * The note for the rep before this close, or null when none is owed: the chat
 * did not end on Vocion's side, or, as this row was read, its close was
 * already tried. Whether this caller is the one to post it is settled by
 * {@link claimFirstCloseTry}.
 * @param chat - The chat being closed.
 */
export function repNoticeFor(chat: ChatToClose): string | null {
  const notice = chat.endedReason ? REP_NOTICE_BY_REASON[chat.endedReason as ThirdPartyLiveChatEndedReason] : undefined;
  if (!notice || !chat.endedAt) {
    return null;
  }
  // Every try stamps `updated_at` past `ended_at` (`claimFirstCloseTry`, `markCloseTried`, `settleClose`).
  return chat.updatedAt.getTime() <= chat.endedAt.getTime() ? notice : null;
}

/**
 * Post the rep's note before a close, when one is owed and this caller claimed
 * the first try, and never throw on the provider: a note that fails is logged
 * and the close goes ahead.
 * @param chat - The chat being closed.
 * @param conversationId - Its conversation.
 * @param connection - Its source's connection.
 * @param source - Its source, whose provider sorts a failure for the log.
 * @param deps - Injected for tests.
 */
async function tellRepWhyItEnded(chat: ChatToClose, conversationId: string, connection: ThirdPartyLiveChatConnection, source: ConnectedThirdPartyLiveChatSource, deps: ThirdPartyLiveChatDeps): Promise<void> {
  const notice = repNoticeFor(chat);
  if (!notice || !(await claimFirstCloseTry(chat.id, nowOf(deps)))) {
    return;
  }
  try {
    await connection.tellRep({ conversationId, text: notice });
  } catch (err) {
    logger.warn('third-party live chat note to the rep not posted; the conversation is closed anyway', { orgId: chat.orgId, chatId: chat.id, provider: chat.provider, error: thirdPartyLiveChatLogDetail(err, source.provider.failureOf(err)) });
  }
}

/**
 * Close several chats of one source in one call, for a provider with a bulk
 * close, and settle each by its own answer. A call that fails as a whole is
 * that failure for every chat in it.
 * @param chats - Ended or failed chats of this source, each with a conversation.
 * @param source - Their source, connected, whose connection has `closeMany`.
 * @param deps - Injected for tests.
 */
export async function closeManyOnProvider(chats: Array<{ chat: ChatToClose; conversationId: string }>, source: ConnectedThirdPartyLiveChatSource, deps: ThirdPartyLiveChatDeps): Promise<CloseTry[]> {
  const connection = source.connection;
  if (!connection?.closeMany) {
    const tries: CloseTry[] = [];
    for (const item of chats) {
      tries.push(await closeOnProvider(item.chat, item.conversationId, source, deps));
    }
    return tries;
  }
  for (const item of chats) {
    await tellRepWhyItEnded(item.chat, item.conversationId, connection, source, deps);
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
async function recordCloseFailure(chat: ChatToClose, err: unknown, source: ConnectedThirdPartyLiveChatSource, deps: ThirdPartyLiveChatDeps): Promise<CloseTry> {
  const logged = { orgId: chat.orgId, chatId: chat.id, provider: chat.provider };
  const failure = source.provider.failureOf(err);
  const outcome = failure.close;
  if (outcome === 'try_again' || outcome === 'source_failing') {
    logger.warn('third-party live chat close on the provider failed; the sweep will retry', { ...logged, error: thirdPartyLiveChatLogDetail(err, failure) });
    await markCloseTried(chat.id, nowOf(deps));
    return { outcome };
  }
  if (outcome === 'refused') {
    logger.warn('third-party live chat close refused by the provider, so it is not tried again; a rep may still hold the conversation', { ...logged, error: thirdPartyLiveChatLogDetail(err, failure) });
  }
  await settleClose(chat.id, outcome, nowOf(deps));
  return { outcome };
}

/**
 * What a provider is told when one chat's conversation is closed.
 * @param chat - The chat.
 * @param conversationId - Its conversation.
 */
function closeRequestOf(chat: ChatToClose, conversationId: string): ThirdPartyLiveChatCloseRequest {
  return { conversationId, chatId: String(chat.id), reason: chat.endedReason ?? chat.state };
}

/**
 * {@link closeRequestOf} for one item of a bulk close.
 * @param item - The chat and its conversation.
 * @param item.chat - The chat.
 * @param item.conversationId - Its conversation.
 */
function closeRequestOfItem(item: { chat: ChatToClose; conversationId: string }): ThirdPartyLiveChatCloseRequest {
  return closeRequestOf(item.chat, item.conversationId);
}

/**
 * Close a chat that just ended or failed, from a request or a start, and never
 * throw: the chat has already ended, so a close that fails for any reason is
 * logged and left to the sweep.
 * @param chat - The ended or failed chat.
 * @param deps - Injected for tests.
 */
export async function closeEndedChat(chat: ChatToClose, deps: ThirdPartyLiveChatDeps): Promise<void> {
  if (!chat.providerConversationId) {
    // Never reached the provider, so there is nothing to close.
    return;
  }
  try {
    const source = await thirdPartyLiveChatSourceOfChat(chat);
    if (!source) {
      logger.warn('third-party live chat close skipped: the chat\'s provider is not registered; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, provider: chat.provider });
      return;
    }
    await closeOnProvider(chat, chat.providerConversationId, await connectThirdPartyLiveChatSource(source, deps), deps);
  } catch (err) {
    logger.warn('third-party live chat close failed; the sweep will retry', { orgId: chat.orgId, chatId: chat.id, error: thirdPartyLiveChatLogDetail(err) });
  }
}

/**
 * Record how a close settled, once: a close settled by another path first
 * keeps its outcome. `updated_at` moves past `ended_at`, as for any try, so a
 * second close of the same chat (a start that finished after its chat ended)
 * does not read as a first try and note the rep again.
 * @param chatId - The chat.
 * @param outcome - How it settled.
 * @param now - The time to stamp.
 */
async function settleClose(chatId: number, outcome: Exclude<ProviderCloseOutcome, 'gave_up'>, now: Date): Promise<void> {
  await db.update(thirdPartyLiveChatSchema)
    .set({ providerClosedAt: now, providerCloseOutcome: outcome, updatedAt: afterEndedAt(now) })
    .where(and(eq(thirdPartyLiveChatSchema.id, chatId), isNull(thirdPartyLiveChatSchema.providerClosedAt)));
}

/**
 * `now`, or one millisecond past the chat's `ended_at` when that is later: the
 * stamp a close try leaves, which the sweep and {@link repNoticeFor} read as
 * "tried".
 * @param now - The time to stamp.
 */
function afterEndedAt(now: Date) {
  return sql`greatest(${now.toISOString()}::timestamp, ${thirdPartyLiveChatSchema.endedAt} + interval '1 millisecond')`;
}

/**
 * Claim a chat's first close try: move `updated_at` past `ended_at`, only if
 * no try has moved it yet. True for exactly one caller, however many close
 * the chat at once; that one posts the rep's note.
 * @param chatId - The chat.
 * @param now - The time to stamp.
 */
async function claimFirstCloseTry(chatId: number, now: Date): Promise<boolean> {
  const claimed = await db.update(thirdPartyLiveChatSchema)
    .set({ updatedAt: afterEndedAt(now) })
    .where(and(eq(thirdPartyLiveChatSchema.id, chatId), lte(thirdPartyLiveChatSchema.updatedAt, thirdPartyLiveChatSchema.endedAt)))
    .returning({ id: thirdPartyLiveChatSchema.id });
  return claimed.length > 0;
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
  await db.update(thirdPartyLiveChatSchema)
    .set({ updatedAt: afterEndedAt(now) })
    .where(eq(thirdPartyLiveChatSchema.id, chatId));
}
