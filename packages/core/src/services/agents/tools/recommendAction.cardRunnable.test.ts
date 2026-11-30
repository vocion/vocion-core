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
// The person's words read as "do exactly this", every time.
vi.mock('../owedDecision', () => ({ personSaidToDecide: async () => ({ said: true }) }));

const { recommendActionTool } = await import('./recommendAction');

/** The langchain tool union's overloads defeat direct .invoke() typing. */
type Invokable = { invoke: (input: Record<string, unknown>) => Promise<string> };

function ctxWithSink(sink: AgentEvent[]): RuntimeContext {
  return {
    orgId: 'org_rec',
    userId: 'token-principal',
    agentSlug: 'support-lead',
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
