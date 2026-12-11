import type { Principal } from '@/services/authz';
/**
 * The grants deny list at ActionService's check points, against PGlite: a
 * denied action is refused at propose, at approve and at undo, whichever list
 * names it, and a workspace with no list behaves as before. The test actions
 * touch no network. Fixtures are fictional (Northwind).
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { actionRunSchema, agentSchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { registerAction } = await import('@/libs/actions/registry');
const { ActionError, executeAction, proposeAction, undoAction, updateActionInput, willExecuteOnItsOwn } = await import('@/services/ActionService');

let executed = 0;
let undone = 0;
registerAction({
  id: 'test.denyable',
  name: 'Test denyable write',
  description: 'test',
  inputSchema: z.object({ value: z.string() }),
  grant: 'test_denyable',
  external: true,
  execute: async (_ctx, input) => {
    executed += 1;
    return { echoed: (input as { value: string }).value };
  },
  undo: async () => {
    undone += 1;
    return {};
  },
});

const ORG = 'proj_northwind_deny';
const AGENT_SLUG = 'support-lead';
const OTHER_AGENT_SLUG = 'scout';

const agentPrincipal = (slug: string, autonomy: 1 | 5): Principal => ({ kind: 'agent', id: `agent:${slug}`, grants: ['test_denyable', 'manage_workspace'], autonomy, scope: { orgId: ORG } });
const PERSON: Principal = { kind: 'user', id: 'usr-lili', role: 'admin', scope: { orgId: ORG } } as Principal;

/**
 * Set the lists: the workspace's on the project row, each agent's on its row.
 * @param workspace - `defaults.grants.deny` as applied, or null for none.
 * @param agents - Each agent's `harness.grants.deny` by slug.
 */
async function setLists(workspace: string[] | null, agents: Record<string, string[]> = {}): Promise<void> {
  await db.update(projectSchema).set({ grantsDeny: workspace }).where(eq(projectSchema.id, ORG));
  await db.delete(agentSchema);
  for (const slug of [AGENT_SLUG, OTHER_AGENT_SLUG]) {
    await db.insert(agentSchema).values({ orgId: ORG, slug, name: slug, systemPrompt: 'Be useful.', harnessConfig: { grants: { deny: agents[slug] ?? [] } } } as never);
  }
}

/**
 * Propose the test action.
 * @param principal - Who proposes.
 * @param extra - Extra proposal fields.
 * @param extra.agentSlug - The agent a person's ask went through.
 */
const propose = (principal: Principal, extra: { agentSlug?: string } = {}) => proposeAction({
  orgId: ORG,
  actionId: 'test.denyable',
  input: { value: 'hello' },
  principal,
  invokedBy: principal.id,
  proposal: extra.agentSlug ? { agentSlug: extra.agentSlug, suggestedDecision: null, suggestedDecisionReason: null } : undefined,
});

/** The run rows written in this workspace. */
const runs = () => db.select().from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));

beforeEach(async () => {
  await db.delete(actionRunSchema);
  await db.insert(tenantAccountSchema).values({ id: 'acct-deny', name: 'Northwind', slug: 'northwind-deny' }).onConflictDoNothing();
  await db.insert(projectSchema).values({ id: ORG, accountId: 'acct-deny', slug: 'northwind-deny', name: 'Northwind' }).onConflictDoNothing();
  await setLists(null);
  executed = 0;
  undone = 0;
});

afterAll(async () => {
  await db.delete(actionRunSchema);
  await db.delete(agentSchema);
});

describe('propose', () => {
  it('refuses an agent\'s denied action with the sentence naming the entry and its list, and writes no run', async () => {
    await setLists(null, { [AGENT_SLUG]: ['test.denyable'] });

    const refusal = await propose(agentPrincipal(AGENT_SLUG, 5)).catch(e => e);

    expect(refusal).toBeInstanceOf(ActionError);
    expect(refusal.code).toBe('FORBIDDEN');
    expect(refusal.message).toContain('Not allowed to run test.denyable');
    expect(refusal.message).toContain('"test.denyable" is on the deny list of the agent support-lead');
    expect(await runs()).toEqual([]);
    expect(executed).toBe(0);
  });

  it('refuses even an agent granted everything: the deny wins over grants', async () => {
    await setLists(['test_denyable']);

    const star: Principal = { kind: 'agent', id: `agent:${AGENT_SLUG}`, grants: ['*'], autonomy: 5, scope: { orgId: ORG } };

    await expect(propose(star)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await runs()).toEqual([]);
  });

  it('the workspace list refuses a person, and says it is the workspace\'s', async () => {
    await setLists(['test.denyable']);

    const refusal = await propose(PERSON).catch(e => e);

    expect(refusal.code).toBe('FORBIDDEN');
    expect(refusal.message).toContain('is on the workspace\'s deny list');
    expect(await runs()).toEqual([]);
  });

  it('an agent\'s list does not refuse a person, unless the proposal names that agent', async () => {
    await setLists(null, { [AGENT_SLUG]: ['test.denyable'] });

    const direct = await propose(PERSON);

    expect(direct.status).toBe('done');
    expect(executed).toBe(1);

    await expect(propose(PERSON, { agentSlug: AGENT_SLUG })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(executed).toBe(1);
  });

  it('one agent\'s list does not refuse another agent', async () => {
    await setLists(null, { [AGENT_SLUG]: ['test.denyable'] });

    const out = await propose(agentPrincipal(OTHER_AGENT_SLUG, 5));

    expect(out.status).toBe('done');
  });

  it('a flow with no agent (agent:workflow, actingAgent null) is not read as an agent slugged workflow', async () => {
    await setLists(null);
    await db.insert(agentSchema).values({ orgId: ORG, slug: 'workflow', name: 'workflow', systemPrompt: 'Be useful.', harnessConfig: { grants: { deny: ['test.denyable'] } } } as never);
    const flow: Principal = { kind: 'agent', id: 'agent:workflow', grants: ['*'], autonomy: 5, scope: { orgId: ORG } } as Principal;
    const asFlow = (actingAgent?: null) => proposeAction({ orgId: ORG, actionId: 'test.denyable', input: { value: 'hello' }, principal: flow, invokedBy: 'workflow:northwind/none', internal: true, ...(actingAgent === null ? { actingAgent } : {}) });

    await expect(asFlow(null)).resolves.toMatchObject({ runId: expect.any(Number) });
    await expect(asFlow()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses an org.change of the denied kind only (org.change.hire_agent)', async () => {
    await setLists(['org.change.hire_agent']);

    const base = { headline: 'Change the team', reason: 'Because the evidence says so.' };
    const hire = proposeAction({ orgId: ORG, actionId: 'org.change', input: { ...base, change: { kind: 'hire_agent', catalogSlug: 'analyst', dailyCents: 500 } }, principal: PERSON });
    const retire = proposeAction({ orgId: ORG, actionId: 'org.change', input: { ...base, change: { kind: 'retire_agent', agentSlug: 'scout' } }, principal: PERSON });

    await expect(hire).rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('"org.change.hire_agent"') });
    expect((await retire).status).toBe('done');
  });

  it('with no list anywhere, behaves as before: an agent at autonomy 5 runs, at 1 waits', async () => {
    const auto = await propose(agentPrincipal(AGENT_SLUG, 5));
    const waits = await propose({ ...agentPrincipal(AGENT_SLUG, 1), id: 'agent:other-writer' });

    expect(auto.status).toBe('done');
    expect(auto.result).toMatchObject({ echoed: 'hello' });
    expect(waits.status).toBe('pending');
    expect(executed).toBe(1);
  });
});

describe('execute and undo read the lists again', () => {
  it('refuses to approve a run filed before the deny, and leaves it pending', async () => {
    const filed = await propose(agentPrincipal(AGENT_SLUG, 1));

    expect(filed.status).toBe('pending');

    await setLists(null, { [AGENT_SLUG]: ['test_denyable'] });

    const refusal = await executeAction(filed.runId, ORG, { reviewedBy: 'usr-lili' }).catch(e => e);

    expect(refusal).toBeInstanceOf(ActionError);
    expect(refusal.code).toBe('FORBIDDEN');
    expect(refusal.message).toContain('"test_denyable"');
    expect(executed).toBe(0);

    const [row] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, filed.runId));

    expect(row!.status).toBe('pending');
  });

  it('the workspace list refuses approval of a pending run too', async () => {
    const filed = await propose(agentPrincipal(AGENT_SLUG, 1));
    await setLists(['test']);

    await expect(executeAction(filed.runId, ORG, { reviewedBy: 'usr-lili' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(executed).toBe(0);
  });

  it('with no list, the same pending run approves and executes', async () => {
    const filed = await propose(agentPrincipal(AGENT_SLUG, 1));

    const done = await executeAction(filed.runId, ORG, { reviewedBy: 'usr-lili' });

    expect(done.status).toBe('done');
    expect(executed).toBe(1);
  });

  it('refuses an edit of a denied run before saving it, so the run keeps what was filed', async () => {
    const filed = await propose(agentPrincipal(AGENT_SLUG, 1));
    await setLists(['test.denyable']);

    const refusal = await updateActionInput(filed.runId, ORG, { value: 'edited' }).catch(e => e);

    expect(refusal).toBeInstanceOf(ActionError);
    expect(refusal.code).toBe('FORBIDDEN');

    const [row] = await runs();

    expect(row!.input).toMatchObject({ value: 'hello' });
  });

  it('refuses to undo a done run after the deny, and does not run the undo', async () => {
    const ran = await propose(agentPrincipal(AGENT_SLUG, 5));

    expect(ran.status).toBe('done');

    await setLists(['test.denyable']);

    await expect(undoAction(ran.runId, ORG, { by: 'usr-lili' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(undone).toBe(0);

    const [row] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, ran.runId));

    expect(row!.status).toBe('done');
  });

  it('undoes a done run when nothing is denied', async () => {
    const ran = await propose(agentPrincipal(AGENT_SLUG, 5));

    const out = await undoAction(ran.runId, ORG, { by: 'usr-lili' });

    expect(out.status).toBe('undone');
    expect(undone).toBe(1);
  });
});

describe('willExecuteOnItsOwn', () => {
  it('is true for an agent that may run it, false once the action is denied', async () => {
    const opts = { orgId: ORG, actionId: 'test.denyable', input: { value: 'x' }, principal: agentPrincipal(AGENT_SLUG, 5) };

    expect(await willExecuteOnItsOwn(opts)).toBe(true);

    await setLists(null, { [AGENT_SLUG]: ['test.denyable'] });

    expect(await willExecuteOnItsOwn(opts)).toBe(false);
  });
});
