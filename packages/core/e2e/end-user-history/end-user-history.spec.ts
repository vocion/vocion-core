import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { expect, test } from '@playwright/test';

/**
 * AG-3784 — an app shows one end user their chat history, end to end over
 * real HTTP.
 *
 * Unit tests cover the ordering, the cursor and every refusal against PGlite
 * with the token stubbed. This covers what they cannot: that a real minted
 * tenant token with the plain `member` role (the kind a calling app holds)
 * passes the `read_conversations` check, that the real routes are reachable
 * through the `/api/v1` dispatcher, and that the list, its cursor and the
 * message read agree with each other over the wire.
 *
 * `request` fixture only; every assertion is on a JSON body. The rows are
 * seeded straight into the tables (`support/seed-end-user-history-fixtures.ts`),
 * so no model is called.
 *
 * Run with: npx playwright test --project=end-user-history
 */

type SeedFixtures = {
  orgId: string;
  token: string;
  conversations: { oldest: number; middle: number; newest: number; anotherEndUsers: number; unheld: number };
};

type ConversationsPage = { conversations: Array<{ id: number; title: string; messageCount: number; createdAt: string; updatedAt: string }>; nextCursor: string | null };

const SEED_SCRIPT = 'e2e/end-user-history/support/seed-end-user-history-fixtures.ts';

/** Run the seed outside the Next process and read its one stdout line. */
function seedFixtures(): SeedFixtures {
  try {
    const output = execFileSync('npx', ['dotenv', '-c', '--', 'npx', 'tsx', SEED_SCRIPT], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(output.trim().split('\n').at(-1) ?? '') as SeedFixtures;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    if (stderr) {
      process.stderr.write(stderr);
    }
    const reason = stderr.trim().split('\n').at(-1) || (error instanceof Error ? error.message : String(error));
    throw new Error(`${SEED_SCRIPT} failed: ${reason}`);
  }
}

let fixtures: SeedFixtures;

test.beforeAll(() => {
  fixtures = seedFixtures();
});

/** The Bearer header for the seeded token. */
function auth() {
  return { authorization: `Bearer ${fixtures.token}` };
}

test('lists one end user\'s conversations newest first, a page at a time, and never anyone else\'s', async ({ request }) => {
  const firstRes = await request.get('/api/v1/conversations?endUserId=shopper-1&limit=2', { headers: auth() });

  expect(firstRes.status(), await firstRes.text()).toBe(200);

  const first = await firstRes.json() as ConversationsPage;

  expect(first.conversations).toEqual([
    { id: fixtures.conversations.newest, title: 'Cart will not charge', messageCount: 5, createdAt: expect.any(String), updatedAt: '2026-12-01T08:02:00.000Z' },
    expect.objectContaining({ id: fixtures.conversations.middle, title: 'Range balls' }),
  ]);
  expect(first.nextCursor).toEqual(expect.any(String));

  const second = await (await request.get(`/api/v1/conversations?endUserId=shopper-1&limit=2&before=${first.nextCursor}`, { headers: auth() })).json() as ConversationsPage;

  expect(second.conversations.map(row => row.id)).toEqual([fixtures.conversations.oldest]);
  expect(second.nextCursor).toBeNull();
});

test('reads the end user\'s conversation with the card put up for them, their tap on it, what they saw of a draft, and the app\'s own id on what they sent', async ({ request }) => {
  const res = await request.get(`/api/v1/conversations/${fixtures.conversations.newest}/messages?endUserId=shopper-1`, { headers: auth() });

  expect(res.status(), await res.text()).toBe(200);

  const body = await res.json() as { messages: Array<{ id: number; role: string; content: string; status: string | null; createdAt: string; cards: unknown[]; externalId: string | null; authorName: string | null; tap?: unknown }>; cursor: number };

  // The draft's prompt went to the model; the end user saw, and reads back, its label.
  expect(body.messages.map(row => [row.role, row.content, row.status])).toEqual([
    ['user', 'My cart will not charge', null],
    ['assistant', 'I can open a ticket for that.', 'complete'],
    ['tap', 'Open a ticket', null],
    ['user', 'Draft my ticket', null],
    ['rep', 'Hi, your refund is on its way.', null],
  ]);
  expect(body.messages[1]!.cards).toEqual([{ id: 'card-1', kind: 'action', label: 'Open a ticket', actionId: 'zendesk.create_ticket', input: { subject: 'Cart will not charge' }, rationale: 'The person asked for help.' }]);
  expect(body.messages[2]!.tap).toEqual({ actionId: 'zendesk.create_ticket', cardId: 'card-1', runId: 41, status: 'done', outcome: 'created' });
  expect(body.messages[0]!.tap).toBeUndefined();
  // The app matches the copy it drew while sending by these; the agent's reply and an unkeyed send carry none.
  // A support person's reply carries the desk's id for it, never one the app made.
  expect(body.messages.map(row => row.externalId)).toEqual(['send-1', null, 'tap-1', null, 'zendesk-comment-101']);
  // Only a support person's reply is shown under a name: the app draws it as that person, not the agent.
  expect(body.messages.map(row => row.authorName)).toEqual([null, null, null, null, 'Sam']);
  expect(body.cursor).toBe(body.messages[4]!.id);
});

test('answers another end user\'s, an unheld and a missing conversation with the same 404', async ({ request }) => {
  for (const id of [fixtures.conversations.anotherEndUsers, fixtures.conversations.unheld, 2_000_000_000]) {
    const res = await request.get(`/api/v1/conversations/${id}/messages?endUserId=shopper-1`, { headers: auth() });

    expect(res.status()).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'CONVERSATION_NOT_FOUND', message: `No conversation ${id} in this workspace.`, details: null } });
  }
});

test('refuses a list with no endUserId, and a caller with no token', async ({ request }) => {
  const missing = await request.get('/api/v1/conversations', { headers: auth() });

  expect(missing.status()).toBe(400);
  expect((await missing.json()).error.code).toBe('VALIDATION_FAILED');
  expect((await request.get('/api/v1/conversations?endUserId=shopper-1')).status()).toBe(401);
});
