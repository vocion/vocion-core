/**
 * `recommend_action` for an action an end user runs by tapping its card.
 *
 * The rule under test: a card-runnable action (`cardRunnable`, today
 * `zendesk.create_ticket`) is always put up as a card, even when the turn's
 * words read as the person asking for exactly that action. The shortcut that
 * runs such a request at once (`personSaidToDecide`, then `runProposal`) has
 * no tap and so no `ctx.caller`, and a card-runnable action runs only for the
 * person who tapped. Before this, an end user's "can I talk to someone?" on an
 * `ask_workspace` turn ran the ticket at once, it failed for want of a caller,
 * and the user got no card.
 */
import type { AgentEvent, RuntimeContext } from '../types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const runProposal = vi.hoisted(() => vi.fn(async () => 'ran as the person'));
vi.mock('./proposeAction', () => ({ runProposal }));
// Whether the workspace has third-party live chat on, as `third_party_live_chat.start`'s precheck reads it.
const thirdPartyLiveChat = vi.hoisted(() => ({ on: true }));
vi.mock('@/services/thirdPartyLiveChat/sources', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/thirdPartyLiveChat/sources')>()),
  enabledThirdPartyLiveChatSource: async () => (thirdPartyLiveChat.on ? { slug: 'zendesk' } : null),
}));
// The person's words read as "do exactly this", unless a test says otherwise.
const consent = vi.hoisted(() => ({ said: true }));
vi.mock('../owedDecision', () => ({ personSaidToDecide: async () => ({ said: consent.said }) }));

const { recommendActionTool } = await import('./recommendAction');

/** The langchain tool union's overloads defeat direct .invoke() typing. */
type Invokable = { invoke: (input: Record<string, unknown>) => Promise<string> };

function ctxWithSink(sink: AgentEvent[]): RuntimeContext {
  return {
    orgId: 'org_rec',
    userId: 'token:7',
    agentSlug: 'support-lead',
    conversationId: 31,
    // An app's ask_workspace turn that asked for end-user cards.
    endUserCards: true,
    connectorSources: ['zendesk'],
    sourceKinds: { zendesk: 'zendesk' },
    objectTypeSlugs: [],
    searchConfig: {},
    harnessConfig: {},
    emit: (event: AgentEvent) => {
      sink.push(event);
    },
    citationSeq: { current: 0 },
  } as unknown as RuntimeContext;
}

describe('recommend_action for a card an end user taps', () => {
  beforeEach(() => {
    runProposal.mockClear();
    consent.said = true;
  });

  it('puts up the ticket card instead of running it, even when the words ask for it', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWithSink(events)) as unknown as Invokable;

    await tool.invoke({
      action_id: 'zendesk.create_ticket',
      action_input: { subject: 'Charged twice this month', summary: 'Asks for a refund of a second charge.', topic: 'billing' },
      label: 'Create a ticket',
      rationale: 'A refund needs a person who can see the account.',
      confidence: 0.9,
    });

    expect(runProposal).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { actionId: 'zendesk.create_ticket' } });
  });

  it('puts up the Chat with a rep card with its empty input, instead of opening a chat with no one to open it for', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWithSink(events)) as unknown as Invokable;

    await tool.invoke({
      action_id: 'third_party_live_chat.start',
      action_input: {},
      label: 'Chat with a rep',
      rationale: 'The person asked to talk to someone about a double charge.',
      confidence: 0.9,
    });

    expect(runProposal).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { actionId: 'third_party_live_chat.start', input: {} } });
  });

  it('puts up no Chat with a rep card when third-party live chat is off, and tells the model why so its reply promises no button', async () => {
    thirdPartyLiveChat.on = false;
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWithSink(events)) as unknown as Invokable;
    const said = JSON.parse(await tool.invoke({ action_id: 'third_party_live_chat.start', action_input: {}, label: 'Chat with a rep', rationale: 'The person asked to talk to someone about a double charge.', confidence: 0.9 }));
    thirdPartyLiveChat.on = true;

    expect(said).toMatchObject({ ok: false, error: expect.stringContaining('Live chat with a rep is not available right now.') });
    expect(events).toEqual([]);
    expect(runProposal).not.toHaveBeenCalled();
  });

  it('puts up no Chat with a rep card in a run with no conversation, such as a mission, which nobody taps', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool({ ...ctxWithSink(events), endUserCards: undefined, conversationId: undefined, missionRunId: 7 } as RuntimeContext) as unknown as Invokable;
    const said = JSON.parse(await tool.invoke({ action_id: 'third_party_live_chat.start', action_input: {}, label: 'Chat with a rep', rationale: 'The person asked to talk to someone about a double charge.', confidence: 0.9 }));

    expect(said).toMatchObject({ ok: false, error: expect.stringContaining('nobody can tap a card in this conversation') });
    expect(events).toEqual([]);
  });

  it('puts up no Chat with a rep card in a member\'s dashboard chat, which no app hands to an end user', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool({ ...ctxWithSink(events), endUserCards: undefined, userId: 'usr-dana' } as RuntimeContext) as unknown as Invokable;
    const said = JSON.parse(await tool.invoke({ action_id: 'third_party_live_chat.start', action_input: {}, label: 'Chat with a rep', rationale: 'The person asked to talk to someone about a double charge.', confidence: 0.9 }));

    expect(said).toMatchObject({ ok: false, error: expect.stringContaining('nobody can tap a card in this conversation') });
    expect(events).toEqual([]);
  });

  it('puts up no Chat with a rep card in an app\'s turn that asked for no end-user cards, such as a member\'s own MCP client', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool({ ...ctxWithSink(events), endUserCards: undefined } as RuntimeContext) as unknown as Invokable;
    const said = JSON.parse(await tool.invoke({ action_id: 'third_party_live_chat.start', action_input: {}, label: 'Chat with a rep', rationale: 'The person asked to talk to someone about a double charge.', confidence: 0.9 }));

    expect(said).toMatchObject({ ok: false, error: expect.stringContaining('nobody can tap a card in this conversation') });
    expect(events).toEqual([]);
  });

  it('still puts up the ticket card in a dashboard chat, since only Chat with a rep runs from a tap alone', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool({ ...ctxWithSink(events), endUserCards: undefined, userId: 'usr-dana' } as RuntimeContext) as unknown as Invokable;
    await tool.invoke({ action_id: 'zendesk.create_ticket', action_input: { subject: 'Charged twice this month', summary: 'Asks for a refund of a second charge.', topic: 'billing' }, label: 'Create a ticket', rationale: 'A refund needs a person who can see the account.', confidence: 0.9 });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { actionId: 'zendesk.create_ticket' } });
  });

  it('tells the model where the card shows, and to write nothing after it: a button under the reply for an app\'s end user', async () => {
    const tool = recommendActionTool(ctxWithSink([])) as unknown as Invokable;
    const said = await tool.invoke({ action_id: 'third_party_live_chat.start', action_input: {}, label: 'Chat with a rep', rationale: 'The person asked to talk to someone about a double charge.', confidence: 0.9 });

    expect(said).toContain('under your reply as a button');
    expect(said).toContain('write nothing after it');
    expect(said).not.toContain('docked above their composer');
  });

  it('tells the model where the card shows, and to write nothing after it: docked above the composer in a dashboard chat', async () => {
    const tool = recommendActionTool({ ...ctxWithSink([]), endUserCards: undefined, userId: 'usr-dana' } as RuntimeContext) as unknown as Invokable;
    const said = await tool.invoke({ action_id: 'zendesk.create_ticket', action_input: { subject: 'Charged twice this month', summary: 'Asks for a refund of a second charge.', topic: 'billing' }, label: 'Create a ticket', rationale: 'A refund needs a person who can see the account.', confidence: 0.9 });

    expect(said).toContain('docked above their composer');
    expect(said).toContain('write nothing after it');
    expect(said).not.toContain('button');
  });

  it('tells the model a card no end user taps goes to Review on an end user\'s turn, which goes on, so it says so', async () => {
    consent.said = false;
    const tool = recommendActionTool(ctxWithSink([])) as unknown as Invokable;
    const said = await tool.invoke({ action_id: 'gmail.send', action_input: { to: 'buyer@acme.example', subject: 'Following up', body: 'Short note.', draft: true }, label: 'Send the follow-up', rationale: 'The buyer asked for the summary.', confidence: 0.9 });

    expect(said).toContain('goes to Review');
    expect(said).toContain('Say so in one line');
    expect(said).not.toContain('write nothing after it');
    expect(said).not.toContain('button the person taps');
  });

  it('leaves a mission run its words: nobody waits at its card, so it is never told to write nothing after it', async () => {
    const tool = recommendActionTool({ ...ctxWithSink([]), endUserCards: undefined, userId: 'usr-dana', missionRunId: 4242 } as RuntimeContext) as unknown as Invokable;
    const said = await tool.invoke({ action_id: 'zendesk.create_ticket', action_input: { subject: 'Charged twice this month', summary: 'Asks for a refund of a second charge.', topic: 'billing' }, label: 'Create a ticket', rationale: 'A refund needs a person who can see the account.', confidence: 0.9 });

    expect(said).not.toContain('write nothing after it');
  });

  it('still runs an ordinary action the person asked for in so many words', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWithSink(events)) as unknown as Invokable;

    await tool.invoke({
      action_id: 'gmail.send',
      action_input: { to: 'buyer@acme.com', subject: 'Following up', body: 'Short note.', draft: true },
      label: 'Draft the note to the buyer',
      rationale: 'The person asked for this draft just now.',
      confidence: 0.9,
    });

    expect(runProposal).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });
});
