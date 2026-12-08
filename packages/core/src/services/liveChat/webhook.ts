/**
 * What a provider's webhook tells live chat: a rep replied, or the rep's side
 * closed the chat. The route (`app/api/webhooks/live-chat/[project]/[source]`)
 * checks the secret through `webhookSecretMatches` and hands the body to
 * `applyLiveChatWebhook`; the source's provider reads the body into typed
 * events (`libs/liveChat/types.ts`), and this file applies them.
 *
 * - The first rep reply moves a chat from `waiting` to `connected` and stamps
 *   `first_rep_reply_at`. No provider event says "a rep was assigned" (Zendesk
 *   has none), so the first reply is the moment a person is there.
 * - Every reply moves the idle clock (`last_activity_at`), never back and
 *   never past now. That is all the idle timeout reads, so the sweep never asks
 *   the provider whether a chat is still active.
 * - A reply is stored once however often it is delivered: the unique key on
 *   `(chat_id, provider_message_id)` decides, not a read in the app.
 * - The rep's side closing the conversation ends the chat with reason `rep`,
 *   and its close counts as done, since the provider closed it.
 * - A lost delivery is an accepted risk (Drew, 8 Dec 2026): a reply it carried
 *   is missed, and a lost close ends the chat at its idle or waiting timeout.
 */
import type { ChatRow, LiveChatDeps } from './chats';
import type { DbTransaction } from '@/libs/DbTransaction';
import type { LiveChatWebhookEvent } from '@/libs/liveChat/types';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { liveChatMessageSchema, liveChatSchema } from '@/models/Schema';
import { endChat, nowOf, OPEN_STATES } from './chats';
import { liveChatCredentialFor, liveChatSourceBySlug } from './sources';

/**
 * A rep reply that arrives this soon after the rep's side ended the chat is
 * still stored: a provider does not promise to deliver a closing reply before
 * the close that follows it.
 */
const LATE_REPLY_WINDOW_MS = 10 * 60_000;

/** A rep reply, as a provider's webhook reads it. */
type RepReply = Extract<LiveChatWebhookEvent, { type: 'rep_replied' }>['message'];

/**
 * Whether a delivery carries the webhook secret stored on this source's
 * credential, checked by the source's provider in constant time. A source
 * whose kind has no live chat provider accepts nothing.
 * @param orgId - The workspace, from the URL.
 * @param sourceSlug - The source, from the URL.
 * @param headers - The delivery's headers.
 */
export async function webhookSecretMatches(orgId: string, sourceSlug: string, headers: Headers): Promise<boolean> {
  const source = await liveChatSourceBySlug(orgId, sourceSlug);
  if (!source) {
    return false;
  }
  return source.provider.webhookSecretMatches(await liveChatCredentialFor(orgId, sourceSlug), headers);
}

/**
 * Apply every event in one delivery, in order. The body has been
 * authenticated by the caller. The delivery's chats are read in one query
 * first, so a large delivery costs one write per event, not a read as well.
 * @param orgId - The workspace.
 * @param sourceSlug - The source the webhook belongs to.
 * @param body - The parsed delivery.
 * @param deps - Injected for tests.
 * @returns How many events the delivery carried, and how many changed a chat.
 */
export async function applyLiveChatWebhook(orgId: string, sourceSlug: string, body: unknown, deps: LiveChatDeps = {}): Promise<{ events: number; applied: number }> {
  const source = await liveChatSourceBySlug(orgId, sourceSlug);
  if (!source) {
    return { events: 0, applied: 0 };
  }
  const { events, received } = source.provider.webhookEvents(body);
  const chats = await newestChatsForConversations(orgId, sourceSlug, source.provider.kind, events);
  let applied = 0;
  for (const event of events) {
    if (await applyWebhookEvent(chats.get(event.conversationId), event, nowOf(deps))) {
      applied += 1;
    }
  }
  return { events: received, applied };
}

/**
 * One event; true when it changed a chat. Whether the chat still takes it is
 * decided in the write, on the row as it is then, not on the row read before
 * the loop: an earlier event in the same delivery may have ended it.
 * @param chat - The newest chat on the event's conversation, or undefined when there is none.
 * @param event - The event.
 * @param now - The time to stamp.
 */
async function applyWebhookEvent(chat: ChatRow | undefined, event: LiveChatWebhookEvent, now: Date): Promise<boolean> {
  if (!chat) {
    return false;
  }
  if (event.type === 'rep_replied') {
    return recordRepReply(chat.id, event.message, now);
  }
  // `endChat` ends only a chat still open.
  return (await endChat(chat.id, 'rep', now, 'closed')) !== null;
}

/** Thrown inside a transaction to undo it when a reply was already stored. */
class AlreadyStored extends Error {}

/**
 * Store a rep reply once. True when this call stored it. The chat's row is
 * locked (updated) before the message is inserted, so messages on one chat
 * commit in id order, and only a chat still open, or ended by the rep's side
 * within {@link LATE_REPLY_WINDOW_MS}, takes it. A reply already stored undoes
 * the whole transaction, so a redelivery changes nothing.
 * @param chatId - The chat.
 * @param reply - The rep's reply.
 * @param now - The time to stamp.
 */
async function recordRepReply(chatId: number, reply: RepReply, now: Date): Promise<boolean> {
  try {
    return await db.transaction(tx => storeRepReply(tx, chatId, reply, now));
  } catch (err) {
    if (err instanceof AlreadyStored) {
      return false;
    }
    throw err;
  }
}

/**
 * {@link recordRepReply}'s transaction: connect the chat and move its idle
 * clock (which locks its row), then insert.
 * @param tx - The transaction.
 * @param chatId - The chat.
 * @param reply - The rep's reply.
 * @param now - The time to stamp.
 */
async function storeRepReply(tx: DbTransaction, chatId: number, reply: RepReply, now: Date): Promise<boolean> {
  const received = receivedAt(reply, now);
  const receivedIso = received.toISOString();
  const [chat] = await tx.update(liveChatSchema)
    .set({
      state: sql`case when ${liveChatSchema.state} = 'waiting' then 'connected' else ${liveChatSchema.state} end`,
      firstRepReplyAt: sql`coalesce(${liveChatSchema.firstRepReplyAt}, ${receivedIso}::timestamp)`,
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
    body: reply.text,
    status: 'received',
    providerMessageId: reply.id,
    createdAt: received,
  }).onConflictDoNothing().returning({ id: liveChatMessageSchema.id });
  if (inserted.length === 0) {
    throw new AlreadyStored();
  }
  return true;
}

/**
 * The chats a rep reply may land on: open ones, and ones the rep's side ended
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
 * When the provider received a reply, or `now` when it did not say or said a
 * time still to come.
 * @param reply - The reply.
 * @param now - The fallback.
 */
function receivedAt(reply: RepReply, now: Date): Date {
  const parsed = reply.receivedAt ? new Date(reply.receivedAt) : null;
  return parsed && Number.isFinite(parsed.getTime()) && parsed.getTime() <= now.getTime() ? parsed : now;
}

/**
 * The newest chat on each conversation the events name, in any state, within
 * one workspace, source and provider: a rep reply may land after the chat
 * ended (`storeRepReply` decides), and a chat opened on another provider or
 * source is never touched. One query for the whole delivery; a 1 MB body holds
 * a few thousand events at most, well inside Postgres's parameter limit.
 * @param orgId - The workspace.
 * @param sourceSlug - The source.
 * @param provider - The provider kind.
 * @param events - The delivery's events.
 */
async function newestChatsForConversations(orgId: string, sourceSlug: string, provider: string, events: LiveChatWebhookEvent[]): Promise<Map<string, ChatRow>> {
  const chats = new Map<string, ChatRow>();
  const conversationIds = [...new Set(events.map(conversationIdOf))];
  if (conversationIds.length === 0) {
    return chats;
  }
  const rows = await db.select().from(liveChatSchema).where(and(
    inArray(liveChatSchema.providerConversationId, conversationIds),
    eq(liveChatSchema.orgId, orgId),
    eq(liveChatSchema.sourceSlug, sourceSlug),
    eq(liveChatSchema.provider, provider),
  )).orderBy(asc(liveChatSchema.id));
  for (const row of rows) {
    // Oldest first, so a later chat on the same conversation replaces an earlier one.
    if (row.providerConversationId) {
      chats.set(row.providerConversationId, row);
    }
  }
  return chats;
}

/**
 * An event's conversation id.
 * @param event - The event.
 */
function conversationIdOf(event: LiveChatWebhookEvent): string {
  return event.conversationId;
}
