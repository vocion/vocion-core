/**
 * `add_learning` / `update_learning` against the workspace rule limit. These
 * tools never had a limit, so a workspace without `defaults.learningRuleMaxChars`
 * must keep writing long rules through them; once the workspace sets one, an
 * over-limit rule is refused with the limit named. PGlite.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/adoption/track', () => ({ track: vi.fn() }));
vi.mock('@/services/adoption/attribution', () => ({ agentSlugFromPrincipal: vi.fn(() => undefined) }));

const { db } = await import('@/libs/DB');
const { memoryNamespaceSchema, memorySchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { addLearningTool, updateLearningTool } = await import('./learnings');
type RuntimeContext = import('../types').RuntimeContext;

const ORG = 'proj-rule-limit-tools';
const ACCOUNT = 'acct-rule-limit-tools';
const ctx: RuntimeContext = {
  orgId: ORG,
  userId: 'usr-tools',
  connectorSources: [],
  objectTypeSlugs: [],
  searchConfig: {},
  harnessConfig: {},
  emit: () => {},
  citationSeq: { current: 0 },
};

const text = (n: number, seed = 'Check the venue first. ') => seed.repeat(Math.ceil(n / seed.length)).slice(0, n).replace(/ $/, '.');

async function setLimit(limit: number | null) {
  await db.update(projectSchema).set({ learningRuleMaxChars: limit }).where(eq(projectSchema.id, ORG));
}

async function addLearning(rule: string): Promise<Record<string, unknown>> {
  return JSON.parse(String(await addLearningTool(ctx).invoke({ step: 'global', rule })));
}

async function updateLearning(ruleKey: string, rule: string): Promise<Record<string, unknown>> {
  return JSON.parse(String(await updateLearningTool(ctx).invoke({ ruleKey, rule })));
}

async function storedLengths(): Promise<number[]> {
  const rows = await db.select().from(memorySchema).where(eq(memorySchema.orgId, ORG));
  return rows.map(r => String((r.value as { content?: unknown }).content).length);
}

async function reset() {
  await db.delete(memorySchema).where(eq(memorySchema.orgId, ORG));
  await db.delete(memoryNamespaceSchema).where(eq(memoryNamespaceSchema.orgId, ORG));
  await db.delete(projectSchema).where(eq(projectSchema.id, ORG));
  await db.delete(tenantAccountSchema).where(eq(tenantAccountSchema.id, ACCOUNT));
}

beforeEach(async () => {
  await reset();
  await db.insert(tenantAccountSchema).values({ id: ACCOUNT, name: 'Bellwater Hall', slug: 'bellwater-rule-limit-tools' });
  await db.insert(projectSchema).values({ id: ORG, accountId: ACCOUNT, slug: 'events', name: 'Bellwater Events' });
  await db.insert(memoryNamespaceSchema).values({ orgId: ORG, name: 'global', path: 'workspace/global', title: 'Global', description: 'Rules' });
});

afterAll(reset);

describe('add_learning', () => {
  it('commits a 1000-character rule in a workspace with no setting, as it always did', async () => {
    expect(await addLearning(text(1000))).toMatchObject({ ok: true });
    expect(await storedLengths()).toEqual([1000]);
  });

  it('refuses a rule over the limit the workspace set, naming it, and commits nothing', async () => {
    await setLimit(800);

    expect(await addLearning(text(801))).toMatchObject({ ok: false, error: 'too_long', maxChars: 800 });
    expect(await storedLengths()).toEqual([]);
  });
});

describe('update_learning', () => {
  it('rewrites to 1000 characters with no setting, and is held to the limit once one is set', async () => {
    const added = await addLearning('Check the venue first.');
    const key = String(added.ruleKey);

    expect(await updateLearning(key, text(1000))).toMatchObject({ ok: true });

    await setLimit(600);

    expect(await updateLearning(key, text(601))).toMatchObject({ ok: false, error: 'too_long', maxChars: 600 });
    expect(await storedLengths()).toEqual([1000]);
  });
});
