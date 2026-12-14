import { handleThirdPartyLiveChatDelivery } from '../handleDelivery';

/**
 * POST /api/webhooks/live-chat/<project>/<source>/desk-rules — a delivery from
 * one of the support desk's own business rules, for a rep finishing a chat in
 * a way the provider's conversation webhook never reports
 * (`services/thirdPartyLiveChat/webhook.ts`, the provider's `deskRuleEvents`).
 *
 * For Zendesk: a rep who solves the ticket leaves Agent Workspace holding the
 * conversation, with no `switchboard:releaseControl` (AG-3688 spike, 10 Dec
 * 2026), so the chat would stay open. A Zendesk Support trigger (ticket status
 * changed to Solved, tags contain `vocion_live_chat`) calls a Support webhook
 * pointed here, with the body
 * `{ "ticketId": "{{ticket.id}}", "tags": "{{ticket.tags}}" }`. Every chat
 * named by a `vocion_chat_<id>` tag (put on the ticket when the chat was handed
 * to Agent Workspace) ends as `rep`, and the third-party live chat sweep closes its
 * conversation on its next run, so this answers without calling Zendesk. The
 * Support webhook authenticates with an API key, header `X-API-Key`, holding
 * the same secret as the Conversations webhook (Zendesk's Webhooks API,
 * `authentication` type `api_key`,
 * developer.zendesk.com/api-reference/webhooks/webhooks-api/webhooks/).
 *
 * Checks, limits and answers are the conversation webhook's
 * (`../handleDelivery.ts`). A provider with no desk rules applies nothing.
 * @param request - The delivery.
 * @param ctx - The route.
 * @param ctx.params - The workspace and the source.
 */
export async function POST(request: Request, ctx: { params: Promise<{ project: string; source: string }> }) {
  return handleThirdPartyLiveChatDelivery(request, ctx, 'desk_rules');
}
