/**
 * The workspace's learning rule limit (`defaults.learningRuleMaxChars`) on the
 * learning-candidate routes: adding a rule by hand, rewording a pending
 * candidate, and approving one. A workspace that set nothing keeps 600; one
 * that raised the limit gets exactly that number, and every refusal names it.
 * A proposed rule approved unedited is never held to the limit. PGlite; auth
 * stubbed at the door.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));

const { db } = await import('@/libs/DB');
const { learningCandidateSchema, memoryNamespaceSchema, memorySchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { createCandidate } = await import('@/services/LearningCandidateService');
const { POST: addRoute } = await import('./route');
const { PATCH: patchRoute } = await import('./[id]/route');
const { POST: decideRoute } = await import('./[id]/decide/route');

const ORG = 'proj-rule-limit-candidates';
const ACCOUNT = 'acct-rule-limit-candidates';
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
  return addRoute(new Request('https://vocion.test/api/v1/learning-candidates', { method: 'POST', headers: AUTH, body: JSON.stringify({ step: STEP, ruleText }) }));
}

function patch(id: number, editedRuleText: string) {
  return patchRoute(
    new Request(`https://vocion.test/api/v1/learning-candidates/${id}`, { method: 'PATCH', headers: AUTH, body: JSON.stringify({ editedRuleText }) }),
    { params: Promise.resolve({ id: String(id) }) },
  );
}

function approve(id: number) {
  return decideRoute(
    new Request(`https://vocion.test/api/v1/learning-candidates/${id}/decide`, { method: 'POST', headers: AUTH, body: JSON.stringify({ action: 'approve' }) }),
    { params: Promise.resolve({ id: String(id) }) },
  );
}

async function setLimit(limit: number | null) {
  await db.update(projectSchema).set({ learningRuleMaxChars: limit }).where(eq(projectSchema.id, ORG));
}

async function pending(ruleText: string): Promise<number> {
  const c = await createCandidate({ orgId: ORG, stepName: STEP, ruleText });
  return c.id;
}

async function ruleCount(): Promise<number> {
  return (await db.select().from(memorySchema).where(eq(memorySchema.orgId, ORG))).length;
}

async function reset() {
  await db.delete(learningCandidateSchema).where(eq(learningCandidateSchema.orgId, ORG));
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
  await db.insert(tenantAccountSchema).values({ id: ACCOUNT, name: 'Bellwater Hall', slug: 'bellwater-rule-limit-candidates' });
  await db.insert(projectSchema).values({ id: ORG, accountId: ACCOUNT, slug: 'events', name: 'Bellwater Events' });
  await db.insert(memoryNamespaceSchema).values({ orgId: ORG, name: STEP, path: `workspace/${STEP}`, title: 'Moderation', description: 'Rules for event moderation.' });
});

afterAll(reset);

describe('POST /api/v1/learning-candidates against the workspace limit', () => {
  it('with no setting, takes 600 characters and refuses 601 naming 600', async () => {
    expect((await add(words(600, 'a'))).status).toBe(201);

    const res = await add(words(601, 'b'));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'VALIDATION_FAILED', message: 'ruleText must be 1–600 characters', details: { maxChars: 600 } });
    expect(await ruleCount()).toBe(1);
  });

  it('with the limit raised to 5000, takes 5000 characters and refuses 5001 naming 5000', async () => {
    await setLimit(5000);

    expect((await add(words(5000, 'c'))).status).toBe(201);

    const res = await add(words(5001, 'd'));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ message: 'ruleText must be 1–5000 characters', details: { maxChars: 5000 } });
    expect(await ruleCount()).toBe(1);
  });
});

describe('PATCH /api/v1/learning-candidates/:id editedRuleText against the workspace limit', () => {
  it('with no setting, takes a 1000-character rewording as it always did (rewording never had a limit)', async () => {
    const id = await pending('Check the venue before approving an event.');

    expect((await patch(id, words(1000, 'e'))).status).toBe(200);

    const [row] = await db.select().from(learningCandidateSchema).where(eq(learningCandidateSchema.id, id));

    expect(row?.editedRuleText).toBe(words(1000, 'e'));
  });

  it('with the limit set to 600, refuses a 601-character rewording naming 600 and keeps the candidate as it was', async () => {
    await setLimit(600);
    const id = await pending('Check the venue before approving an event.');

    expect((await patch(id, words(600, 'e'))).status).toBe(200);

    const res = await patch(id, words(601, 'f'));

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ message: 'editedRuleText must be 1–600 characters', details: { maxChars: 600 } });

    const [row] = await db.select().from(learningCandidateSchema).where(eq(learningCandidateSchema.id, id));

    expect(row?.editedRuleText).toBe(words(600, 'e'));
  });

  it('with the limit raised to 1200, takes a 1200-character rewording and refuses 1201', async () => {
    await setLimit(1200);
    const id = await pending('Check the venue before approving an event.');

    expect((await patch(id, words(1200, 'g'))).status).toBe(200);
    expect((await patch(id, words(1201, 'h'))).status).toBe(400);
  });
});

describe('approving a candidate', () => {
  it('adopts a proposed rule over the limit when it is approved unedited', async () => {
    const id = await pending(words(900, 'i'));

    const res = await approve(id);

    expect(res.status).toBe(200);
    expect(await ruleCount()).toBe(1);
  });

  it('adopts a long rewording in a workspace with no setting, as it always did', async () => {
    const id = await pending('Check the venue before approving an event.');

    expect((await patch(id, words(1000, 'k'))).status).toBe(200);
    expect((await approve(id)).status).toBe(200);
    expect(await ruleCount()).toBe(1);
  });

  it('refuses a reworded candidate once its wording is over a limit that was lowered since, naming the limit', async () => {
    await setLimit(1200);
    const id = await pending('Check the venue before approving an event.');

    expect((await patch(id, words(1000, 'j'))).status).toBe(200);

    await setLimit(800);
    const res = await approve(id);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ message: 'ruleText must be 1–800 characters', details: { maxChars: 800 } });
    expect(await ruleCount()).toBe(0);

    const [row] = await db.select().from(learningCandidateSchema).where(eq(learningCandidateSchema.id, id));

    expect(row?.status).toBe('pending');
  });
});
