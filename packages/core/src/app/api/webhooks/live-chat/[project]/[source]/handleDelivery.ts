/**
 * What both of a third-party live chat source's webhooks do with a delivery, so the two
 * routes cannot drift: `route.ts` (the provider's conversation webhook) and
 * `desk-rules/route.ts` (the desk's own business rules, like a Zendesk Support
 * trigger on a solved ticket). Both take the same secret, checked by the
 * source's provider, and differ only in which of the provider's readers reads
 * the body (`services/thirdPartyLiveChat/webhook.ts`, `ThirdPartyLiveChatWebhookChannel`).
 *
 * Each address is held to the `/api/v1` per-address limit before anything is
 * read, because checking the secret decrypts a credential. A 5xx says the
 * delivery was not applied. Zendesk did not deliver a Conversations webhook
 * delivery again in the AG-3688 spike, so one answered 5xx is lost; a Support
 * webhook (the desk-rules one) is retried up to three times on some answers
 * (support.zendesk.com/hc/en-us/articles/4408839108378), and a repeat ends
 * nothing twice.
 */
import type { ThirdPartyLiveChatWebhookChannel } from '@/services/thirdPartyLiveChat/webhook';
import { Buffer } from 'node:buffer';
import { NextResponse } from 'next/server';
import { clientIp } from '@/libs/http/clientIp';
import { logger } from '@/libs/Logger';
import { hit, RATE_LIMITS, tooManyRequests } from '@/libs/rateLimit';
import { thirdPartyLiveChatLogDetail } from '@/services/thirdPartyLiveChat/chats';
import { applyThirdPartyLiveChatWebhook, webhookSecretMatches } from '@/services/thirdPartyLiveChat/webhook';

/** The largest delivery read. A provider batches events, but a batch of chat messages is far below this. */
const MAX_BODY_BYTES = 1_000_000;
/**
 * A delivery carrying more events than this is logged with its size. No
 * provider documents a maximum (Zendesk does not), so every event is applied,
 * and the log shows how large deliveries really get.
 */
const LARGE_DELIVERY_EVENTS = 100;
/** The URL's ids are a stranger's input until the secret checks out, so a log line keeps only this much of each. */
const MAX_LOGGED_ID_CHARS = 64;

/**
 * Check, read and apply one delivery to a third-party live chat webhook.
 * @param request - The delivery.
 * @param ctx - The route.
 * @param ctx.params - The workspace and the source.
 * @param channel - Which of the source's webhooks it came to.
 */
export async function handleThirdPartyLiveChatDelivery(request: Request, ctx: { params: Promise<{ project: string; source: string }> }, channel: ThirdPartyLiveChatWebhookChannel): Promise<Response> {
  const { project, source } = await ctx.params;
  const fromIp = await hit(RATE_LIMITS.apiPerIp, clientIp(request.headers));
  if (!fromIp.allowed) {
    return tooManyRequests(fromIp);
  }
  const logged = { orgId: project.slice(0, MAX_LOGGED_ID_CHARS), sourceSlug: source.slice(0, MAX_LOGGED_ID_CHARS), channel };
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'too large' }, { status: 413 });
  }
  let verified: boolean;
  try {
    verified = await webhookSecretMatches(project, source, request.headers);
  } catch (err) {
    logger.error('third-party live chat webhook could not be checked', { ...logged, error: thirdPartyLiveChatLogDetail(err) });
    return NextResponse.json({ error: 'try again' }, { status: 503 });
  }
  if (!verified) {
    // One answer for every way it can be wrong, so the address tells a stranger nothing.
    logger.warn('third-party live chat webhook refused', logged);
    return NextResponse.json({ error: 'not accepted' }, { status: 401 });
  }
  const text = await request.text();
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'too large' }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: 'not JSON' }, { status: 400 });
  }
  try {
    const result = await applyThirdPartyLiveChatWebhook(project, source, body, {}, channel);
    if (result.events > LARGE_DELIVERY_EVENTS) {
      logger.info('third-party live chat webhook: large delivery', { ...logged, events: result.events, applied: result.applied, bytes });
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    logger.error('third-party live chat webhook failed', { ...logged, error: thirdPartyLiveChatLogDetail(err) });
    return NextResponse.json({ error: 'try again' }, { status: 503 });
  }
}
