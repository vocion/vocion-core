/**
 * The workspace's learning rule limit on `/api/v1/learnings`: the index says
 * what the limit is (`ruleMaxChars`, 600 when nothing is set), and adding or
 * rewriting a rule is held to it once the workspace set one, with the refusal
 * naming the number. Without the setting these routes take any length, as
 * they always did. PGlite; auth stubbed.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));

const { db } = await import('@/libs/DB');
const { memoryNamespaceSchema, memorySchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { GET: indexRoute } = await import('./route');
const { POST: addRoute } = await import('./[step]/rules/route');
const { PATCH: patchRoute } = await import('./[step]/rules/[ruleId]/route');

const ORG = 'proj-rule-limit-learnings';
const ACCOUNT = 'acct-rule-limit-learnings';
const STEP = 'moderation';
const AUTH = { 'authorization': 'Bearer vcn_live_fake_token', 'content-type': 'application/json' };

/**
 * Distinct words, so two long rules never read as near-duplicates of each other.
 * @param chars - The exact length wanted.
 * @param seed - A prefix that keeps this text apart from the others.
 */
function words(chars: number, seed: string): string {
  let out = '';
  for (let i = 0; out.length < chars; i++) {
    out += `${seed}${i} `;
  }
  return out.slice(0, chars).replace(/\s+$/, 'x').padEnd(chars, 'x');
}

function add(ruleText: string) {
  return addRoute(
    new Request(`https://vocion.test/api/v1/learnings/${STEP}/rules`, { method: 'POST', headers: AUTH, body: JSON.stringify({ ruleText }) }),
    { params: Promise.resolve({ step: STEP }) },
  );
}

function rewrite(ruleId: string, ruleText: string) {
  return patchRoute(
    new Request(`https://vocion.test/api/v1/learnings/${STEP}/rules/${ruleId}`, { method: 'PATCH', headers: AUTH, body: JSON.stringify({ ruleText }) }),
    { params: Promise.resolve({ step: STEP, ruleId }) },
  );
}

async function index() {
  return indexRoute(new Request('https://vocion.test/api/v1/learnings', { headers: AUTH }));
}

async function setLimit(limit: number | null) {
  await db.update(projectSchema).set({ learningRuleMaxChars: limit }).where(eq(projectSchema.id, ORG));
}

/**
 * The URL id of a rule the route returned.
 * @param key - The rule's store key.
 */
function ruleIdOf(key: string): string {
  return key.split('/').pop()!.replace(/\.md$/, '');
}

async function storedTexts(): Promise<string[]> {
  const rows = await db.select().from(memorySchema).where(eq(memorySchema.orgId, ORG));
  return rows.map(r => String((r.value as { content?: unknown }).content));
}

async function reset() {
  await db.delete(memorySchema).where(eq(memorySchema.orgId, ORG));
  await db.delete(memoryNamespaceSchema).where(eq(memoryNamespaceSchema.orgId, ORG));
  await db.delete(projectSchema).where(eq(projectSchema.id, ORG));
  await db.delete(tenantAccountSchema).where(eq(tenantAccountSchema.id, ACCOUNT));
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(clerkAuth).mockResolvedValue({ userId: null, orgId: null, accountId: null, projectId: null, role: null, has: () => false } as never);
  vi.mocked(authenticateBearer).mockResolvedValue({
    orgId: ORG,
    tokenId: 't1',
    principal: { kind: 'user', id: 'token:t1', role: 'owner', scope: { orgId: ORG }, grants: ['*'] },
  } as never);
  await reset();
  await db.insert(tenantAccountSchema).values({ id: ACCOUNT, name: 'Bellwater Hall', slug: 'bellwater-rule-limit-learnings' });
  await db.insert(projectSchema).values({ id: ORG, accountId: ACCOUNT, slug: 'events', name: 'Bellwater Events' });
  await db.insert(memoryNamespaceSchema).values({ orgId: ORG, name: STEP, path: `workspace/${STEP}`, title: 'Moderation', description: 'Rules for event moderation.' });
});

afterAll(reset);

describe('GET /api/v1/learnings', () => {
  it('reports 600 for a workspace that set no limit, beside the steps it always returned', async () => {
    const body = await (await index()).json();

    expect(body.ruleMaxChars).toBe(600);
    expect(body.steps.map((s: { name: string }) => s.name)).toEqual([STEP]);
  });

  it('reports the raised limit for a workspace that set one', async () => {
    await setLimit(5000);

    expect((await (await index()).json()).ruleMaxChars).toBe(5000);
  });
});

describe('POST /api/v1/learnings/:step/rules', () => {
  it('with no setting, adds a 1000-character rule as it always did (this route never had a limit)', async () => {
    const res = await add(words(1000, 'a'));

    expect(res.status).toBe(201);
    expect(await storedTexts()).toEqual([words(1000, 'a')]);
  });

  it('with the limit set to 600, adds 600 characters and refuses 601 with a 400 naming 600', async () => {
    await setLimit(600);

    expect((await add(words(600, 'a'))).status).toBe(201);

    const res = await add(words(601, 'b'));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({ code: 'VALIDATION_FAILED', message: 'ruleText must be 1–600 characters', details: { reason: 'too_long', maxChars: 600 } });
    expect(await storedTexts()).toEqual([words(600, 'a')]);
  });

  it('with the limit raised to 5000, adds 5000 characters and refuses 5001 naming 5000', async () => {
    await setLimit(5000);

    expect((await add(words(5000, 'c'))).status).toBe(201);

    const res = await add(words(5001, 'd'));

    expect(res.status).toBe(400);
    expect((await res.json()).error.details).toEqual({ reason: 'too_long', maxChars: 5000 });
  });
});

describe('PATCH /api/v1/learnings/:step/rules/:ruleId', () => {
  it('with no setting, rewrites a rule to 1000 characters as it always did', async () => {
    const created = await (await add('Check the venue before approving an event.')).json();

    expect((await rewrite(ruleIdOf(created.key), words(1000, 'e'))).status).toBe(200);
    expect(await storedTexts()).toEqual([words(1000, 'e')]);
  });

  it('with the limit set to 600, rewrites to 600 characters and refuses 601, leaving the rule as it was', async () => {
    await setLimit(600);
    const created = await (await add('Check the venue before approving an event.')).json();
    const id = ruleIdOf(created.key);

    expect((await rewrite(id, words(600, 'e'))).status).toBe(200);

    const res = await rewrite(id, words(601, 'f'));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ message: 'ruleText must be 1–600 characters', details: { maxChars: 600 } });
    expect(await storedTexts()).toEqual([words(600, 'e')]);
  });

  it('with the limit raised to 5000, rewrites to 5000 characters and refuses 5001', async () => {
    await setLimit(5000);
    const created = await (await add('Check the venue before approving an event.')).json();
    const id = ruleIdOf(created.key);

    expect((await rewrite(id, words(5000, 'g'))).status).toBe(200);
    expect((await rewrite(id, words(5001, 'h'))).status).toBe(400);
  });

  it('answers 404 for a rule that is not there, even when the text is over the limit', async () => {
    expect((await rewrite('r-missing', 'Check the venue.')).status).toBe(404);

    await setLimit(600);

    expect((await rewrite('r-missing', words(601, 'm'))).status).toBe(404);
  });
});
