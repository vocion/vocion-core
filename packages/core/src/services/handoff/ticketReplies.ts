/**
 * A support person's public reply on a hand-off ticket, shown in the chat
 * the ticket was opened from.
 *
 * When an agent hands a conversation to a person (`zendesk.create_ticket`),
 * the end user waits in the same chat, often with no email address on the
 * ticket, so a reply that only lives in Zendesk never reaches them. A Zendesk
 * trigger (ticket updated, public comment by an agent) posts the ticket id to
 * the source's desk-rules webhook (`services/thirdPartyLiveChat/webhook.ts`,
 * event `ticket_replied`), and this stores every public staff reply on that
 * ticket in the conversation as a `rep` row, each once.
 *
 * The shape, and what breaks if it is "simplified":
 * - The conversation is found from our own hand-off row
 *   (`conversationForTicket`), not from anything the ticket carries, so a
 *   ticket from another environment sharing the Zendesk account, or one no
 *   hand-off made, finds nothing and changes nothing.
 * - The replies are read from Zendesk, not from the trigger's body, so a
 *   reply's author role is Zendesk's word, and a delivery that was missed is
 *   made up by the next one: every delivery stores whatever is not stored yet.
 * - Each reply is keyed by its Zendesk comment id (`zendesk-comment-<id>`),
 *   so a retried or repeated delivery stores nothing twice
 *   (`appendRepReplies`).
 * - A `rep` row is never replayed to the model as the agent's words
 *   (`toHistoryTurns` skips it).
 */
import type { ZendeskDeps } from '@/libs/zendesk/client';
import { logger } from '@/libs/Logger';
import { zendeskCredentialsFrom } from '@/libs/zendesk/client';
import { ticketStaffReplies } from '@/libs/zendesk/ticketComments';
import { appendRepReplies } from '@/services/ConversationService';
import { getCredentialsForSource } from '@/services/SourceCredentialService';
import { conversationForTicket } from './ticketHandoff';

/**
 * The `external_id` a stored reply carries, from its Zendesk comment id.
 * @param commentId - Zendesk's id for the comment.
 */
export function repReplyExternalId(commentId: number): string {
  return `zendesk-comment-${commentId}`;
}

/**
 * Store the ticket's public staff replies in the conversation its hand-off
 * came from, each once. 0 when no hand-off in this workspace made the ticket,
 * or every reply is already stored.
 *
 * Throws when the source's Zendesk credential is missing or unusable, or
 * Zendesk fails: the delivery fails (503). Zendesk retries some failed webhook
 * requests; either way the next delivery for the ticket stores every reply not
 * stored yet, so a missed one is picked up then.
 * @param orgId - The workspace.
 * @param sourceSlug - The Zendesk source the webhook belongs to.
 * @param ticketId - The ticket a reply was written on.
 * @param deps - Injected for tests.
 * @returns How many replies this call stored.
 */
export async function storeTicketReplies(orgId: string, sourceSlug: string, ticketId: number, deps: ZendeskDeps = {}): Promise<number> {
  const conversationId = await conversationForTicket(orgId, sourceSlug, ticketId);
  if (conversationId === null) {
    return 0;
  }
  const parsed = zendeskCredentialsFrom(await getCredentialsForSource(orgId, sourceSlug, 'any') as Record<string, unknown> | undefined);
  if (!parsed.ok) {
    throw new Error(`Ticket ${ticketId}'s replies were not read: the ${sourceSlug} source's Zendesk credential is not usable (${parsed.message}).`);
  }
  const { replies, complete } = await ticketStaffReplies(parsed.credentials, ticketId, deps);
  if (!complete) {
    logger.warn('ticket replies: ticket has more comments than are read; only the newest were checked', { orgId, sourceSlug, ticketId, conversationId });
  }
  const stored = await appendRepReplies({
    orgId,
    conversationId,
    replies: replies.map(reply => ({
      externalId: repReplyExternalId(reply.commentId),
      text: reply.text,
      authorName: reply.authorName,
      createdAt: reply.createdAt ?? undefined,
    })),
  });
  if (stored > 0) {
    logger.info('ticket replies stored in the conversation', { orgId, sourceSlug, ticketId, conversationId, stored });
  }
  return stored;
}
