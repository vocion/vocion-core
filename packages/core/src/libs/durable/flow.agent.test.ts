/**
 * Who a flow's `do` steps are credited to: the agent the flow names, so that
 * agent's grants deny list applies, else `agent:workflow` with no acting
 * agent, so only the workspace's list applies. Fixtures are fictional (Northwind).
 */
import type { Flow, FlowEffects } from './flow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowSchema, productionFlowEffects, runFlow } from './flow';
import { defineDurable, durable } from './index';
import { memoryRunResult, resetMemoryEngine } from './memory';

vi.mock('@/libs/DB');

const proposeAction = vi.hoisted(() => vi.fn());
vi.mock('@/services/ActionService', () => ({ proposeAction }));

const agentExists = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/services/grants/denyLists', () => ({ agentExists }));

let n = 0;

/**
 * Run a flow once and return the agent slugs its `do` step was run for.
 * @param flow - The flow.
 * @param input - The run's input.
 */
async function agentSlugsSeen(flow: Flow, input: Record<string, unknown>): Promise<Array<string | null>> {
  const seen: Array<string | null> = [];
  const effects: FlowEffects = {
    runAction: async (_orgId, _actionId, _input, _by, agentSlug) => {
      seen.push(agentSlug);
      return { status: 'done', result: {}, error: null };
    },
  };
  const name = `test.flow.agent.${n++}`;
  defineDurable({ name, run: (ctx, started: { orgId: string; flowRef: string; flow: Flow; input: Record<string, unknown> }) => runFlow(ctx, started, effects) });
  const id = `org_flow_agent:${n}`;
  await durable().start(name, id, { orgId: 'org_flow_agent', flowRef: 'northwind/test', flow, input });
  await memoryRunResult(id);
  return seen;
}

const STEPS = [{ do: 'northwind.record', input: {} }, { end: { stage: 'done' } }];

afterEach(() => {
  resetMemoryEngine();
  proposeAction.mockReset();
});

describe('Flow.agent reaches the action effect', () => {
  it('a templated agent is filled from the input and passed as the slug', async () => {
    const flow = FlowSchema.parse({ name: 'northwind/agent', agent: '{{input.agent}}', steps: STEPS });

    expect(await agentSlugsSeen(flow, { agent: 'support-lead' })).toEqual(['support-lead']);
  });

  it('a flow naming no agent passes null', async () => {
    const flow = FlowSchema.parse({ name: 'northwind/none', steps: STEPS });

    expect(await agentSlugsSeen(flow, { agent: 'support-lead' })).toEqual([null]);
  });

  it('an agent value that is not a slug refuses the step rather than run it without that agent\'s deny list', async () => {
    const flow = FlowSchema.parse({ name: 'northwind/odd', agent: '{{input.agent}}', steps: STEPS });

    expect(await agentSlugsSeen(flow, { agent: 'a b/../c' })).toEqual([]);
  });

  it('a templated agent that fills to nothing refuses the step too', async () => {
    const flow = FlowSchema.parse({ name: 'northwind/missing', agent: '{{input.agent}}', steps: STEPS });

    expect(await agentSlugsSeen(flow, {})).toEqual([]);
  });
});

describe('productionFlowEffects.runAction credits the run', () => {
  it('to agent:<slug>, and names the agent on the proposal so approve and undo read its list', async () => {
    proposeAction.mockResolvedValue({ status: 'done', result: { ok: true } });

    const out = await productionFlowEffects.runAction('org_flow_agent', 'gmail.send', { to: 'ops@kestrel.example' }, 'workflow:northwind/agent', 'support-lead');
    const args = proposeAction.mock.calls[0]![0];

    expect(args.principal.id).toBe('agent:support-lead');
    expect(args.proposal.agentSlug).toBe('support-lead');
    expect(args.invokedBy).toBe('workflow:northwind/agent');
    expect(out).toEqual({ status: 'done', result: { ok: true }, error: null });
  });

  it('to agent:workflow as before when the flow names none, telling the deny check no agent acts', async () => {
    proposeAction.mockResolvedValue({ status: 'done', result: {} });

    await productionFlowEffects.runAction('org_flow_agent', 'gmail.send', {}, 'workflow:northwind/none', null);
    const args = proposeAction.mock.calls[0]![0];

    expect(args.principal.id).toBe('agent:workflow');
    expect(args.actingAgent).toBeNull();
    expect(args.proposal).toBeUndefined();
  });

  it('keeps the flow\'s own grants and autonomy whoever it acts as', async () => {
    proposeAction.mockResolvedValue({ status: 'done', result: {} });

    await productionFlowEffects.runAction('org_flow_agent', 'gmail.send', {}, 'by', 'support-lead');
    const { principal } = proposeAction.mock.calls[0]![0];

    expect(principal).toMatchObject({ grants: ['*'], autonomy: 5 });
  });

  it('a step\'s by: agent:<other> is invoked as the flow\'s agent, so approve and undo read the same list', async () => {
    proposeAction.mockResolvedValue({ status: 'pending', result: null });

    await productionFlowEffects.runAction('org_flow_agent', 'gmail.send', {}, 'agent:scout', 'support-lead');

    expect(proposeAction.mock.calls[0]![0].invokedBy).toBe('agent:support-lead');
  });

  it('with no agent on the flow, a step\'s by: agent:<other> is the acting agent at propose, as at approve', async () => {
    proposeAction.mockResolvedValue({ status: 'pending', result: null });

    await productionFlowEffects.runAction('org_flow_agent', 'gmail.send', {}, 'agent:scout', null);

    expect(proposeAction.mock.calls[0]![0].invokedBy).toBe('agent:scout');
    expect(proposeAction.mock.calls[0]![0].actingAgent).toBe('scout');
  });

  it('refuses a slug the workspace has no agent for, without proposing anything', async () => {
    agentExists.mockResolvedValueOnce(false);

    const out = await productionFlowEffects.runAction('org_flow_agent', 'northwind.record', {}, 'by', 'support-lad');

    expect(out.status).toBe('refused');
    expect(out.error).toContain('no agent by that name');
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('reports a deny-list refusal as a refused step carrying the sentence', async () => {
    proposeAction.mockRejectedValue(new Error('Not allowed to run gmail.send: "gmail" is on the workspace\'s deny list'));

    const out = await productionFlowEffects.runAction('org_flow_agent', 'gmail.send', {}, 'by', null);

    expect(out.status).toBe('refused');
    expect(out.error).toContain('deny list');
  });
});
