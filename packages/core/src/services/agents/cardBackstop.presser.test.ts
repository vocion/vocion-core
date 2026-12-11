/**
 * A card is checked as the person who presses it (conversation 411, 2026-10-01).
 * "Fix this, now" on a production outage: the PM's revert card was refused as
 * "the pipeline's own move" because it was checked as the PM seat, though
 * pressing it proposes the revert as the person. Fictional fixtures.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/libs/Langfuse', () => ({
  createLangfuseCallback: vi.fn(() => ({ handler: {}, trace: { id: 't', update: vi.fn() } })),
  flushTraces: vi.fn(async () => {}),
}));

// Whether the workspace has third-party live chat on, as `third_party_live_chat.start`'s precheck reads it.
const thirdPartyLiveChat = vi.hoisted(() => ({ on: true }));
vi.mock('@/services/thirdPartyLiveChat/sources', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/thirdPartyLiveChat/sources')>()),
  enabledThirdPartyLiveChatSource: async () => (thirdPartyLiveChat.on ? { slug: 'zendesk' } : null),
}));

const { db } = await import('@/libs/DB');
const { agentSchema } = await import('@/models/Schema');
const { realCardBackstopDeps } = await import('./cardBackstop');

const ORG = 'org_card_presser';
const REVERT = { url: 'https://github.com/northwind/relay-api/pull/88', reason: 'Every signed-in route returns 500 since this deploy.' };

describe('the card pass checks a card as the person who presses it', () => {
  it('puts up a pipeline card in a person\'s turn, and refuses it on the seat\'s own schedule', async () => {
    await db.insert(agentSchema).values({ orgId: ORG, slug: 'release-engineer', name: 'Release engineer', systemPrompt: 'x', harnessConfig: { grantTools: ['github.revert_pull'] } } as never);
    const deps = (ctx: Record<string, unknown>) => realCardBackstopDeps({ ctx: { orgId: ORG, agentSlug: 'product-manager', ...ctx } as never, orgId: ORG, agentSlug: 'product-manager', emit: () => {} });

    expect(await (await deps({ userId: 'usr_dana' })).precheck('github.revert_pull', REVERT)).toBeUndefined();
    expect(await (await deps({})).precheck('github.revert_pull', REVERT)).toMatch(/the pipeline's own move/);
    expect(await (await deps({ userId: 'usr_dana', missionRunId: 7 })).precheck('github.revert_pull', REVERT)).toMatch(/the pipeline's own move/);
  });
});

describe('the card pass offers Chat with a rep only where an end user can tap it', () => {
  it('leaves it out of a turn that hands nobody cards to tap, and keeps it in one that does', async () => {
    const deps = (ctx: Record<string, unknown>) => realCardBackstopDeps({ ctx: { orgId: ORG, agentSlug: 'support-lead', ...ctx } as never, orgId: ORG, agentSlug: 'support-lead', emit: () => {} });

    const inDashboard = await deps({ conversationId: 41 });
    const inMission = await deps({ missionRunId: 7 });
    const inCardTurn = await deps({ conversationId: 42, endUserCards: true });

    expect(inDashboard.actionCatalog()).not.toContain('third_party_live_chat.start');
    expect(inDashboard.hasAction('third_party_live_chat.start')).toBe(false);
    expect(inDashboard.hasAction('zendesk.create_ticket')).toBe(true);
    expect(inMission.hasAction('third_party_live_chat.start')).toBe(false);
    expect(inCardTurn.actionCatalog()).toContain('third_party_live_chat.start');
    expect(inCardTurn.hasAction('third_party_live_chat.start')).toBe(true);
  });

  it('leaves it out of a card turn while third-party live chat is off, so no model call is spent on a card that would be refused', async () => {
    thirdPartyLiveChat.on = false;
    const deps = await realCardBackstopDeps({ ctx: { orgId: ORG, agentSlug: 'support-lead', conversationId: 42, endUserCards: true } as never, orgId: ORG, agentSlug: 'support-lead', emit: () => {} });
    thirdPartyLiveChat.on = true;

    expect(deps.actionCatalog()).not.toContain('third_party_live_chat.start');
    expect(deps.hasAction('third_party_live_chat.start')).toBe(false);
    expect(deps.hasAction('zendesk.create_ticket')).toBe(true);
  });
});
