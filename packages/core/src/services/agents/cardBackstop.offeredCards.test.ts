/**
 * The zero-card backstop honours an agent's card list (`harness.recommendActions`).
 *
 * The pass writes its cards without calling recommend_action, so the tool's
 * own refusal never reaches it: the list has to hold in the pass's deps. The
 * rules under test: the list pass is shown only listed actions, a card for
 * any other action is refused before it goes up, and a filing the agent may
 * not offer is never typed or drafted (a refused filing would otherwise go up
 * as a "Draft needed" card). An agent with no list keeps all of it.
 * Fictional fixtures.
 */
import type { FilingType } from './tools/fileRecord';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/libs/Langfuse', () => ({
  createLangfuseCallback: vi.fn(() => ({ handler: {}, trace: { id: 't', update: vi.fn() } })),
  flushTraces: vi.fn(async () => {}),
}));

const { realCardBackstopDeps } = await import('./cardBackstop');

const ORG = 'org_card_list';

const FEATURE_REQUEST: FilingType = {
  slug: 'feature-request',
  label: 'Feature request',
  toolName: 'file_feature_request',
  properties: {},
  required: [],
  dedupOn: [],
  titleIsField: true,
  schema: null,
};

const EMAIL = { to: 'member@northwind.example', subject: 'Your refund', body: 'We refunded the second charge.', draft: true };

/**
 * The pass's deps for a support agent that can file feature requests.
 * @param harnessConfig - The agent's harness (its card list, if any).
 */
function depsFor(harnessConfig: Record<string, unknown>) {
  return realCardBackstopDeps({
    ctx: {
      orgId: ORG,
      agentSlug: 'support-lead',
      connectorSources: ['zendesk', 'gmail'],
      sourceKinds: { zendesk: 'zendesk', gmail: 'gmail' },
      objectTypeSlugs: ['feature-request'],
      filingTypes: [FEATURE_REQUEST],
      harnessConfig,
    } as never,
    orgId: ORG,
    agentSlug: 'support-lead',
    emit: () => {},
  });
}

describe('the card backstop for an agent that lists its cards', () => {
  it('shows the list pass only the listed actions', async () => {
    const deps = await depsFor({ recommendActions: ['zendesk.create_ticket'] });

    expect(deps.actionCatalog()).toContain('zendesk.create_ticket');
    expect(deps.actionCatalog()).not.toContain('gmail.send');
    expect(deps.hasAction('zendesk.create_ticket')).toBe(true);
    expect(deps.hasAction('gmail.send')).toBe(false);
  });

  it('refuses a card for an action outside the list before it goes up', async () => {
    const deps = await depsFor({ recommendActions: ['zendesk.create_ticket'] });

    expect(await deps.precheck('gmail.send', EMAIL)).toContain('does not offer "gmail.send"');
  });

  it('never types or drafts a filing the agent may not offer', async () => {
    const deps = await depsFor({ recommendActions: ['zendesk.create_ticket'] });

    expect(deps.filingTool?.('feature-request')).toBeUndefined();
  });
});

describe('the card backstop for an agent with no list', () => {
  it('keeps every action, its cards and its filings, as before the field existed', async () => {
    const deps = await depsFor({});

    expect(deps.actionCatalog()).toContain('gmail.send');
    expect(deps.hasAction('gmail.send')).toBe(true);
    expect(await deps.precheck('gmail.send', EMAIL)).toBeUndefined();
    expect(deps.filingTool?.('feature-request')).toBeDefined();
  });
});
