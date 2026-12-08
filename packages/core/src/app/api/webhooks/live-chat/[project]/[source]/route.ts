import { NextResponse } from 'next/server';
import { clientIp } from '@/libs/http/clientIp';
import { logger } from '@/libs/Logger';
import { hit, RATE_LIMITS, tooManyRequests } from '@/libs/rateLimit';
import { applyLiveChatWebhook, liveChatLogDetail, webhookSecretMatches } from '@/services/liveChat/liveChat';

/** The largest delivery read. Zendesk batches events, but a batch of chat messages is far below this. */
const MAX_BODY_BYTES = 1_000_000;
/** The URL's ids are a stranger's input until the secret checks out, so a log line keeps only this much of each. */
const MAX_LOGGED_ID_CHARS = 64;

/**
 * POST /api/webhooks/live-chat/<project>/<source> — Zendesk's Conversations API
 * webhook for one workspace's zendesk source (`services/liveChat/liveChat.ts`).
 * A Zendesk admin points the webhook here with the `conversation:message` and
 * `switchboard:releaseControl` triggers, and saves the secret Zendesk shows on
 * the source's Zendesk credential as the Conversations webhook secret. Zendesk
 * sends that secret as `X-API-Key` on every delivery
 * (developer.zendesk.com/api-reference/conversations/, Webhooks); it is
 * compared in constant time.
 *
 * Rep replies are stored once however often Zendesk delivers them, so a 2xx is
 * safe to answer to a repeat. A 5xx asks Zendesk to deliver again. Each
 * address is held to the `/api/v1` per-address limit before anything is read,
 * because checking the secret decrypts a credential.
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
    verified = await webhookSecretMatches(project, source, request.headers.get('x-api-key'));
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
  if (text.length > MAX_BODY_BYTES) {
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
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    logger.error('live chat webhook failed', { ...logged, error: liveChatLogDetail(err) });
    return NextResponse.json({ error: 'try again' }, { status: 503 });
  }
}
