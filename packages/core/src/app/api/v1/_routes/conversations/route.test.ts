/**
 * `GET /api/v1/conversations?endUserId=` — one end user's conversations over
 * HTTP: the token's workspace only, the `read_conversations` check, query
 * validation, and paging by `nextCursor`. PGlite; the bearer token is stubbed
 * at the door. Fixtures are fictional.
 */
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));

const { db } = await import('@/libs/DB');
const { sql } = await import('drizzle-orm');
const { conversationSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { GET } = await import('./route');

const mockBearer = vi.mocked(authenticateBearer);
const mockSession = vi.mocked(clerkAuth);

let orgCount = 0;

/** A workspace no other test in this file has used. */
function freshOrg(): string {
  orgCount += 1;
  return `org_end_user_conversations_route_${orgCount}`;
}

/**
 * A real cursor with 60 dots in it. Node's base64url decoder skips characters
 * outside the alphabet, so this decodes to the same cursor; only the check on
 * the encoded string (its alphabet and length) refuses it, which keeps one
 * spelling per cursor.
 */
function paddedCursor(): string {
  const real = Buffer.from('2026-12-01T10:00:00.000000_1').toString('base64url');
  return `${real.slice(0, 10)}${'.'.repeat(60)}${real.slice(10)}`;
}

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
 * The list, called with a bearer token.
 * @param query - The query string, without `?`.
 */
function list(query: string): Promise<Response> {
  return GET(new Request(`https://vocion.test/api/v1/conversations?${query}`, { headers: { authorization: 'Bearer vcn_live_fake_token' } }));
}

/**
 * Insert a conversation.
 * @param orgId - Its workspace.
 * @param endUserId - Who holds it, or null.
 * @param updatedAt - `updated_at`, as a timestamp literal.
 */
async function conversation(orgId: string, endUserId: string | null, updatedAt: string): Promise<number> {
  const [row] = await db.insert(conversationSchema).values({ orgId, agentSlug: 'revenue-lead', title: 'Tee time for Saturday', endUserId, updatedAt: sql`${updatedAt}::timestamp` } as never).returning({ id: conversationSchema.id });
  return row!.id;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ userId: null, orgId: null, accountId: null, projectId: null, role: null, has: () => false } as never);
});

describe('GET /api/v1/conversations', () => {
  it('401s a request with no credentials', async () => {
    const res = await GET(new Request('https://vocion.test/api/v1/conversations?endUserId=shopper-1'));

    expect(res.status).toBe(401);
  });

  it('403s a token that does not hold read_conversations', async () => {
    const orgId = freshOrg();
    await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    mockBearer.mockResolvedValue(tokenFor(orgId, ['draft']) as never);

    const res = await list('endUserId=shopper-1');

    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  it('reads an empty limit= or before= as left out, the way a form sends an unset field', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    mockBearer.mockResolvedValue(tokenFor(orgId) as never);

    const res = await list('endUserId=shopper-1&limit=&before=');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ conversations: [{ id }], nextCursor: null });
  });

  it('lets a token that holds read_conversations, and no other grant, read', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    mockBearer.mockResolvedValue(tokenFor(orgId, ['read_conversations']) as never);

    const res = await list('endUserId=shopper-1');

    expect(res.status).toBe(200);
    expect((await res.json()).conversations.map((row: { id: number }) => row.id)).toEqual([id]);
  });

  it.each([
    ['missing', 'limit=5'],
    ['blank once trimmed', 'endUserId=%20%20%20'],
    ['longer than ask_workspace allows', `endUserId=${'a'.repeat(201)}`],
    ['holding a NUL character, which Postgres text cannot hold', 'endUserId=shopper%001'],
  ])('400s an endUserId that is %s', async (_, query) => {
    mockBearer.mockResolvedValue(tokenFor(freshOrg()) as never);

    const res = await list(query);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('endUserId') });
  });

  it('reads an endUserId trimmed, at the longest ask_workspace allows', async () => {
    const orgId = freshOrg();
    const longest = 'a'.repeat(200);
    const id = await conversation(orgId, longest, '2026-12-01 10:00:00');
    mockBearer.mockResolvedValue(tokenFor(orgId) as never);

    const res = await list(`endUserId=%20${longest}%20`);

    expect(res.status).toBe(200);
    expect((await res.json()).conversations.map((row: { id: number }) => row.id)).toEqual([id]);
  });

  it.each([
    ['0', 'limit must be at least 1'],
    ['ten', 'limit must be a whole number'],
    ['-1', 'limit must be a whole number'],
    ['1234567890123456', 'limit must be a whole number'],
  ])('400s limit=%s', async (limit, message) => {
    mockBearer.mockResolvedValue(tokenFor(freshOrg()) as never);

    const res = await list(`endUserId=shopper-1&limit=${limit}`);

    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain(message);
  });

  it('gives at most 50 for a limit over the maximum, and the cursor to the rest', async () => {
    const orgId = freshOrg();
    for (let index = 0; index <= 50; index += 1) {
      await conversation(orgId, 'shopper-1', `2026-12-01 10:${String(index).padStart(2, '0')}:00`);
    }
    mockBearer.mockResolvedValue(tokenFor(orgId) as never);

    const body = await (await list('endUserId=shopper-1&limit=51')).json();

    expect(body.conversations).toHaveLength(50);
    expect(body.nextCursor).toEqual(expect.any(String));
  });

  it.each(['1000', '999999999999999'])('clamps limit=%s, a long but whole number, to 50 rather than refusing it', async (limit) => {
    const orgId = freshOrg();
    for (let index = 0; index <= 50; index += 1) {
      await conversation(orgId, 'shopper-1', `2026-12-01 10:${String(index).padStart(2, '0')}:00`);
    }
    mockBearer.mockResolvedValue(tokenFor(orgId) as never);

    const res = await list(`endUserId=shopper-1&limit=${limit}`);

    expect(res.status).toBe(200);
    expect((await res.json()).conversations).toHaveLength(50);
  });

  it.each([
    ['not a cursor at all', 'garbage!'],
    ['a cursor for a date that does not exist', Buffer.from('2026-02-30T10:00:00.000000_5').toString('base64url')],
    ['a cursor past the largest conversation id', Buffer.from('2026-12-01T10:00:00.000000_2147483648').toString('base64url')],
    ['a cursor in year 0, which Postgres refuses as out of range', Buffer.from('0000-01-01T00:00:00.000000_1').toString('base64url')],
    ['a real cursor padded past 80 characters with dots, which the base64 decoder skips', paddedCursor()],
  ])('400s a before that is %s', async (_, before) => {
    mockBearer.mockResolvedValue(tokenFor(freshOrg()) as never);

    const res = await list(`endUserId=shopper-1&before=${before}`);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('before') });
  });

  it('lists the token\'s workspace only, newest first, and pages to the end by nextCursor', async () => {
    const orgId = freshOrg();
    const older = await conversation(orgId, 'shopper-1', '2026-12-01 09:00:00');
    const newer = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    await conversation(freshOrg(), 'shopper-1', '2026-12-01 11:00:00');
    mockBearer.mockResolvedValue(tokenFor(orgId) as never);

    const first = await (await list('endUserId=shopper-1&limit=1')).json();

    expect(first.conversations).toEqual([{ id: newer, title: 'Tee time for Saturday', messageCount: 0, createdAt: expect.stringMatching(/Z$/), updatedAt: '2026-12-01T10:00:00.000Z' }]);

    const second = await (await list(`endUserId=shopper-1&limit=1&before=${first.nextCursor}`)).json();

    expect(second).toEqual({ conversations: [expect.objectContaining({ id: older })], nextCursor: null });
  });

  it('answers an end user with no conversations with an empty list, not a 404', async () => {
    mockBearer.mockResolvedValue(tokenFor(freshOrg()) as never);

    const res = await list('endUserId=shopper-9');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ conversations: [], nextCursor: null });
  });
});
