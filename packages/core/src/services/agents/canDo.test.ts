import { describe, expect, it, vi } from 'vitest';
import { CAN_DO_RULE, canDoActions, canDoNudge, failedStepsLine, toolThatPutsUp, triedNoAct, worthCheckingCanDo } from './canDo';

vi.mock('@/services/budget/chargeModelCall', () => ({ chargeModelCall: vi.fn(async () => undefined) }));
// Whether the workspace has third-party live chat on, as `third_party_live_chat.start`'s precheck reads it.
const thirdPartyLiveChat = vi.hoisted(() => ({ on: true }));
vi.mock('@/services/thirdPartyLiveChat/sources', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/thirdPartyLiveChat/sources')>()),
  enabledThirdPartyLiveChatSource: async () => (thirdPartyLiveChat.on ? { slug: 'zendesk' } : null),
}));

const { readUnableClaim } = await import('./turnJudge');

/**
 * A model bound to the one report tool, answering with these fields.
 * @param args - The fields it reports.
 */
function modelSaying(args: Record<string, unknown>) {
  return {
    bindTools: (tools: Array<{ name: string }>) => ({ invoke: async () => ({ tool_calls: [{ name: tools[0]!.name, args }] }) }),
  } as never;
}

/**
 * Keep what a model was asked, then answer with the report tool.
 * @param heard - Filled with each message's text, in order.
 * @param name - The report tool's name.
 * @param args - The fields it reports.
 * @param messages - What the model was sent.
 */
function hearAndReport(heard: string[], name: string, args: Record<string, unknown>, messages: Array<{ content: unknown }>) {
  heard.push(...messages.map(message => String(message.content)));
  return { tool_calls: [{ name, args }] };
}

/**
 * The same model, keeping what it was asked so a test can read the prompt.
 * @param args - The fields it reports.
 * @param heard - Filled with each message's text, in order.
 */
function modelHearing(args: Record<string, unknown>, heard: string[]) {
  return {
    bindTools: (tools: Array<{ name: string }>) => ({ invoke: async (messages: Array<{ content: unknown }>) => hearAndReport(heard, tools[0]!.name, args, messages) }),
  } as never;
}

const ACTIONS = [{ id: 'hubspot.update', line: 'Update a HubSpot record.' }, { id: 'gmail.send', line: 'Send an email.' }];
const turn = { personTurn: true, refused: false, handedOff: false, writes: 0, asks: 'change', reply: 'I can\'t execute the CRM update directly in this session.', already: false };

describe('can before can\'t (a HubSpot deal update, 2026-10-28)', () => {
  it('reads a person\'s act-turn that wrote nothing and said something', () => {
    expect(worthCheckingCanDo(turn)).toBe(true);
    expect(worthCheckingCanDo({ ...turn, asks: 'answer' })).toBe(false);
    expect(worthCheckingCanDo({ ...turn, writes: 1 })).toBe(false);
    expect(worthCheckingCanDo({ ...turn, handedOff: true })).toBe(false);
    expect(worthCheckingCanDo({ ...turn, already: true })).toBe(false);
    expect(worthCheckingCanDo({ ...turn, personTurn: false })).toBe(false);
  });

  it('takes the model\'s reading, and only an action the turn has', async () => {
    expect(await readUnableClaim({ orgId: 'org_judge', message: 'Move Northwind renewal to contract sent', reply: turn.reply, actions: ACTIONS }, modelSaying({ claims_unable: true, action_id: 'hubspot.update' }))).toEqual({ claims_unable: true, action_id: 'hubspot.update' });
    expect(await readUnableClaim({ orgId: 'org_judge', message: 'x', reply: turn.reply, actions: ACTIONS }, modelSaying({ claims_unable: true, action_id: 'made.up' }))).toEqual({ claims_unable: true, action_id: null });
    expect(await readUnableClaim({ orgId: 'org_judge', message: 'x', reply: '', actions: ACTIONS }, modelSaying({ claims_unable: true, action_id: 'hubspot.update' }))).toEqual({ claims_unable: false, action_id: null });
  });

  it('nudges with the action and the steps that failed, never "I can\'t"', () => {
    const nudge = canDoNudge('hubspot.update', [{ tool: 'mcp_call', message: 'tool not found: hubspot_update_deal' }, { tool: 'mcp_call', message: 'tool not found: hubspot_update_deal' }]);

    expect(nudge).toContain('propose_action (action_id "hubspot.update")');
    expect(nudge).toContain('- mcp_call: tool not found: hubspot_update_deal');
    expect(failedStepsLine([{ tool: 'a', message: 'x' }, { tool: 'a', message: 'x' }]).split('\n')).toHaveLength(1);
    expect(CAN_DO_RULE).toMatch(/tool search/);
  });

  it('tells the read when the turn tried nothing, so an old failure is not taken for a real one (a ticket hand-off, 2026-12-01)', async () => {
    const ask = { orgId: 'org_judge', message: 'i need to create another ticket', reply: 'The ticket system is failing on my end right now. Both attempts earlier hit the same error.', actions: [{ id: 'zendesk.create_ticket', line: 'Open a support ticket.' }] };
    const idle: string[] = [];
    const busy: string[] = [];

    await readUnableClaim({ ...ask, triedNothing: true }, modelHearing({ claims_unable: true, action_id: 'zendesk.create_ticket' }, idle));
    await readUnableClaim({ ...ask, triedNothing: false }, modelHearing({ claims_unable: false, action_id: null }, busy));

    expect(idle.join('\n')).toContain('tried no action on this turn');
    expect(idle.join('\n')).toContain('IS a claim that it cannot');
    expect(busy.join('\n')).not.toContain('tried no action on this turn');
  });

  it('counts a turn as having tried nothing when it only looked things up, and as having tried when it put an action up or a step failed', () => {
    expect(triedNoAct([], [])).toBe(true);
    expect(triedNoAct([{ tool: 'search_knowledge' }, { tool: 'read_record' }], [])).toBe(true);
    expect(triedNoAct([{ tool: 'search_knowledge' }, { tool: 'recommend_action' }], [])).toBe(false);
    expect(triedNoAct([{ tool: 'propose_action' }], [])).toBe(false);
    expect(triedNoAct([{ tool: 'search_knowledge' }], [{ tool: 'search_knowledge', message: 'timed out' }])).toBe(false);
  });

  it('puts a card action up with recommend_action and proposes any other', () => {
    expect(toolThatPutsUp(true)).toBe('recommend_action');
    expect(toolThatPutsUp(false)).toBe('propose_action');
  });

  it('nudges a card action through the tool that puts it up, and says an old failure is no reason not to try', () => {
    const again = canDoNudge('zendesk.create_ticket', [], { tool: 'recommend_action', triedNothing: true });

    expect(again).toContain('recommend_action (action_id "zendesk.create_ticket")');
    expect(again).not.toContain('propose_action');
    expect(again).toContain('the person is asking again, so try it again now');
    expect(canDoNudge('hubspot.update', [{ tool: 'mcp_call', message: 'tool not found' }])).not.toContain('asking again');
  });
});

describe('the actions the can-do read checks a reply against', () => {
  const scope = { connectorSources: ['zendesk'], sourceKinds: { zendesk: 'zendesk' } };

  it('leaves out Chat with a rep in a turn that hands nobody cards to tap, so no second run is spent on a card that would be refused', async () => {
    const ids = (await canDoActions({ orgId: 'org_cando', endUserCards: false, scope })).map(action => action.id);

    expect(ids).not.toContain('third_party_live_chat.start');
    expect(ids).toContain('zendesk.create_ticket');
  });

  it('keeps Chat with a rep in a turn that hands its end user cards to tap', async () => {
    const ids = (await canDoActions({ orgId: 'org_cando', endUserCards: true, scope })).map(action => action.id);

    expect(ids).toContain('third_party_live_chat.start');
  });

  it('leaves out Chat with a rep in a card turn while third-party live chat is off, since its card would be refused', async () => {
    thirdPartyLiveChat.on = false;
    const ids = (await canDoActions({ orgId: 'org_cando', endUserCards: true, scope })).map(action => action.id);
    thirdPartyLiveChat.on = true;

    expect(ids).not.toContain('third_party_live_chat.start');
    expect(ids).toContain('zendesk.create_ticket');
  });
});
