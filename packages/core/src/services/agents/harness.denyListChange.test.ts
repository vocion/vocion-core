/**
 * A cached blueprint names only the actions its deny lists left in. An apply
 * runs in its own process and cannot clear this server's cache, so a turn that
 * reads different lists rebuilds the blueprint: the next turn's ACTIONS section
 * drops a newly denied action, and a lifted entry brings it back.
 *
 * Compiled through the public entry point with deepagents mocked to capture
 * the system prompt; the lists live in the project and agent rows.
 */
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/libs/llm', () => ({
  buildChatModel: vi.fn(() => ({ stub: 'model' })),
  buildChatModelForOrg: vi.fn(async () => ({ stub: 'model' })),
}));
vi.mock('@/services/agents/tools/registry', () => ({ buildDomainTools: vi.fn(() => []) }));
vi.mock('deepagents', () => ({
  createDeepAgent: vi.fn((opts: unknown) => ({ compiled: true, opts })),
  StateBackend: class {},
  StoreBackend: class {},
  CompositeBackend: class {},
  filesValue: {},
}));

const { db } = await import('@/libs/DB');
const { agentSchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { compileAgentForRequest, resetAgentRuntimeCache } = await import('@/services/agents/harness');

const ORG = 'proj_deny_rebuild';
const AGENT = 'revenue-lead';
// An action the catalog lists for any agent, and the entry that denies it.
const ACTION = 'objects.propose_candidate';

/**
 * The system prompt a turn's compiled graph was given.
 */
async function promptOfATurn(): Promise<string> {
  const compiled = await compileAgentForRequest(ORG, AGENT, { emit: () => {}, userId: 'usr-chris' });
  return (compiled.graph as unknown as { opts: { systemPrompt: string } }).opts.systemPrompt;
}

beforeEach(async () => {
  resetAgentRuntimeCache();
  await db.delete(agentSchema);
  await db.delete(projectSchema);
  await db.delete(tenantAccountSchema);
  await db.insert(tenantAccountSchema).values({ id: 'acct-deny-rebuild', name: 'Northwind', slug: 'northwind' });
  await db.insert(projectSchema).values({ id: ORG, accountId: 'acct-deny-rebuild', slug: 'revenue', name: 'Revenue' });
  await db.insert(agentSchema).values({ orgId: ORG, slug: AGENT, name: 'Revenue Lead', systemPrompt: 'You lead RevOps.' });
});

describe('a cached blueprint when the deny lists change', () => {
  it('lists the action, then drops it on the next turn once the workspace list denies it', async () => {
    expect(await promptOfATurn()).toContain(ACTION);

    await db.update(projectSchema).set({ grantsDeny: [ACTION] }).where(eq(projectSchema.id, ORG));

    expect(await promptOfATurn()).not.toContain(ACTION);
  });

  it('drops it when the agent\'s own list is the one that changed, and brings it back when lifted', async () => {
    expect(await promptOfATurn()).toContain(ACTION);

    await db.update(agentSchema).set({ harnessConfig: { grants: { deny: [ACTION] } } as never }).where(eq(agentSchema.orgId, ORG));

    expect(await promptOfATurn()).not.toContain(ACTION);

    await db.update(agentSchema).set({ harnessConfig: { grants: { deny: [] } } as never }).where(eq(agentSchema.orgId, ORG));

    expect(await promptOfATurn()).toContain(ACTION);
  });
});
