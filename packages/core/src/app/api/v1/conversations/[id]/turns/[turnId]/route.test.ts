/**
 * `GET /api/v1/conversations/:id/turns/:turnId` — one agent turn read back
 * from its rows, against PGlite. The cut-then-continued case runs through the
 * real `askWorkspace` (only the agent's run is scripted), so the reader is
 * proved against what the writer actually stores, not a copy of its format.
 * Fixtures are fictional.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));

const { db } = await import('@/libs/DB');
const { eq, sql } = await import('drizzle-orm');
const { agentSchema, conversationMessageSchema, conversationSchema, projectSchema, tenantAccountSchema, userSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { askWorkspace } = await import('@/services/chat/workspaceTurn');
const { failedAfterCut } = await import('@/services/chat/cutNotice');
const { GET } = await import('./route');

const mockBearer = vi.mocked(authenticateBearer);
const mockSession = vi.mocked(clerkAuth);
const ORG = 'proj-turn-read-northwind';
const OTHER_ORG = 'proj-turn-read-kestrel';
const PERSONAL = 'proj-turn-read-personal';
const OWNER = 'usr-turn-read-owner';

type Turn = { conversationId: number; turnId: number; status: string; reply: string };

function token(orgId: string) {
  return { orgId, tokenId: 't1', principal: { kind: 'user' as const, id: 'token:t1', role: 'owner' as const, scope: { orgId }, grants: ['*'] } };
}

function session(userId: string, orgId: string) {
  mockSession.mockResolvedValue({ userId, orgId, accountId: 'acct-turn-read', projectId: orgId, role: 'member', workspaceRole: 'member', has: () => true } as never);
}

function call(conversationId: number | string, turnId: number | string, bearer = true) {
  return GET(
    new Request(`https://vocion.test/api/v1/conversations/${conversationId}/turns/${turnId}`, bearer ? { headers: { authorization: 'Bearer vcn_live_fake_token' } } : {}),
    { params: Promise.resolve({ id: String(conversationId), turnId: String(turnId) }) },
  );
}

async function read(conversationId: number, turnId: number): Promise<Turn> {
  const res = await call(conversationId, turnId);

  expect(res.status).toBe(200);

  return await res.json() as Turn;
}

async function conversation(orgId = ORG): Promise<number> {
  const [row] = await db.insert(conversationSchema).values({ orgId, agentSlug: 'catalogue-lead', title: 'Categories', createdBy: 'token:t1' } as never).returning({ id: conversationSchema.id });
  return row!.id;
}

async function message(conversationId: number, values: { role?: string; content: string; status?: string | null; continues?: number; settled?: boolean; minutesAgo?: number }): Promise<number> {
  const [row] = await db.insert(conversationMessageSchema).values({
    conversationId,
    role: values.role ?? 'assistant',
    content: values.content,
    status: values.status ?? null,
    continuesMessageId: values.continues ?? null,
    settledAt: values.settled ? sql`now()` : null,
    // On the database's clock, as `created_at` is written.
    ...(values.minutesAgo !== undefined ? { createdAt: sql`now() - make_interval(mins => ${values.minutesAgo})` } : {}),
  } as never).returning({ id: conversationMessageSchema.id });
  return row!.id;
}

const NOTICE = '_(cut off at the 120-second limit for this surface; the rest of the answer lands in this conversation when the turn finishes.)_';

beforeEach(async () => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ userId: null, orgId: null, accountId: null, projectId: null, role: null, has: () => false } as never);
  mockBearer.mockResolvedValue(token(ORG) as never);
  await db.delete(conversationMessageSchema);
  await db.delete(conversationSchema);
  await db.delete(agentSchema);
  await db.delete(projectSchema);
  await db.delete(userSchema);
  await db.delete(tenantAccountSchema);
  await db.insert(tenantAccountSchema).values({ id: 'acct-turn-read', name: 'Northwind', slug: 'northwind-turn-read' });
  await db.insert(userSchema).values({ id: OWNER, email: 'owner@northwind.example', name: 'Alex Rivera' });
  await db.insert(projectSchema).values([
    { id: ORG, accountId: 'acct-turn-read', slug: 'catalogue', name: 'Catalogue', leadAgentSlug: 'catalogue-lead' },
    { id: OTHER_ORG, accountId: 'acct-turn-read', slug: 'kestrel', name: 'Kestrel' },
    { id: PERSONAL, accountId: 'acct-turn-read', slug: 'alex', name: 'Alex', kind: 'personal', ownerUserId: OWNER },
  ]);
  await db.insert(agentSchema).values({ orgId: ORG, slug: 'catalogue-lead', name: 'Catalogue lead', systemPrompt: 'You lead.' } as never);
});

describe('GET /api/v1/conversations/:id/turns/:turnId', () => {
  it('rejects a request with no credentials', async () => {
    expect((await call(1, 1, false)).status).toBe(401);
  });

  it('400s an id that is not a whole number', async () => {
    expect((await call('12abc', 1)).status).toBe(400);
    expect((await call(1, 'x')).status).toBe(400);
  });

  it('400s an id past what a row id can be, without sending it to the database, in a message that quotes none of it', async () => {
    const huge = '9'.repeat(1_000_000);
    for (const [conversationId, turnId] of [['2147483648', '1'], ['1', '2147483648'], [huge, '1'], ['1', '99999999999999999999']]) {
      const started = performance.now();
      const res = await call(conversationId!, turnId!);

      expect(res.status).toBe(400);
      expect(performance.now() - started).toBeLessThan(100);

      const { error } = await res.json() as { error: { code: string; message: string } };

      expect(error.code).toBe('VALIDATION_FAILED');
      expect(error.message).toMatch(/^(conversation|turn) id must be a whole number from 0 to 2147483647$/);
    }

    // The largest id a row can have is read, and names no turn.
    expect((await call('2147483647', '2147483647')).status).toBe(404);
  });

  it('404s a conversation in another workspace, even with a real turn id, in the API\'s error envelope', async () => {
    const elsewhere = await conversation(OTHER_ORG);
    const turnId = await message(elsewhere, { content: 'Not yours.', status: 'complete' });

    const res = await call(elsewhere, turnId);

    expect(res.status).toBe(404);
    // A caller tells "no such turn" from "no such route" by this envelope.
    expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'turn not found', details: null } });
  });

  it('404s a turn id that belongs to another conversation', async () => {
    const mine = await conversation();
    const theirs = await conversation(OTHER_ORG);
    const turnId = await message(theirs, { content: 'Not yours.', status: 'complete' });

    expect((await call(mine, turnId)).status).toBe(404);
  });

  it('404s a person\'s message and the back half of a cut turn: neither is a turn', async () => {
    const conv = await conversation();
    const asked = await message(conv, { role: 'user', content: 'What fits Music?' });
    await message(conv, { content: `Half${NOTICE}`, status: 'truncated' });
    const rest = await message(conv, { content: 'the rest', status: 'continued' });

    expect((await call(conv, asked)).status).toBe(404);
    expect((await call(conv, rest)).status).toBe(404);
  });

  it('keeps a personal workspace\'s turns with its owner on a session', async () => {
    const conv = await conversation(PERSONAL);
    const turnId = await message(conv, { content: 'Private.', status: 'complete' });

    session('usr-turn-read-someone-else', PERSONAL);

    expect((await call(conv, turnId, false)).status).toBe(404);

    session(OWNER, PERSONAL);

    expect((await call(conv, turnId, false)).status).toBe(200);
  });

  it('reads a finished turn as complete, with its text', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: 'Two events fit Music.', status: 'complete' });

    expect(await read(conv, turnId)).toEqual({ conversationId: conv, turnId, status: 'complete', reply: 'Two events fit Music.' });
  });

  it('reads a still-running turn as answering', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: 'Checking the', status: 'running' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'answering', reply: 'Checking the' });
  });

  it('reads a turn that worked and never answered as failed', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: 'Reading', status: 'stalled' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'failed', reply: 'Reading' });
  });

  it('reads a cut turn with nothing after it yet as answering, without the notice', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    // A later turn's ordinary reply is not this turn's rest.
    await message(conv, { role: 'user', content: 'And Food?' });
    await message(conv, { content: 'One event fits Food.', status: 'complete' });

    expect(await read(conv, turnId)).toEqual({ conversationId: conv, turnId, status: 'answering', reply: 'Music: two events.' });
  });

  it('reads a cut turn whose rest failed as failed, with the text written before the failure', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: failedAfterCut('socket hang up'), status: 'failed' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'failed', reply: 'Music: two events.' });
  });

  it('never takes an earlier cut turn\'s rest as a later one\'s', async () => {
    const conv = await conversation();
    const first = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued' });
    await message(conv, { role: 'user', content: 'And Art?' });
    const second = await message(conv, { content: `Art: checking.\n\n${NOTICE}`, status: 'truncated' });

    expect(await read(conv, first)).toMatchObject({ status: 'complete', reply: 'Music: two events.\n\nFood: one.' });
    expect(await read(conv, second)).toEqual({ conversationId: conv, turnId: second, status: 'answering', reply: 'Art: checking.' });

    await message(conv, { content: 'Art: none.', status: 'continued' });

    expect(await read(conv, second)).toMatchObject({ status: 'complete', reply: 'Art: checking.\n\nArt: none.' });
  });

  it('never gives a cut turn the rest of a later cut turn when its own rest never came', async () => {
    // The first turn ended with nothing more to say, so it wrote no second row.
    const conv = await conversation();
    const first = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { role: 'user', content: 'And Food?' });
    const second = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued' });

    // Either turn could own that row, so neither claims it: not knowing reads
    // as not finished, never as the other turn's text.
    expect(await read(conv, first)).toMatchObject({ status: 'answering', reply: 'Music: two events.' });
    expect(await read(conv, second)).toMatchObject({ status: 'answering', reply: 'Food: checking.' });
  });

  it('does not end a cut turn on another turn\'s failure in the same conversation', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { role: 'user', content: 'And Food?' });
    await message(conv, { content: 'Checking Fo', status: 'failed' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'answering', reply: 'Music: two events.' });

    await message(conv, { content: 'Food: one.', status: 'continued' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'complete', reply: 'Music: two events.\n\nFood: one.' });
  });

  it('reads a cut turn whose rest held the whole answer once, not twice', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Music: two events. Food: one.', status: 'continued' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'complete', reply: 'Music: two events. Food: one.' });
  });

  it('follows an ask_workspace turn from cut to continued, through the rows askWorkspace writes', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runAgent = vi.fn(async (opts: { onEvent?: (event: never) => void }) => {
      opts.onEvent?.({ type: 'response_delta', delta: 'Music fits two events.' } as never);
      await finished;
      opts.onEvent?.({ type: 'response_delta', delta: ' Food fits one, and its preview is staged.' } as never);
      return { response: 'Music fits two events. Food fits one, and its preview is staged.', traceId: 't', toolCalls: [] };
    });

    const cut = await askWorkspace(
      { orgId: ORG, message: 'Which events fit which categories?', actorId: 'token:t1', agentSlug: 'catalogue-lead', timeLimitMs: 30 },
      { runAgent: runAgent as never, preflight: async () => ({ ok: true }) as never },
    );

    expect(cut.truncated).toBe(true);
    expect(await read(cut.conversationId, cut.turnId)).toEqual({ conversationId: cut.conversationId, turnId: cut.turnId, status: 'answering', reply: 'Music fits two events.' });

    finish();
    await vi.waitFor(async () => {
      const rows = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, cut.conversationId));

      expect(rows.map(r => r.status)).toContain('continued');
    });
    // The row names the cut turn it ends.
    const [ender] = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.status, 'continued'));

    expect(ender?.continuesMessageId).toBe(cut.turnId);

    expect(await read(cut.conversationId, cut.turnId)).toEqual({
      conversationId: cut.conversationId,
      turnId: cut.turnId,
      status: 'complete',
      reply: 'Music fits two events.\n\nFood fits one, and its preview is staged.',
    });
  });

  it('follows an ask_workspace turn from cut to failed, through the row askWorkspace writes', async () => {
    let fail!: (error: Error) => void;
    const failed = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const runAgent = vi.fn(async (opts: { onEvent?: (event: never) => void }) => {
      opts.onEvent?.({ type: 'response_delta', delta: 'Music fits two events.' } as never);
      return failed;
    });

    const cut = await askWorkspace(
      { orgId: ORG, message: 'Which events fit which categories?', actorId: 'token:t1', agentSlug: 'catalogue-lead', timeLimitMs: 30 },
      { runAgent: runAgent as never, preflight: async () => ({ ok: true }) as never },
    );
    fail(new Error('model stream closed'));
    await vi.waitFor(async () => {
      const rows = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, cut.conversationId));

      expect(rows.map(r => r.status)).toContain('failed');
    });
    // The row names the cut turn it ends.
    const [ender] = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.status, 'failed'));

    expect(ender?.continuesMessageId).toBe(cut.turnId);

    expect(await read(cut.conversationId, cut.turnId)).toEqual({ conversationId: cut.conversationId, turnId: cut.turnId, status: 'failed', reply: 'Music fits two events.' });
  });

  it('reads a cut turn by the row that names it, whatever order the rows landed in', async () => {
    // Two cut turns in one conversation, the second's rest written first.
    const conv = await conversation();
    const first = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { role: 'user', content: 'And Food?' });
    const second = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued', continues: second });

    expect(await read(conv, first)).toMatchObject({ status: 'answering', reply: 'Music: two events.' });
    expect(await read(conv, second)).toMatchObject({ status: 'complete', reply: 'Food: checking.\n\nFood: one.' });

    await message(conv, { content: failedAfterCut('socket hang up'), status: 'failed', continues: first });

    expect(await read(conv, first)).toMatchObject({ status: 'failed', reply: 'Music: two events.' });
    expect(await read(conv, second)).toMatchObject({ status: 'complete', reply: 'Food: checking.\n\nFood: one.' });
  });

  it('does not let an earlier turn whose rest never came hold a later turn open', async () => {
    const conv = await conversation();
    const first = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { role: 'user', content: 'And Food?' });
    const second = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued', continues: second });

    expect(await read(conv, second)).toMatchObject({ status: 'complete', reply: 'Food: checking.\n\nFood: one.' });
    // And the earlier turn never takes the later one's rest.
    expect(await read(conv, first)).toMatchObject({ status: 'answering', reply: 'Music: two events.' });
  });

  it('reads a settled cut turn as complete with the text it had', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated', settled: true });
    // A later turn's rest, unlinked as an old writer left it, is not this one's.
    await message(conv, { role: 'user', content: 'And Food?' });
    await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued' });

    expect(await read(conv, turnId)).toEqual({ conversationId: conv, turnId, status: 'complete', reply: 'Music: two events.' });
  });

  it('reads a cut turn with no end older than the longest a turn may run as failed, and a younger one as answering', async () => {
    const conv = await conversation();
    const lost = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated', minutesAgo: 31 });
    const recent = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated', minutesAgo: 29 });

    expect(await read(conv, lost)).toMatchObject({ status: 'failed', reply: 'Music: two events.' });
    expect(await read(conv, recent)).toMatchObject({ status: 'answering', reply: 'Food: checking.' });

    // A lost turn whose end turns up after all is read by that end.
    await message(conv, { content: 'Music: and one more.', status: 'continued', continues: lost });

    expect(await read(conv, lost)).toMatchObject({ status: 'complete', reply: 'Music: two events.\n\nMusic: and one more.' });
  });

  it('never takes a row from another conversation as a turn\'s end, linked or not', async () => {
    const conv = await conversation();
    const turnId = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    for (const orgId of [ORG, OTHER_ORG]) {
      const elsewhere = await conversation(orgId);
      await message(elsewhere, { content: `Elsewhere: checking.\n\n${NOTICE}`, status: 'truncated' });
      // An unlinked rest (the order rule) and one naming this turn's id.
      await message(elsewhere, { content: 'Another thread\'s rest.', status: 'continued' });
      await message(elsewhere, { content: 'Another thread\'s linked rest.', status: 'continued', continues: turnId });
    }

    expect(await read(conv, turnId)).toEqual({ conversationId: conv, turnId, status: 'answering', reply: 'Music: two events.' });
  });

  it('settles an ask_workspace turn whose run had nothing more to say after the cut', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runAgent = vi.fn(async (opts: { onEvent?: (event: never) => void }) => {
      opts.onEvent?.({ type: 'response_delta', delta: 'Music fits two events.' } as never);
      await finished;
      return { response: 'Music fits two events.', traceId: 't', toolCalls: [] };
    });

    const cut = await askWorkspace(
      { orgId: ORG, message: 'Which events fit Music?', actorId: 'token:t1', agentSlug: 'catalogue-lead', timeLimitMs: 30 },
      { runAgent: runAgent as never, preflight: async () => ({ ok: true }) as never },
    );

    expect(await read(cut.conversationId, cut.turnId)).toMatchObject({ status: 'answering' });

    finish();
    await vi.waitFor(async () => {
      expect(await read(cut.conversationId, cut.turnId)).toEqual({ conversationId: cut.conversationId, turnId: cut.turnId, status: 'complete', reply: 'Music fits two events.' });
    });
    // Nothing the chat shows or replays changed: still one assistant row, as written.
    const rows = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, cut.conversationId));

    expect(rows.filter(r => r.role === 'assistant').map(r => r.status)).toEqual(['truncated']);
  });

  it('still pairs an unlinked turn by order after turns that ended by link or settled', async () => {
    // A writer from before the link (a deploy rolling over) cut the last turn.
    const conv = await conversation();
    const linked = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Music: one more.', status: 'continued', continues: linked });
    await message(conv, { content: `Art: none.\n\n${NOTICE}`, status: 'truncated', settled: true });
    const unlinked = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued' });

    expect(await read(conv, unlinked)).toMatchObject({ status: 'complete', reply: 'Food: checking.\n\nFood: one.' });
  });

  it('pairs an unlinked turn by order within its own conversation only', async () => {
    // Another thread's cut turn, still open, came first.
    const elsewhere = await conversation();
    await message(elsewhere, { content: `Art: checking.\n\n${NOTICE}`, status: 'truncated' });
    const conv = await conversation();
    const turnId = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued' });
    await message(elsewhere, { content: 'Art: none.', status: 'continued' });

    expect(await read(conv, turnId)).toMatchObject({ status: 'complete', reply: 'Food: checking.\n\nFood: one.' });
  });

  it('keeps an earlier cut turn open when only a row in another conversation names it', async () => {
    // A row elsewhere that names the earlier turn's id ends nothing here, so
    // the unlinked rest after both turns could still be the earlier one's.
    const conv = await conversation();
    const earlier = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    const later = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Food: one.', status: 'continued' });
    const elsewhere = await conversation();
    await message(elsewhere, { content: 'Another thread\'s linked rest.', status: 'continued', continues: earlier });

    expect(await read(conv, later)).toEqual({ conversationId: conv, turnId: later, status: 'answering', reply: 'Food: checking.' });
  });

  it('never pairs two pre-link cut turns whose runs overlapped, even once both ends exist', async () => {
    // Both runs were going at once, so either could have written the first end.
    const conv = await conversation();
    const first = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated', minutesAgo: 40 });
    await message(conv, { role: 'user', content: 'And Food?', minutesAgo: 39 });
    const second = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated', minutesAgo: 38 });
    await message(conv, { content: 'Food: one.', status: 'continued', minutesAgo: 37 });
    await message(conv, { content: 'Music: and one more.', status: 'continued', minutesAgo: 36 });

    expect(await read(conv, first)).toEqual({ conversationId: conv, turnId: first, status: 'failed', reply: 'Music: two events.' });
    expect(await read(conv, second)).toEqual({ conversationId: conv, turnId: second, status: 'failed', reply: 'Food: checking.' });
  });

  it('runs the order rule only for a cut turn with neither a linked end nor a settle mark', async () => {
    const conv = await conversation();
    const linked = await message(conv, { content: `Music: two events.\n\n${NOTICE}`, status: 'truncated' });
    await message(conv, { content: 'Music: one more.', status: 'continued', continues: linked });
    const settled = await message(conv, { content: `Art: none.\n\n${NOTICE}`, status: 'truncated', settled: true });
    const open = await message(conv, { content: `Food: checking.\n\n${NOTICE}`, status: 'truncated' });
    const selects = vi.spyOn(db, 'select');
    const queriesFor = async (turnId: number) => {
      selects.mockClear();
      await read(conv, turnId);
      return selects.mock.calls.length;
    };

    const forLinked = await queriesFor(linked);
    const forSettled = await queriesFor(settled);
    const forOpen = await queriesFor(open);
    selects.mockRestore();

    // The order rule builds three selects: the earlier tally, the next row,
    // and the "already ended" subquery both of them use.
    expect(forSettled).toBe(forLinked);
    expect(forOpen).toBe(forLinked + 3);
  });
});
