/**
 * The card pass and the grants deny list: it writes cards without calling
 * recommend_action, so it refuses a denied action itself, leaves it out of the
 * catalog it lists from, and still carries an undenied one.
 * Fictional fixtures (Northwind).
 */
import type { DenyLists } from '@/libs/actions/denyMatch';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/libs/Langfuse', () => ({
  createLangfuseCallback: vi.fn(() => ({ handler: {}, trace: { id: 't', update: vi.fn() } })),
  flushTraces: vi.fn(async () => {}),
}));

const { realCardBackstopDeps } = await import('./cardBackstop');

const ORG = 'org_card_deny';
const REVERT = { url: 'https://github.com/northwind/relay-api/pull/88', reason: 'Every signed-in route returns 500 since this deploy.' };
const MAIL = { to: 'ops@northwind.example', subject: 'Update', body: 'Shipped.', draft: true };

/**
 * The pass's deps for a person's turn carrying these lists.
 * @param denyLists - The turn's lists.
 */
function depsWith(denyLists?: DenyLists) {
  return realCardBackstopDeps({ ctx: { orgId: ORG, agentSlug: 'product-manager', userId: 'usr_dana', denyLists } as never, orgId: ORG, agentSlug: 'product-manager', userId: 'usr_dana', emit: () => {} });
}

describe('the card pass with a deny list', () => {
  it('refuses a card for a denied action with the deny sentence, naming the list', async () => {
    const deps = await depsWith({ workspace: ['gmail'], agent: [], agentSlug: 'product-manager' });

    const reason = await deps.precheck('gmail.send', MAIL);

    expect(reason).toContain('Not allowed to run gmail.send');
    expect(reason).toContain('"gmail" is on the workspace\'s deny list');
  });

  it('names the agent\'s list when the agent denies it', async () => {
    const deps = await depsWith({ workspace: [], agent: ['gmail.send'], agentSlug: 'product-manager' });

    expect(await deps.precheck('gmail.send', MAIL)).toContain('deny list of the agent product-manager');
  });

  it('does not list a denied action to choose cards from, and does not accept it by id', async () => {
    const deps = await depsWith({ workspace: ['github'], agent: [], agentSlug: 'product-manager' });

    expect(deps.actionCatalog()).not.toContain('github.revert_pull');
    expect(deps.actionCatalog()).toContain('gmail.send');
    expect(deps.hasAction('github.revert_pull')).toBe(false);
    expect(deps.hasAction('gmail.send')).toBe(true);
  });

  it('still carries an action nothing denies: the denied one does not take it down', async () => {
    const deps = await depsWith({ workspace: ['gmail'], agent: [], agentSlug: 'product-manager' });

    expect(await deps.precheck('github.revert_pull', REVERT)).toBeUndefined();
    expect(deps.hasAction('github.revert_pull')).toBe(true);
  });

  it('behaves as before with no lists on the turn', async () => {
    const deps = await depsWith(undefined);

    expect(await deps.precheck('github.revert_pull', REVERT)).toBeUndefined();
    expect(deps.hasAction('gmail.send')).toBe(true);
  });
});
