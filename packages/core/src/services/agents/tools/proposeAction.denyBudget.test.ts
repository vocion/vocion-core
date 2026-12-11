/**
 * A denied action is refused with its deny-list sentence before the proposal
 * budget counts it: the budget would otherwise ask an agent on its own
 * schedule to withdraw a card to make room for a proposal that cannot file.
 */
import type { RuntimeContext } from '../types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

vi.mock('@/services/ActionService', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/ActionService')>()),
  proposeAction: vi.fn(async () => ({ runId: 77, status: 'pending', outcome: 'created' })),
  willExecuteOnItsOwn: vi.fn(async () => false),
}));

const BUDGET_REFUSAL = 'Refused: you already have 5 proposals waiting in Review.';
vi.mock('@/services/proposals/ProposalBudgetService', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/proposals/ProposalBudgetService')>()),
  checkProposalBudget: vi.fn(async () => ({ ok: false, message: BUDGET_REFUSAL })),
}));

const { proposeAction } = await import('@/services/ActionService');
const { checkProposalBudget } = await import('@/services/proposals/ProposalBudgetService');
const { runProposal } = await import('./proposeAction');

const filing = {
  actionId: 'objects.propose_candidate',
  input: { objectType: 'repo', title: 'northwind/send-api', fields: { url: 'https://github.example/northwind/send-api' }, dedupOn: ['slug'] },
  confidence: 0.85,
  rationale: 'The person named this repository.',
  suggestedDecision: 'approve' as const,
  suggestedDecisionReason: 'They asked for it.',
};

/**
 * An agent on its own schedule (a mission run, no person's turn), with the given lists.
 * @param denyLists - The lists the turn read, if any.
 */
function scheduleCtx(denyLists?: RuntimeContext['denyLists']): RuntimeContext {
  return { orgId: 'org_deny_budget', userId: 'usr-jamie', agentSlug: 'product-manager', missionRunId: 9, connectorSources: [], objectTypeSlugs: ['repo'], turnMessage: '', emit: () => {}, denyLists } as unknown as RuntimeContext;
}

describe('a denied action proposed by an agent on its own schedule', () => {
  beforeEach(() => {
    vi.mocked(proposeAction).mockClear();
    vi.mocked(checkProposalBudget).mockClear();
  });

  it('gets the deny sentence, and the budget is never asked', async () => {
    const out = await runProposal(scheduleCtx({ workspace: [], agent: ['objects.propose_candidate'], agentSlug: 'product-manager' }), filing, { tool: 'propose_action' });

    expect(out).toContain('Not allowed to run objects.propose_candidate');
    expect(out).toContain('is on the deny list of the agent product-manager');
    expect(out).toContain('"objects.propose_candidate"');
    expect(out).not.toContain(BUDGET_REFUSAL);
    expect(checkProposalBudget).not.toHaveBeenCalled();
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('names the workspace list when that one denies it', async () => {
    const out = await runProposal(scheduleCtx({ workspace: ['objects'], agent: [], agentSlug: 'product-manager' }), filing, { tool: 'propose_action' });

    expect(out).toContain(`"objects" is on the workspace's deny list`);
    expect(checkProposalBudget).not.toHaveBeenCalled();
  });

  it('control: with nothing denied the budget refuses as before', async () => {
    const out = await runProposal(scheduleCtx(), filing, { tool: 'propose_action' });

    expect(out).toBe(BUDGET_REFUSAL);
    expect(checkProposalBudget).toHaveBeenCalledTimes(1);
  });
});
