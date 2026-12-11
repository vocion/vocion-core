import type { APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { expect, test } from '@playwright/test';

/**
 * AG-3724 — an API token proposing an action the workspace's grants deny list
 * names is refused with a 403 that says why, and nothing is queued.
 *
 * Real HTTP against the running app: real token, real route, real write API,
 * real database. The workspace is seeded with `project.grants_deny =
 * ['gmail']` (what `defaults.grants.deny` in workspace.yaml stores). Unit
 * coverage of the matching lives next to `libs/actions/denyMatch.ts`; this is
 * the proof the refusal survives the whole round trip a caller sees: HTTP
 * status, error code and the sentence naming the entry.
 *
 * The control case proposes an action NOT on the list in the same workspace
 * with the same token, so a 403 cannot be a broken route or a bad token.
 *
 * Run with: npx playwright test --project=reviews-propose propose-denied
 */

type SeedFixtures = { orgId: string; token: string };

const SEED_SCRIPT = 'e2e/reviews-propose/support/seed-deny-fixtures.ts';

function seedFixtures(): SeedFixtures {
  try {
    const output = execFileSync('npx', ['dotenv', '-c', '--', 'npx', 'tsx', SEED_SCRIPT], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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

async function pendingCount(request: APIRequestContext): Promise<number> {
  const response = await request.get('/api/v1/reviews', { headers: { authorization: `Bearer ${fixtures.token}` } });
  return ((await response.json()).items as unknown[]).length;
}

test.describe('POST /api/v1/reviews/propose with a grants deny list', () => {
  test('refuses gmail.send with a 403 FORBIDDEN naming the entry and the deny list, and queues nothing', async ({ request }) => {
    const before = await pendingCount(request);
    const response = await request.post('/api/v1/reviews/propose', {
      headers: { authorization: `Bearer ${fixtures.token}` },
      data: {
        actionId: 'gmail.send',
        agentSlug: 'support-lead',
        confidence: 0.9,
        rationale: 'The customer asked for the quote in writing.',
        suggestedDecision: 'approve',
        suggestedDecisionReason: 'The customer asked for it in writing.',
        input: { to: 'rowan@tideline.example', subject: 'Your quote', body: 'Rowan, the quote is attached.' },
      },
    });
    const body = await response.json();

    expect(response.status()).toBe(403);
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toContain('"gmail"');
    expect(body.error.message).toContain('deny list');

    expect(await pendingCount(request)).toBe(before);
  });

  test('still proposes an action that is not on the list, in the same workspace with the same token', async ({ request }) => {
    const response = await request.post('/api/v1/reviews/propose', {
      headers: { authorization: `Bearer ${fixtures.token}` },
      data: {
        actionId: 'wiki.write_page',
        agentSlug: 'support-lead',
        confidence: 0.9,
        rationale: 'A standing rule came up twice this week.',
        suggestedDecision: 'approve',
        suggestedDecisionReason: 'The rule came up on two tickets.',
        input: { slug: 'support-tone', title: 'Support tone', md: 'Plain words, no jargon.', reason: 'Standing rule from two tickets.' },
      },
    });
    const body = await response.json();

    expect(response.status()).toBe(200);
    expect(typeof body.runId).toBe('number');
  });
});
