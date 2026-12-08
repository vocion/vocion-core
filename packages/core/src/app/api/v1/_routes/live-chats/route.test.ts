/**
 * Live chat over HTTP, end to end: an app starts a chat for its end user, a
 * rep's reply arrives on the signed webhook, the app polls and sees it, sends
 * a message, and ends the chat. PGlite; the bearer token is stubbed at the
 * door and Zendesk is a fake behind `fetch`. Fixtures are fictional.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeZendesk } from '@/libs/zendesk/fakeZendesk';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));

vi.mock('@/libs/rateLimit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/rateLimit')>();
  return { ...actual, hit: vi.fn(actual.hit) };
});

const credentialBags = new Map<string, Record<string, unknown>>();
vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  return { ...actual, getCredentialsForSource: vi.fn(async (orgId: string, slug: string) => credentialBags.get(`${orgId}/${slug}`)) };
});

const { db } = await import('@/libs/DB');
const { knowledgeSourceSchema, liveChatSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { eq } = await import('drizzle-orm');
const { POST: START } = await import('./route');
const { GET: READ } = await import('./[id]/route');
const { POST: SEND } = await import('./[id]/messages/route');
const { POST: END } = await import('./[id]/end/route');
const { POST: WEBHOOK } = await import('../../../webhooks/live-chat/[project]/[source]/route');
const { hit } = await import('@/libs/rateLimit');
const { logger } = await import('@/libs/Logger');

const APP = '/sc/v2/apps/app_0001';
const WEBHOOK_SECRET = 'fixture-webhook-secret-0010';
const CALLER = { id: 'golfer-11', name: 'Robin Example' };
let orgCount = 0;
let fake: FakeZendesk;

/**
 * A workspace no other test has used, live chat on, and the token stubbed to it.
 */
async function workspace(): Promise<string> {
  orgCount += 1;
  const orgId = `org_live_chat_http_${orgCount}`;
  await db.insert(knowledgeSourceSchema).values({ orgId, slug: 'zendesk', kind: 'zendesk', configJson: { liveChat: { enabled: true } } });
  credentialBags.set(`${orgId}/zendesk`, {
    subdomain: 'acme',
    conversationsAppId: 'app_0001',
    conversationsKeyId: 'key_0001',
    conversationsKeySecret: 'fixture-key-secret-0010',
    conversationsWebhookSecret: WEBHOOK_SECRET,
  });
  vi.mocked(authenticateBearer).mockResolvedValue({ orgId, tokenId: 't1', principal: { kind: 'user', id: 'token:t1', role: 'owner', scope: { orgId }, grants: ['*'] } } as never);
  return orgId;
}

/**
 * An authenticated request to the v1 API.
 * @param method - The method.
 * @param path - The path and query.
 * @param body - The JSON body, if any.
 */
function api(method: string, path: string, body?: unknown): Request {
  return new Request(`https://vocion.test${path}`, {
    method,
    headers: { 'authorization': 'Bearer vcn_live_fake_token', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Route params as Next hands them over.
 * @param params - The values.
 */
function params<T>(params: T) {
  return { params: Promise.resolve(params) };
}

/**
 * A webhook delivery carrying one rep reply.
 * @param secret - What to send as X-API-Key.
 * @param text - The rep's words.
 */
function repDelivery(secret: string, text: string): Request {
  return new Request('https://vocion.test/api/webhooks/live-chat/x/zendesk', {
    method: 'POST',
    headers: { 'x-api-key': secret, 'content-type': 'application/json' },
    body: JSON.stringify({
      app: { id: 'app_0001' },
      events: [{ id: 'evt_1', type: 'conversation:message', payload: { conversation: { id: 'conv_1' }, message: { id: 'zd_rep_1', author: { type: 'business' }, source: { type: 'zd:agentWorkspace' }, content: { type: 'text', text } } } }],
    }),
  });
}

beforeEach(() => {
  vi.mocked(clerkAuth).mockResolvedValue({ userId: null, orgId: null } as never);
  fake = new FakeZendesk({
    [`${APP}/users`]: [{ status: 201, body: { user: { id: 'user_1' } } }],
    [`${APP}/conversations`]: [{ status: 201, body: { conversation: { id: 'conv_1' } } }],
    [`${APP}/conversations/conv_1/passControl`]: [{ status: 200, body: {} }],
    [`${APP}/conversations/conv_1/messages`]: [{ status: 201, body: { messages: [{ id: 'zd_msg_1' }] } }, { status: 201, body: { messages: [{ id: 'zd_msg_2' }] } }],
    [`${APP}/conversations/conv_1/releaseControl`]: [{ status: 200, body: {} }],
  });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => fake.send(url, init));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('/api/v1/live-chats', () => {
  it('starts a chat, shows the rep\'s webhook reply on the next poll, sends a message, and ends it', async () => {
    const orgId = await workspace();

    const started = await START(api('POST', '/api/v1/live-chats', { caller: CALLER, idempotencyKey: 'tap-1', message: 'Need help with my booking' }));
    const { chat } = await started.json();

    expect(started.status).toBe(201);
    expect(chat).toMatchObject({ state: 'waiting', messages: [{ direction: 'user', status: 'sent' }] });

    const refused = await WEBHOOK(repDelivery('not-the-secret', 'ignored'), params({ project: orgId, source: 'zendesk' }));
    const accepted = await WEBHOOK(repDelivery(WEBHOOK_SECRET, 'Hi Robin, I can help'), params({ project: orgId, source: 'zendesk' }));

    expect([refused.status, accepted.status]).toEqual([401, 200]);

    const polled = await READ(api('GET', `/api/v1/live-chats/${chat.chatId}?callerId=${CALLER.id}&after=${chat.cursor}`), params({ id: String(chat.chatId) }));

    expect((await polled.json()).chat).toMatchObject({ state: 'connected', messages: [{ direction: 'rep', body: 'Hi Robin, I can help' }] });

    const sent = await SEND(api('POST', `/api/v1/live-chats/${chat.chatId}/messages`, { callerId: CALLER.id, text: 'Thanks' }), params({ id: String(chat.chatId) }));

    expect(sent.status).toBe(201);

    const ended = await END(api('POST', `/api/v1/live-chats/${chat.chatId}/end`, { callerId: CALLER.id }), params({ id: String(chat.chatId) }));

    expect((await ended.json()).chat).toMatchObject({ state: 'ended', endedReason: 'user' });
    expect(await db.select({ state: liveChatSchema.state, closed: liveChatSchema.providerClosedAt, outcome: liveChatSchema.providerCloseOutcome }).from(liveChatSchema).where(eq(liveChatSchema.id, chat.chatId))).toEqual([{ state: 'ended', closed: expect.any(Date), outcome: 'closed' }]);
  });

  it('answers a second tap with the open chat and 200, not a new one', async () => {
    await workspace();
    const first = await START(api('POST', '/api/v1/live-chats', { caller: CALLER, idempotencyKey: 'tap-1' }));
    const second = await START(api('POST', '/api/v1/live-chats', { caller: CALLER, idempotencyKey: 'tap-2' }));

    expect([first.status, second.status]).toEqual([201, 200]);
    expect((await second.json()).chat.chatId).toBe((await first.json()).chat.chatId);
  });

  it('refuses a start without a caller, a read without callerId, a cursor past the largest message id, and a limit of 0', async () => {
    await workspace();
    const noCaller = await START(api('POST', '/api/v1/live-chats', { idempotencyKey: 'tap-1' }));
    const noCallerId = await READ(api('GET', '/api/v1/live-chats/1'), params({ id: '1' }));
    const hugeCursor = await READ(api('GET', `/api/v1/live-chats/1?callerId=${CALLER.id}&after=2147483648`), params({ id: '1' }));
    const noMessages = await READ(api('GET', `/api/v1/live-chats/1?callerId=${CALLER.id}&limit=0`), params({ id: '1' }));

    expect([noCaller.status, noCallerId.status, hugeCursor.status, noMessages.status]).toEqual([400, 400, 400, 400]);
  });

  it('turns away a webhook delivery over the size limit, and an address over the rate limit, before checking the secret', async () => {
    const orgId = await workspace();
    const oversized = new Request('https://vocion.test/api/webhooks/live-chat/x/zendesk', { method: 'POST', headers: { 'x-api-key': WEBHOOK_SECRET, 'content-length': '1000001' }, body: '{}' });
    const tooLarge = await WEBHOOK(oversized, params({ project: orgId, source: 'zendesk' }));
    vi.mocked(hit).mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 30 });
    const limited = await WEBHOOK(repDelivery(WEBHOOK_SECRET, 'Hi'), params({ project: orgId, source: 'zendesk' }));

    expect([tooLarge.status, limited.status]).toEqual([413, 429]);
    expect(await db.select().from(liveChatSchema).where(eq(liveChatSchema.orgId, orgId))).toHaveLength(0);
  });

  it('logs at most 64 characters of a refused delivery\'s workspace and source ids', async () => {
    const warn = vi.spyOn(logger, 'warn');

    await WEBHOOK(repDelivery('not-the-secret', 'x'), params({ project: 'p'.repeat(500), source: 's'.repeat(500) }));

    expect(warn).toHaveBeenCalledWith('live chat webhook refused', { orgId: 'p'.repeat(64), sourceSlug: 's'.repeat(64) });

    warn.mockRestore();
  });

  it('refuses an empty message and one over 4000 characters, and answers 409 on an ended chat and 502 when the support desk does not take one', async () => {
    const orgId = await workspace();
    const { chat } = await (await START(api('POST', '/api/v1/live-chats', { caller: CALLER, idempotencyKey: 'tap-1' }))).json();
    const send = (text: string) => SEND(api('POST', `/api/v1/live-chats/${chat.chatId}/messages`, { callerId: CALLER.id, text }), params({ id: String(chat.chatId) }));

    const empty = await send('');
    const tooLong = await send('x'.repeat(4001));
    const longest = await send('x'.repeat(4000));
    fake = new FakeZendesk({ [`${APP}/conversations/conv_1/messages`]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Locked' }] } }], [`${APP}/conversations/conv_1/releaseControl`]: [{ status: 200, body: {} }] });
    const refused = await send('Hello');
    await END(api('POST', `/api/v1/live-chats/${chat.chatId}/end`, { callerId: CALLER.id }), params({ id: String(chat.chatId) }));
    const closed = await send('Hello?');

    expect([empty.status, tooLong.status, longest.status, refused.status, closed.status]).toEqual([400, 400, 201, 502, 409]);
    expect(await refused.json()).toMatchObject({ error: { code: 'MESSAGE_NOT_SENT', details: { message: { status: 'failed', error: 'The support desk did not take this message. Try sending it again.' } } } });
    expect(await db.select().from(liveChatSchema).where(eq(liveChatSchema.orgId, orgId))).toHaveLength(1);
  });

  it('answers 401 to a delivery for a source whose kind has no live chat, even one holding a matching secret', async () => {
    const orgId = await workspace();
    await db.insert(knowledgeSourceSchema).values({ orgId, slug: 'site', kind: 'web', configJson: { liveChat: { enabled: true } } });
    credentialBags.set(`${orgId}/site`, { conversationsWebhookSecret: WEBHOOK_SECRET });

    const answer = await WEBHOOK(repDelivery(WEBHOOK_SECRET, 'Hi'), params({ project: orgId, source: 'site' }));

    expect(answer.status).toBe(401);
  });

  it('applies every event of a delivery past 100, the last included, and logs its size', async () => {
    const orgId = await workspace();
    const { chat } = await (await START(api('POST', '/api/v1/live-chats', { caller: CALLER, idempotencyKey: 'tap-1' }))).json();
    const others = Array.from({ length: 119 }, (_, n) => ({ type: 'switchboard:releaseControl', payload: { conversation: { id: `conv_other_${n}` } } }));
    const reply = JSON.parse(await repDelivery(WEBHOOK_SECRET, 'Last one in').text()).events[0];
    const large = new Request('https://vocion.test/api/webhooks/live-chat/x/zendesk', { method: 'POST', headers: { 'x-api-key': WEBHOOK_SECRET }, body: JSON.stringify({ events: [...others, reply] }) });
    const info = vi.spyOn(logger, 'info');

    const answer = await WEBHOOK(large, params({ project: orgId, source: 'zendesk' }));
    const read = await (await READ(api('GET', `/api/v1/live-chats/${chat.chatId}?callerId=${CALLER.id}`), params({ id: String(chat.chatId) }))).json();

    expect(await answer.json()).toEqual({ ok: true, events: 120, applied: 1 });
    expect(read.chat.messages.map((m: { body: string }) => m.body)).toContain('Last one in');
    expect(info).toHaveBeenCalledWith('live chat webhook: large delivery', expect.objectContaining({ orgId, events: 120, applied: 1 }));

    info.mockRestore();
  });

  it('answers 400 to a webhook delivery that is not JSON', async () => {
    const orgId = await workspace();
    const notJson = new Request('https://vocion.test/api/webhooks/live-chat/x/zendesk', { method: 'POST', headers: { 'x-api-key': WEBHOOK_SECRET }, body: '{not json' });

    const answer = await WEBHOOK(notJson, params({ project: orgId, source: 'zendesk' }));

    expect(answer.status).toBe(400);
  });

  it('measures a delivery that declares no size in bytes, not characters: 1.2 MB of two-byte letters is refused, 0.8 MB is taken', async () => {
    const orgId = await workspace();
    const overLimit = new Request('https://vocion.test/api/webhooks/live-chat/x/zendesk', { method: 'POST', headers: { 'x-api-key': WEBHOOK_SECRET }, body: JSON.stringify({ pad: 'é'.repeat(600_000) }) });
    const underLimit = new Request('https://vocion.test/api/webhooks/live-chat/x/zendesk', { method: 'POST', headers: { 'x-api-key': WEBHOOK_SECRET }, body: JSON.stringify({ pad: 'é'.repeat(400_000) }) });

    const refused = await WEBHOOK(overLimit, params({ project: orgId, source: 'zendesk' }));
    const taken = await WEBHOOK(underLimit, params({ project: orgId, source: 'zendesk' }));

    expect([overLimit.headers.get('content-length'), refused.status, taken.status]).toEqual([null, 413, 200]);
  });

  it('answers 404 to a chat read with another person\'s callerId', async () => {
    await workspace();
    const { chat } = await (await START(api('POST', '/api/v1/live-chats', { caller: CALLER, idempotencyKey: 'tap-1' }))).json();

    const read = await READ(api('GET', `/api/v1/live-chats/${chat.chatId}?callerId=golfer-12`), params({ id: String(chat.chatId) }));

    expect(read.status).toBe(404);
  });
});
