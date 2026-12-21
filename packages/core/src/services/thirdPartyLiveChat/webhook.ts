/**
 * What a provider's webhook tells third-party live chat: a rep replied, or the rep's side
 * closed the chat. The route (`app/api/webhooks/live-chat/[project]/[source]`)
 * checks the secret through `webhookSecretMatches` and hands the body to
 * `applyThirdPartyLiveChatWebhook`; the source's provider reads the body into typed
 * events (`libs/thirdPartyLiveChat/types.ts`), and this file applies them.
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
 * - The rep resolving the desk's case while the conversation stays open (a
 *   Zendesk ticket solved; `rep_resolved`, from the desk-rules webhook) ends
 *   the chat as `rep` too. Its close is left owed, since the provider still
 *   holds the conversation, and the sweep makes it on its next run (within
 *   about two minutes; `sweep.ts`), so the webhook answers without waiting on
 *   the provider. No note goes to the rep: they resolved it.
 * - A lost delivery is an accepted risk (Drew, 8 Dec 2026): a reply it carried
 *   is missed, and a lost close ends the chat at its idle or waiting timeout,
 *   or at the person's next message (`stillWithReps` in `thirdPartyLiveChat.ts`).
 */
import type { ChatRow, ThirdPartyLiveChatDeps } from './chats';
import type { DbTransaction } from '@/libs/DbTransaction';
import type { ThirdPartyLiveChatProvider, ThirdPartyLiveChatWebhookEvent } from '@/libs/thirdPartyLiveChat/types';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import { thirdPartyLiveChatMessageSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import { storeTicketReplies } from '@/services/handoff/ticketReplies';
import { endChat, nowOf, OPEN_STATES, updatedAtWhileOpen } from './chats';
import { thirdPartyLiveChatCredentialFor, thirdPartyLiveChatSourceBySlug } from './sources';
import { MAX_THIRD_PARTY_LIVE_CHAT_ID } from './thirdPartyLiveChat';

/**
 * Which of a source's webhooks a delivery came to: the provider's
 * conversation webhook, or the one for the desk's own business rules
 * (`/desk-rules`, read by the provider's `deskRuleEvents`).
 */
export type ThirdPartyLiveChatWebhookChannel = 'conversations' | 'desk_rules';

/**
 * A rep reply that arrives this soon after the rep's side ended the chat is
 * still stored: a provider does not promise to deliver a closing reply before
 * the close that follows it.
 */
const LATE_REPLY_WINDOW_MS = 10 * 60_000;

/** A rep reply, as a provider's webhook reads it. */
type RepReply = Extract<ThirdPartyLiveChatWebhookEvent, { type: 'rep_replied' }>['message'];

/**
 * Whether a delivery carries the webhook secret stored on this source's
 * credential, checked by the source's provider in constant time. A source
 * whose kind has no third-party live chat provider accepts nothing.
 * @param orgId - The workspace, from the URL.
 * @param sourceSlug - The source, from the URL.
 * @param headers - The delivery's headers.
 */
export async function webhookSecretMatches(orgId: string, sourceSlug: string, headers: Headers): Promise<boolean> {
  const source = await thirdPartyLiveChatSourceBySlug(orgId, sourceSlug);
  if (!source) {
    return false;
  }
  return source.provider.webhookSecretMatches(await thirdPartyLiveChatCredentialFor(orgId, sourceSlug), headers);
}

/**
 * Apply every event in one delivery, in order. The body has been
 * authenticated by the caller. The delivery's chats are read in one query per
 * kind of reference (conversation ids, chat ids) first, so a large delivery
 * costs one write per event, not a read as well. A `ticket_replied` event is
 * no live chat's: it stores the hand-off ticket's replies in the conversation
 * that opened the ticket (`storeTicketReplies`), and counts as applied when it
 * stored any.
 * @param orgId - The workspace.
 * @param sourceSlug - The source the webhook belongs to.
 * @param body - The parsed delivery.
 * @param deps - Injected for tests.
 * @param channel - Which of the source's webhooks it came to.
 * @returns How many events the delivery carried, and how many changed a chat.
 */
export async function applyThirdPartyLiveChatWebhook(orgId: string, sourceSlug: string, body: unknown, deps: ThirdPartyLiveChatDeps = {}, channel: ThirdPartyLiveChatWebhookChannel = 'conversations'): Promise<{ events: number; applied: number }> {
  const source = await thirdPartyLiveChatSourceBySlug(orgId, sourceSlug);
  if (!source) {
    return { events: 0, applied: 0 };
  }
  const { events, received } = eventsOf(source.provider, body, channel);
  const byConversation = await newestChatsForConversations(orgId, sourceSlug, source.provider.kind, events);
  const byId = await chatsByIdFor(orgId, sourceSlug, source.provider.kind, events);
  let applied = 0;
  for (const event of events) {
    if (event.type === 'ticket_replied') {
      // Not a live chat: a hand-off ticket's replies go to the conversation that opened it.
      if (await storeTicketReplies(orgId, sourceSlug, event.ticketId, deps.zendesk) > 0) {
        applied += 1;
      }
      continue;
    }
    const chat = event.type === 'rep_resolved' ? byId.get(event.chatId) : byConversation.get(event.conversationId);
    if (await applyWebhookEvent(chat, event, deps)) {
      applied += 1;
    }
  }
  return { events: received, applied };
}

/**
 * A delivery's events, read by the provider's reader for the channel it came
 * to. A provider with no desk rules reads nothing from that channel.
 * @param provider - The source's provider.
 * @param body - The parsed delivery.
 * @param channel - Which webhook it came to.
 */
function eventsOf(provider: ThirdPartyLiveChatProvider, body: unknown, channel: ThirdPartyLiveChatWebhookChannel): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
  if (channel === 'conversations') {
    return provider.webhookEvents(body);
  }
  return provider.deskRuleEvents ? provider.deskRuleEvents(body) : { events: [], received: 0 };
}

/**
 * One event; true when it changed a chat. Whether the chat still takes it is
 * decided in the write, on the row as it is then, not on the row read before
 * the loop: an earlier event in the same delivery may have ended it.
 * @param chat - The chat the event names, or undefined when there is none.
 * @param event - The event; never a `ticket_replied`, which is not a chat's and would otherwise fall through to the last line and end it.
 * @param deps - Injected for tests.
 */
async function applyWebhookEvent(chat: ChatRow | undefined, event: Exclude<ThirdPartyLiveChatWebhookEvent, { type: 'ticket_replied' }>, deps: ThirdPartyLiveChatDeps): Promise<boolean> {
  if (!chat) {
    return false;
  }
  const now = nowOf(deps);
  if (event.type === 'rep_replied') {
    const stored = await recordRepReply(chat.id, event.message, now);
    if (stored && event.message.authorName === null) {
      // The app shows the rep's name from this; a desk that stops sending it should be seen, not just leave names blank.
      logger.warn('third-party live chat rep reply has no author name', { orgId: chat.orgId, chatId: chat.id, provider: chat.provider });
    }
    return stored;
  }
  if (event.type === 'rep_closed') {
    // `endChat` ends only a chat still open.
    return (await endChat(chat.id, 'rep', now, 'closed')) !== null;
  }
  // The desk resolved its case but still holds the conversation: the close
  // stays owed, for the sweep.
  return (await endChat(chat.id, 'rep', now)) !== null;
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
 * clock (which locks its row), then insert. On a chat already ended (a late
 * reply) `updated_at` stays put, so a close the chat still owes (a solved
 * ticket's) goes on the next sweep, not ten minutes later.
 * @param tx - The transaction.
 * @param chatId - The chat.
 * @param reply - The rep's reply.
 * @param now - The time to stamp.
 */
async function storeRepReply(tx: DbTransaction, chatId: number, reply: RepReply, now: Date): Promise<boolean> {
  const received = receivedAt(reply, now);
  const receivedIso = received.toISOString();
  const [chat] = await tx.update(thirdPartyLiveChatSchema)
    .set({
      state: sql`case when ${thirdPartyLiveChatSchema.state} = 'waiting' then 'connected' else ${thirdPartyLiveChatSchema.state} end`,
      firstRepReplyAt: sql`coalesce(${thirdPartyLiveChatSchema.firstRepReplyAt}, ${receivedIso}::timestamp)`,
      lastActivityAt: sql`greatest(${thirdPartyLiveChatSchema.lastActivityAt}, ${receivedIso}::timestamp)`,
      updatedAt: updatedAtWhileOpen(now),
    })
    .where(and(eq(thirdPartyLiveChatSchema.id, chatId), takesRepReplies(now)))
    .returning({ id: thirdPartyLiveChatSchema.id });
  if (!chat) {
    return false;
  }
  const inserted = await tx.insert(thirdPartyLiveChatMessageSchema).values({
    chatId,
    direction: 'rep',
    body: reply.text,
    status: 'received',
    providerMessageId: reply.id,
    authorName: reply.authorName,
    createdAt: received,
  }).onConflictDoNothing().returning({ id: thirdPartyLiveChatMessageSchema.id });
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
    inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES]),
    and(eq(thirdPartyLiveChatSchema.state, 'ended'), eq(thirdPartyLiveChatSchema.endedReason, 'rep'), gt(thirdPartyLiveChatSchema.endedAt, new Date(now.getTime() - LATE_REPLY_WINDOW_MS))),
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
async function newestChatsForConversations(orgId: string, sourceSlug: string, provider: string, events: ThirdPartyLiveChatWebhookEvent[]): Promise<Map<string, ChatRow>> {
  const chats = new Map<string, ChatRow>();
  const conversationIds = [...new Set(conversationIdsOf(events))];
  if (conversationIds.length === 0) {
    return chats;
  }
  const rows = await db.select().from(thirdPartyLiveChatSchema).where(and(
    inArray(thirdPartyLiveChatSchema.providerConversationId, conversationIds),
    eq(thirdPartyLiveChatSchema.orgId, orgId),
    eq(thirdPartyLiveChatSchema.sourceSlug, sourceSlug),
    eq(thirdPartyLiveChatSchema.provider, provider),
  )).orderBy(asc(thirdPartyLiveChatSchema.id));
  for (const row of rows) {
    // Oldest first, so a later chat on the same conversation replaces an earlier one.
    if (row.providerConversationId) {
      chats.set(row.providerConversationId, row);
    }
  }
  return chats;
}

/**
 * The chats the `rep_resolved` events name by our id, within one workspace,
 * source and provider, so a desk can never end a chat of another workspace or
 * desk by naming its id. An id past any a chat can have names nothing. One
 * query for the whole delivery.
 * @param orgId - The workspace.
 * @param sourceSlug - The source.
 * @param provider - The provider kind.
 * @param events - The delivery's events.
 */
async function chatsByIdFor(orgId: string, sourceSlug: string, provider: string, events: ThirdPartyLiveChatWebhookEvent[]): Promise<Map<number, ChatRow>> {
  const chats = new Map<number, ChatRow>();
  const chatIds = [...new Set(chatIdsOf(events))];
  if (chatIds.length === 0) {
    return chats;
  }
  const rows = await db.select().from(thirdPartyLiveChatSchema).where(and(
    inArray(thirdPartyLiveChatSchema.id, chatIds),
    eq(thirdPartyLiveChatSchema.orgId, orgId),
    eq(thirdPartyLiveChatSchema.sourceSlug, sourceSlug),
    eq(thirdPartyLiveChatSchema.provider, provider),
  ));
  for (const row of rows) {
    chats.set(row.id, row);
  }
  return chats;
}

/**
 * The conversation ids the events name.
 * @param events - The events.
 */
function conversationIdsOf(events: ThirdPartyLiveChatWebhookEvent[]): string[] {
  const ids: string[] = [];
  for (const event of events) {
    if (event.type === 'rep_replied' || event.type === 'rep_closed') {
      ids.push(event.conversationId);
    }
  }
  return ids;
}

/**
 * The chat ids the events name, only those a chat can have.
 * @param events - The events.
 */
function chatIdsOf(events: ThirdPartyLiveChatWebhookEvent[]): number[] {
  const ids: number[] = [];
  for (const event of events) {
    if (event.type === 'rep_resolved' && Number.isSafeInteger(event.chatId) && event.chatId > 0 && event.chatId <= MAX_THIRD_PARTY_LIVE_CHAT_ID) {
      ids.push(event.chatId);
    }
  }
  return ids;
}
