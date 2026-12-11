import { handleThirdPartyLiveChatDelivery } from './handleDelivery';

/**
 * POST /api/webhooks/live-chat/<project>/<source> — a third-party live chat provider's
 * webhook for one workspace's source (`services/thirdPartyLiveChat/webhook.ts`). The
 * source's provider (`libs/thirdPartyLiveChat/registry.ts`) checks the secret and reads
 * the events, so a source whose kind has no third-party live chat provider refuses every
 * delivery. For Zendesk, an admin points the Conversations API webhook here
 * with the `conversation:message` and `switchboard:releaseControl` triggers,
 * and saves the secret Zendesk shows on the source's Zendesk credential as the
 * Conversations webhook secret; Zendesk sends it as `X-API-Key` on every
 * delivery (developer.zendesk.com/api-reference/conversations/, Webhooks), and
 * it is compared in constant time.
 *
 * Every event in a delivery is applied. Rep replies are stored once however
 * often they are delivered, so a 2xx is safe to answer to a repeat. The
 * checks, limits and answers are shared with the desk-rules webhook
 * (`./handleDelivery.ts`).
 * @param request - The delivery.
 * @param ctx - The route.
 * @param ctx.params - The workspace and the source.
 */
export async function POST(request: Request, ctx: { params: Promise<{ project: string; source: string }> }) {
  return handleThirdPartyLiveChatDelivery(request, ctx, 'conversations');
}
