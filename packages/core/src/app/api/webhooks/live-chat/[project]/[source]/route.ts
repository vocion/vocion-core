import { Buffer } from 'node:buffer';
import { NextResponse } from 'next/server';
import { clientIp } from '@/libs/http/clientIp';
import { logger } from '@/libs/Logger';
import { hit, RATE_LIMITS, tooManyRequests } from '@/libs/rateLimit';
import { liveChatLogDetail } from '@/services/liveChat/chats';
import { applyLiveChatWebhook, webhookSecretMatches } from '@/services/liveChat/webhook';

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
 * POST /api/webhooks/live-chat/<project>/<source> — a live chat provider's
 * webhook for one workspace's source (`services/liveChat/webhook.ts`). The
 * source's provider (`libs/liveChat/registry.ts`) checks the secret and reads
 * the events, so a source whose kind has no live chat provider refuses every
 * delivery. For Zendesk, an admin points the Conversations API webhook here
 * with the `conversation:message` and `switchboard:releaseControl` triggers,
 * and saves the secret Zendesk shows on the source's Zendesk credential as the
 * Conversations webhook secret; Zendesk sends it as `X-API-Key` on every
 * delivery (developer.zendesk.com/api-reference/conversations/, Webhooks), and
 * it is compared in constant time.
 *
 * Every event in a delivery is applied. Rep replies are stored once however
 * often they are delivered, so a 2xx is safe to answer to a repeat. A 5xx says
 * the delivery was not applied; whether Zendesk then delivers it again is not
 * verified yet (`docs/design/live-chat.md`, "Not verified yet"). Each address
 * is held to the `/api/v1` per-address limit before anything is read, because
 * checking the secret decrypts a credential.
 * @param request - The delivery.
 * @param ctx - The route.
 * @param ctx.params - The workspace and the source.
 */
export async function POST(request: Request, ctx: { params: Promise<{ project: string; source: string }> }) {
  const { project, source } = await ctx.params;
  const fromIp = await hit(RATE_LIMITS.apiPerIp, clientIp(request.headers));
  if (!fromIp.allowed) {
    return tooManyRequests(fromIp);
  }
  const logged = { orgId: project.slice(0, MAX_LOGGED_ID_CHARS), sourceSlug: source.slice(0, MAX_LOGGED_ID_CHARS) };
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'too large' }, { status: 413 });
  }
  let verified: boolean;
  try {
    verified = await webhookSecretMatches(project, source, request.headers);
  } catch (err) {
    logger.error('live chat webhook could not be checked', { ...logged, error: liveChatLogDetail(err) });
    return NextResponse.json({ error: 'try again' }, { status: 503 });
  }
  if (!verified) {
    // One answer for every way it can be wrong, so the address tells a stranger nothing.
    logger.warn('live chat webhook refused', logged);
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
    const result = await applyLiveChatWebhook(project, source, body);
    if (result.events > LARGE_DELIVERY_EVENTS) {
      logger.info('live chat webhook: large delivery', { ...logged, events: result.events, applied: result.applied, bytes });
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    logger.error('live chat webhook failed', { ...logged, error: liveChatLogDetail(err) });
    return NextResponse.json({ error: 'try again' }, { status: 503 });
  }
}
