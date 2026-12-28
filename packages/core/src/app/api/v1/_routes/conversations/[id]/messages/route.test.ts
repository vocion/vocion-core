/**
 * `GET /api/v1/conversations/:id/messages?endUserId=` — one end user's
 * conversation read back over HTTP: the same 404 for every conversation that
 * is not theirs, the `read_conversations` check, query validation, and each
 * message's shape with its cards. PGlite; the bearer token is stubbed at the
 * door. Fixtures are fictional.
 */
import type { ConversationRun } from '@/services/ConversationService';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));

const { db } = await import('@/libs/DB');
const { conversationMessageSchema, conversationSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { GET } = await import('./route');

const mockBearer = vi.mocked(authenticateBearer);
const mockSession = vi.mocked(clerkAuth);

const ORG = 'org_end_user_messages_route';

/**
 * A token for the workspace: one that holds every grant, or only the ones named.
 * @param orgId - The token's workspace.
 * @param grants - Its grants. With no `*` the principal's role is `specialist`,
 *   which holds no capability of its own, so the grants are all it has. A real
 *   token never gets here: `verifyToken` turns every stored role into admin or
 *   member, and both hold `*` (`services/authz.ts`), so this is the only way to
 *   prove the check is there.
 */
function tokenFor(orgId: string, grants: string[] = ['*']) {
  return { orgId, tokenId: 't1', principal: { kind: 'user' as const, id: 'token:t1', role: grants.includes('*') ? 'owner' as const : 'specialist' as const, scope: { orgId }, grants } };
}

/**
 * The read, called with a bearer token.
 * @param id - The conversation id, as it appears in the URL.
 * @param query - The query string, without `?`.
 */
function read(id: number | string, query: string): Promise<Response> {
  return GET(new Request(`https://vocion.test/api/v1/conversations/${id}/messages?${query}`, { headers: { authorization: 'Bearer vcn_live_fake_token' } }), { params: Promise.resolve({ id: String(id) }) });
}

/**
 * Insert a conversation.
 * @param orgId - Its workspace.
 * @param endUserId - Who holds it, or null.
 */
async function conversation(orgId: string, endUserId: string | null): Promise<number> {
  const [row] = await db.insert(conversationSchema).values({ orgId, agentSlug: 'revenue-lead', title: 'Tee time for Saturday', endUserId } as never).returning({ id: conversationSchema.id });
  return row!.id;
}

/**
 * Insert one message.
 * @param conversationId - Its conversation.
 * @param role - Who wrote it.
 * @param content - Its text.
 * @param runs - Its stored runs.
 * @param externalId
 */
async function message(conversationId: number, role: string, content: string, runs: ConversationRun[] | null = null, externalId: string | null = null): Promise<number> {
  const [row] = await db.insert(conversationMessageSchema).values({ conversationId, role, content, status: role === 'assistant' ? 'complete' : null, runsJson: runs, externalId } as never).returning({ id: conversationMessageSchema.id });
  return row!.id;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ userId: null, orgId: null, accountId: null, projectId: null, role: null, has: () => false } as never);
  mockBearer.mockResolvedValue(tokenFor(ORG) as never);
});

describe('GET /api/v1/conversations/:id/messages', () => {
  it('401s a request with no credentials', async () => {
    const id = await conversation(ORG, 'shopper-1');

    const res = await GET(new Request(`https://vocion.test/api/v1/conversations/${id}/messages?endUserId=shopper-1`), { params: Promise.resolve({ id: String(id) }) });

    expect(res.status).toBe(401);
  });

  it('403s a token that does not hold read_conversations', async () => {
    const id = await conversation(ORG, 'shopper-1');
    mockBearer.mockResolvedValue(tokenFor(ORG, ['draft']) as never);

    const res = await read(id, 'endUserId=shopper-1');

    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  it('lets a token that holds read_conversations, and no other grant, read', async () => {
    const id = await conversation(ORG, 'shopper-1');
    mockBearer.mockResolvedValue(tokenFor(ORG, ['read_conversations']) as never);

    expect((await read(id, 'endUserId=shopper-1')).status).toBe(200);
  });

  it('returns each message as { id, role, content, status, createdAt, cards, externalId, authorName }, with the end user\'s card in ask_workspace\'s shape and the app\'s id on the end user\'s message', async () => {
    const id = await conversation(ORG, 'shopper-1');
    const asked = await message(id, 'user', 'My cart will not charge', null, 'send-1');
    const answered = await message(id, 'assistant', 'I can open a ticket for that.', [
      { type: 'text', text: 'I can open a ticket for that.' },
      { type: 'tool', name: 'search_knowledge', input: { query: 'cart' }, output: 'two articles', state: 'done' },
      { type: 'card', id: 'card-1', endUser: true, label: 'Open a ticket', actionId: 'zendesk.create_ticket', actionLabel: 'Open ticket', input: { subject: 'Cart will not charge' }, rationale: 'The person asked for help.', state: 'proposed', confidence: 0.9, tappedBy: 'shopper-1' },
      { type: 'card', id: 'card-2', label: 'Refund the order', actionId: 'orders.refund', input: { orderId: 'ord-1' }, state: 'filed' },
      { type: 'data_card', id: 'card-3', card: 'invoice', data: { id: 'inv-1' } },
    ]);

    const res = await read(id, 'endUserId=shopper-1');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      messages: [
        { id: asked, role: 'user', content: 'My cart will not charge', status: null, createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/), cards: [], externalId: 'send-1', authorName: null },
        {
          id: answered,
          role: 'assistant',
          content: 'I can open a ticket for that.',
          status: 'complete',
          createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
          // The card ask_workspace returned live: no state, confidence or tappedBy, and no card filed to Review.
          cards: [{ id: 'card-1', kind: 'action', label: 'Open a ticket', actionId: 'zendesk.create_ticket', actionLabel: 'Open ticket', input: { subject: 'Cart will not charge' }, rationale: 'The person asked for help.' }, { id: 'card-3', kind: 'data', card: 'invoice', data: { id: 'inv-1' } }],
          externalId: null,
          authorName: null,
        },
      ],
      cursor: answered,
    });
  });

  it('answers missing, another workspace\'s, unheld and another end user\'s conversations with the same 404', async () => {
    const otherWorkspace = await conversation('org_end_user_messages_route_other', 'shopper-1');
    const unheld = await conversation(ORG, null);
    const anothers = await conversation(ORG, 'shopper-2');
    for (const id of [otherWorkspace, unheld, anothers]) {
      await message(id, 'user', 'Hello');
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (const id of [1_999_999_999, otherWorkspace, unheld, anothers, 99_999_999_999]) {
      const res = await read(id, 'endUserId=shopper-1');

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: 'CONVERSATION_NOT_FOUND', message: `No conversation ${id} in this workspace.`, details: null } });
    }

    warn.mockRestore();
  });

  it('reads only messages after the cursor', async () => {
    const id = await conversation(ORG, 'shopper-1');
    const first = await message(id, 'user', 'Book Saturday');
    const second = await message(id, 'assistant', 'Booked.');

    const body = await (await read(id, `endUserId=shopper-1&after=${first}`)).json();

    expect(body.messages.map((row: { id: number }) => row.id)).toEqual([second]);
    expect(body.cursor).toBe(second);
  });

  it('reads an empty after= or limit= as left out, the way a form sends an unset field', async () => {
    const id = await conversation(ORG, 'shopper-1');
    const first = await message(id, 'user', 'Book Saturday');
    const second = await message(id, 'assistant', 'Booked.');

    const res = await read(id, 'endUserId=shopper-1&after=&limit=');

    expect(res.status).toBe(200);
    expect((await res.json()).messages.map((row: { id: number }) => row.id)).toEqual([first, second]);
  });

  it.each([
    ['endUserId missing', 'limit=5', 'endUserId'],
    ['endUserId blank once trimmed', 'endUserId=%20', 'endUserId'],
    ['endUserId too long', `endUserId=${'a'.repeat(201)}`, 'endUserId'],
    ['endUserId holding a NUL character', 'endUserId=shopper%001', 'endUserId must not contain a NUL character'],
    ['after not a whole number', 'endUserId=shopper-1&after=last', 'after must be a whole number'],
    ['after past the largest message id', 'endUserId=shopper-1&after=2147483648', 'after must be at most 2147483647'],
    ['limit of 0', 'endUserId=shopper-1&limit=0', 'limit must be at least 1'],
  ])('400s %s', async (_, query, message) => {
    const id = await conversation(ORG, 'shopper-1');

    const res = await read(id, query);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(message) });
  });

  it('400s a conversation id that is not a whole number', async () => {
    expect((await read('12abc', 'endUserId=shopper-1')).status).toBe(400);
  });

  it('gives at most 200 for a limit over the maximum', async () => {
    const id = await conversation(ORG, 'shopper-1');
    await db.insert(conversationMessageSchema).values(Array.from({ length: 201 }, (_, index) => ({ conversationId: id, role: 'user', content: `Message ${index}` })));

    const body = await (await read(id, 'endUserId=shopper-1&limit=500')).json();

    expect(body.messages).toHaveLength(200);
  });
});
