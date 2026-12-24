/**
 * An end user's chat history (AG-3784): which conversations are theirs, in
 * what order, how the list pages, and when one conversation's messages are
 * refused. PGlite; fixtures are fictional.
 */
import type { ConversationRun } from '@/services/ConversationService';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { sql, eq } = await import('drizzle-orm');
const { conversationMessageSchema, conversationSchema } = await import('@/models/Schema');
const { listEndUserConversations, readEndUserMessages, DEFAULT_CONVERSATIONS_PAGE, DEFAULT_MESSAGES_PAGE, MAX_CONVERSATIONS_PAGE, MAX_MESSAGES_PAGE } = await import('./endUserHistory');
const { Buffer } = await import('node:buffer');

let orgCount = 0;

/** A workspace no other test in this file has used. */
function freshOrg(): string {
  orgCount += 1;
  return `org_end_user_history_${orgCount}`;
}

/**
 * Insert a conversation with `updated_at` written as Postgres keeps it, to the microsecond.
 * @param orgId - Its workspace.
 * @param endUserId - Who holds it, or null for none.
 * @param updatedAt - `updated_at`, as a timestamp literal.
 * @param title - Its title.
 */
async function conversation(orgId: string, endUserId: string | null, updatedAt: string, title = 'Tee time for Saturday'): Promise<number> {
  const [row] = await db.insert(conversationSchema).values({ orgId, agentSlug: 'revenue-lead', title, endUserId, updatedAt: sql`${updatedAt}::timestamp` } as never).returning({ id: conversationSchema.id });
  return row!.id;
}

/**
 * Every conversation id a person can reach by following `nextCursor` from the first page.
 * @param orgId - The workspace.
 * @param endUserId - The end user.
 * @param limit - The page size.
 */
async function everyPage(orgId: string, endUserId: string, limit: number): Promise<number[][]> {
  const pages: number[][] = [];
  let before: string | undefined;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await listEndUserConversations({ orgId, endUserId, before, limit });
    pages.push(page.conversations.map(row => row.id));
    if (page.nextCursor === null) {
      return pages;
    }
    before = page.nextCursor;
  }
  throw new Error('nextCursor never came back null');
}

describe('listEndUserConversations', () => {
  it('lists newest activity first, and breaks a tie on updated_at by the higher id', async () => {
    const orgId = freshOrg();
    const oldest = await conversation(orgId, 'shopper-1', '2026-12-01 08:00:00');
    const newest = await conversation(orgId, 'shopper-1', '2026-12-01 11:00:00');
    const tiedFirst = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const tiedSecond = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');

    const page = await listEndUserConversations({ orgId, endUserId: 'shopper-1' });

    expect(page.conversations.map(row => row.id)).toEqual([newest, tiedSecond, tiedFirst, oldest]);
    expect(page.nextCursor).toBeNull();
  });

  it('pages across a boundary with no conversation twice and none skipped, even ones a millisecond cursor would lose', async () => {
    const orgId = freshOrg();
    // The second and third share the first one's millisecond but not its
    // microseconds, and tie with each other exactly.
    const first = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00.123456');
    const third = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00.123400');
    const second = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00.123400');
    const fourth = await conversation(orgId, 'shopper-1', '2026-12-01 09:00:00');
    const fifth = await conversation(orgId, 'shopper-1', '2026-12-01 08:00:00');

    expect(await everyPage(orgId, 'shopper-1', 2)).toEqual([[first, second], [third, fourth], [fifth]]);
    expect(await everyPage(orgId, 'shopper-1', 1)).toEqual([[first], [second], [third], [fourth], [fifth]]);
  });

  it('caps a page at the maximum whatever limit is asked for, and says there is more', async () => {
    const orgId = freshOrg();
    for (let index = 0; index <= MAX_CONVERSATIONS_PAGE; index += 1) {
      await conversation(orgId, 'shopper-1', `2026-12-01 10:${String(index).padStart(2, '0')}:00`);
    }

    const page = await listEndUserConversations({ orgId, endUserId: 'shopper-1', limit: 500 });

    expect(page.conversations).toHaveLength(MAX_CONVERSATIONS_PAGE);
    expect(page.nextCursor).not.toBeNull();
    expect((await listEndUserConversations({ orgId, endUserId: 'shopper-1', before: page.nextCursor!, limit: 500 })).conversations).toHaveLength(1);
  });

  it('lists only the caller\'s workspace: the same end user id in another workspace is someone else', async () => {
    const orgId = freshOrg();
    const otherOrg = freshOrg();
    const mine = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const theirs = await conversation(otherOrg, 'shopper-1', '2026-12-01 11:00:00');

    expect((await listEndUserConversations({ orgId, endUserId: 'shopper-1' })).conversations.map(row => row.id)).toEqual([mine]);
    expect((await listEndUserConversations({ orgId: otherOrg, endUserId: 'shopper-1' })).conversations.map(row => row.id)).toEqual([theirs]);
  });

  it('never lists a conversation held by no end user or by another one', async () => {
    const orgId = freshOrg();
    const mine = await conversation(orgId, 'shopper-1', '2026-12-01 09:00:00');
    await conversation(orgId, null, '2026-12-01 10:00:00');
    await conversation(orgId, 'shopper-2', '2026-12-01 11:00:00');

    expect((await listEndUserConversations({ orgId, endUserId: 'shopper-1' })).conversations.map(row => row.id)).toEqual([mine]);
  });

  it('returns each conversation\'s title, message count and times in ISO 8601 UTC', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00.5', 'Lesson with the pro');
    await db.update(conversationSchema).set({ messageCount: 4, createdAt: new Date('2026-11-30T09:00:00.000Z'), updatedAt: new Date('2026-12-01T10:00:00.500Z') }).where(eq(conversationSchema.id, id));

    expect((await listEndUserConversations({ orgId, endUserId: 'shopper-1' })).conversations).toEqual([
      { id, title: 'Lesson with the pro', messageCount: 4, createdAt: '2026-11-30T09:00:00.000Z', updatedAt: '2026-12-01T10:00:00.500Z' },
    ]);
  });

  it('returns the default page size when no limit is asked for', async () => {
    const orgId = freshOrg();
    for (let index = 0; index <= DEFAULT_CONVERSATIONS_PAGE; index += 1) {
      await conversation(orgId, 'shopper-1', `2026-12-01 10:${String(index).padStart(2, '0')}:00`);
    }

    const page = await listEndUserConversations({ orgId, endUserId: 'shopper-1' });

    expect(DEFAULT_CONVERSATIONS_PAGE).toBe(20);
    expect(page.conversations).toHaveLength(20);
    expect(page.nextCursor).not.toBeNull();
  });

  it('refuses a before it did not write, rather than reading from an arbitrary place', async () => {
    await expect(listEndUserConversations({ orgId: freshOrg(), endUserId: 'shopper-1', before: 'not-a-cursor' })).rejects.toThrow(RangeError);
  });

  it('refuses a cursor in year 0, which Postgres would answer with an error rather than a page', async () => {
    const yearZero = Buffer.from('0000-01-01T00:00:00.000000_1', 'utf8').toString('base64url');

    await expect(listEndUserConversations({ orgId: freshOrg(), endUserId: 'shopper-1', before: yearZero })).rejects.toThrow(RangeError);
  });

  it('refuses a cursor naming conversation id 0, which no cursor it writes can hold', async () => {
    const idZero = Buffer.from('2026-12-01T10:00:00.000000_0', 'utf8').toString('base64url');

    await expect(listEndUserConversations({ orgId: freshOrg(), endUserId: 'shopper-1', before: idZero })).rejects.toThrow(RangeError);
  });
});

/** A card the turn put up for the end user, as `ask_workspace` stores it. */
const END_USER_CARD: ConversationRun = { type: 'card', id: 'card-1', endUser: true, label: 'Open a ticket', actionId: 'zendesk.create_ticket', input: { subject: 'Cart will not charge' }, rationale: 'The person asked for help.', state: 'proposed', confidence: 0.9 };
/** A card the turn filed to Review for a workspace person: never the end user's. */
const REVIEW_CARD: ConversationRun = { type: 'card', id: 'card-2', label: 'Refund the order', actionId: 'orders.refund', input: { orderId: 'ord-1' }, state: 'filed' };
/** A card put up for the end user that the turn then marked unfiled: `ask_workspace` never returned it. */
const UNFILED_END_USER_CARD: ConversationRun = { type: 'card', id: 'card-3', endUser: true, label: 'Book a lesson', actionId: 'lessons.book', input: { day: 'Saturday' }, state: 'unfiled' };
/** A card put up for the end user that still waits on its draft. */
const DRAFT_END_USER_CARD: ConversationRun = { type: 'card', id: 'card-4', endUser: true, label: 'Email the pro shop', actionId: 'mail.send', input: {}, state: 'proposed', draft: { prompt: 'Draft the email to the pro shop', missing: 'the email body' } };

/**
 * Insert one message.
 * @param conversationId - Its conversation.
 * @param values - Its columns.
 * @param values.role - Who wrote it.
 * @param values.content - Its text.
 * @param values.status - How an agent turn ended, if it is one.
 * @param values.runs - Its stored runs.
 */
async function message(conversationId: number, values: { role: string; content: string; status?: string; runs?: ConversationRun[] }): Promise<number> {
  const [row] = await db.insert(conversationMessageSchema).values({ conversationId, role: values.role, content: values.content, status: values.status ?? null, runsJson: values.runs ?? null } as never).returning({ id: conversationMessageSchema.id });
  return row!.id;
}

describe('readEndUserMessages', () => {
  it('reads the end user\'s own conversation oldest first, with only the cards put up for them, in ask_workspace\'s shape', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const asked = await message(id, { role: 'user', content: 'My cart will not charge' });
    const answered = await message(id, { role: 'assistant', content: 'I can open a ticket.', status: 'complete', runs: [{ type: 'text', text: 'I can open a ticket.' }, END_USER_CARD, REVIEW_CARD] });

    const page = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id });

    expect(page?.messages).toEqual([
      { id: asked, role: 'user', content: 'My cart will not charge', status: null, createdAt: expect.stringMatching(/Z$/), cards: [], externalId: null, authorName: null },
      { id: answered, role: 'assistant', content: 'I can open a ticket.', status: 'complete', createdAt: expect.stringMatching(/Z$/), cards: [{ id: 'card-1', kind: 'action', label: 'Open a ticket', actionId: 'zendesk.create_ticket', input: { subject: 'Cart will not charge' }, rationale: 'The person asked for help.' }], externalId: null, authorName: null },
    ]);
    expect(page?.cursor).toBe(answered);
  });

  it('returns a card waiting on its draft with its draft prompt, and never one the turn marked unfiled', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    await message(id, { role: 'assistant', content: 'Two things I can do.', status: 'complete', runs: [UNFILED_END_USER_CARD, DRAFT_END_USER_CARD] });

    const page = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id });

    expect(page?.messages[0]?.cards).toEqual([
      { id: 'card-4', kind: 'action', label: 'Email the pro shop', actionId: 'mail.send', input: {}, draft: { prompt: 'Draft the email to the pro shop', missing: 'the email body' } },
    ]);
  });

  it('leaves out a workspace person\'s answer to a Decision, which is written for the agent and can carry their note', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const asked = await message(id, { role: 'user', content: 'Can I get a refund?' });
    await message(id, { role: 'decision', content: 'Decided: refund approved.\nTheir note: regular, be generous.\nThey answered on Needs you.' });
    const answered = await message(id, { role: 'assistant', content: 'Your refund is on its way.', status: 'complete' });

    const page = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id });

    expect(page?.messages.map(row => row.id)).toEqual([asked, answered]);
    expect(JSON.stringify(page)).not.toContain('Their note');
    expect(page?.cursor).toBe(answered);
  });

  it('blanks a failed turn\'s text, which holds the internal reason it failed, and keeps every other ending\'s', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const cut = await message(id, { role: 'assistant', content: 'Your lesson is\n\n_(cut off at the 25-second limit for this surface.)_', status: 'truncated' });
    const failed = await message(id, { role: 'assistant', content: '_(the turn failed after the cut: connect ECONNREFUSED db.internal.example:5432)_', status: 'failed' });
    const stopped = await message(id, { role: 'assistant', content: 'Checking the tee sheet', status: 'stopped' });

    const page = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id });

    expect(page?.messages.map(row => ({ id: row.id, status: row.status, content: row.content }))).toEqual([
      { id: cut, status: 'truncated', content: 'Your lesson is\n\n_(cut off at the 25-second limit for this surface.)_' },
      { id: failed, status: 'failed', content: '' },
      { id: stopped, status: 'stopped', content: 'Checking the tee sheet' },
    ]);
    expect(JSON.stringify(page)).not.toContain('ECONNREFUSED');
  });

  it('answers not found for a conversation missing, in another workspace, held by no end user, or held by another', async () => {
    const orgId = freshOrg();
    const otherWorkspace = await conversation(freshOrg(), 'shopper-1', '2026-12-01 10:00:00');
    const unheld = await conversation(orgId, null, '2026-12-01 10:00:00');
    const anothers = await conversation(orgId, 'shopper-2', '2026-12-01 10:00:00');
    for (const conversationId of [otherWorkspace, unheld, anothers]) {
      await message(conversationId, { role: 'user', content: 'Hello' });
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (const conversationId of [2_000_000_000, otherWorkspace, unheld, anothers, 2_147_483_648]) {
      expect(await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId })).toBeNull();
    }

    // The refusals of conversations that exist are logged by id, never by whose they are.
    expect(warn.mock.calls.map(call => call[1])).toEqual([
      { orgId, conversationId: unheld, held: false },
      { orgId, conversationId: anothers, held: true },
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/shopper-/);

    warn.mockRestore();
  });

  it('never claims a conversation no end user holds, as an ask would', async () => {
    const orgId = freshOrg();
    const unheld = await conversation(orgId, null, '2026-12-01 10:00:00');

    await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: unheld });

    const [row] = await db.select({ endUserId: conversationSchema.endUserId }).from(conversationSchema).where(eq(conversationSchema.id, unheld));

    expect(row?.endUserId).toBeNull();
  });

  it('reads only messages after the cursor, and holds the cursor before a turn still running', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const first = await message(id, { role: 'user', content: 'Book Saturday' });
    const second = await message(id, { role: 'assistant', content: 'Booked.', status: 'complete' });
    const third = await message(id, { role: 'user', content: 'And Sunday?' });
    const running = await message(id, { role: 'assistant', content: '', status: 'running' });

    const page = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id, after: first });

    expect(page?.messages.map(row => row.id)).toEqual([second, third, running]);
    expect(page?.cursor).toBe(running - 1);

    const caughtUp = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id, after: running });

    expect(caughtUp).toEqual({ messages: [], cursor: running });
  });

  it('gives a null cursor when the conversation has nothing for the end user yet', async () => {
    const orgId = freshOrg();
    const empty = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const onlyDecision = await conversation(orgId, 'shopper-1', '2026-12-01 10:01:00');
    await message(onlyDecision, { role: 'decision', content: 'Approved. Their note: fine to book.' });

    expect(await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: empty })).toEqual({ messages: [], cursor: null });
    expect(await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: onlyDecision })).toEqual({ messages: [], cursor: null });
  });

  it('caps a read at the maximum whatever limit is asked for', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    await db.insert(conversationMessageSchema).values(Array.from({ length: MAX_MESSAGES_PAGE + 1 }, (_, index) => ({ conversationId: id, role: 'user', content: `Message ${index}` })));

    expect((await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id, limit: 1000 }))?.messages).toHaveLength(MAX_MESSAGES_PAGE);
  });

  it('returns the default page size when no limit is asked for', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    await db.insert(conversationMessageSchema).values(Array.from({ length: DEFAULT_MESSAGES_PAGE + 1 }, (_, index) => ({ conversationId: id, role: 'user', content: `Message ${index}` })));

    expect(DEFAULT_MESSAGES_PAGE).toBe(100);
    expect((await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id }))?.messages).toHaveLength(100);
  });

  it('returns at most limit messages, and a cursor that continues from the last one', async () => {
    const orgId = freshOrg();
    const id = await conversation(orgId, 'shopper-1', '2026-12-01 10:00:00');
    const first = await message(id, { role: 'user', content: 'One' });
    const second = await message(id, { role: 'assistant', content: 'Two', status: 'complete' });
    const third = await message(id, { role: 'user', content: 'Three' });

    const page = await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id, limit: 2 });

    expect(page?.messages.map(row => row.id)).toEqual([first, second]);
    expect((await readEndUserMessages({ orgId, endUserId: 'shopper-1', conversationId: id, after: page!.cursor!, limit: 2 }))?.messages.map(row => row.id)).toEqual([third]);
  });
});
