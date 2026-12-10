/**
 * `harness.recommendActions`: an agent that lists its cards offers only those.
 *
 * The rules under test: an agent with no list offers every card it offered
 * before the field existed; an agent with a list gets a tool that describes
 * only the listed actions and refuses any other id, with a sentence naming
 * what it may offer; a recommendation with no action id (a person's next
 * step) is never refused; a list written with a renamed action's former id
 * still matches it. The turns here carry no person, so the consent read
 * (a model call) never runs. Fictional fixtures.
 */
import type { AgentEvent, RuntimeContext } from '../types';
import { describe, expect, it } from 'vitest';
import { githubDispatchWorkflowAction } from '@/libs/actions/github-dispatch';
import { offeredCardActions, offersCardFor } from '@/libs/actions/offeredCards';
import { recommendActionTool } from './recommendAction';

/** The langchain tool union's overloads defeat direct .invoke() typing. */
type Invokable = { invoke: (input: Record<string, unknown>) => Promise<string>; description: string };

function supportCtx(sink: AgentEvent[], harnessConfig: RuntimeContext['harnessConfig']): RuntimeContext {
  return {
    orgId: 'org_cards',
    agentSlug: 'support-lead',
    connectorSources: ['zendesk', 'gmail'],
    sourceKinds: { zendesk: 'zendesk', gmail: 'gmail' },
    objectTypeSlugs: [],
    searchConfig: {},
    harnessConfig,
    emit: (event: AgentEvent) => {
      sink.push(event);
    },
    citationSeq: { current: 0 },
  } as unknown as RuntimeContext;
}

const TICKET_CARD = {
  action_id: 'zendesk.create_ticket',
  action_input: { subject: 'Charged twice this month', summary: 'Asks for a refund of a second charge.', topic: 'billing' },
  label: 'Create a ticket',
  rationale: 'A refund needs a person who can see the account.',
};

const EMAIL_CARD = {
  action_id: 'gmail.send',
  action_input: { to: 'member@northwind.example', subject: 'Your refund', body: 'We refunded the second charge.', draft: true },
  label: 'Email the member about the refund',
  rationale: 'The member asked on Dec 3 whether the second charge would come back.',
};

describe('an agent with no card list', () => {
  it('still offers a card for any action, as before the field existed', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(supportCtx(events, {})) as unknown as Invokable;

    await tool.invoke(EMAIL_CARD);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { actionId: 'gmail.send' } });
    expect(tool.description).toContain('listed under ACTIONS in your instructions');
  });
});

describe('an agent that lists its cards', () => {
  const listed = { recommendActions: ['zendesk.create_ticket'] };

  it('puts up a card for a listed action', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(supportCtx(events, listed)) as unknown as Invokable;

    await tool.invoke(TICKET_CARD);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { actionId: 'zendesk.create_ticket' } });
  });

  it('refuses an action outside the list, names what it may offer, and puts up nothing', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(supportCtx(events, listed)) as unknown as Invokable;

    const answer = JSON.parse(await tool.invoke(EMAIL_CARD)) as { ok: boolean; error: string };

    expect(answer.ok).toBe(false);
    expect(answer.error).toContain('does not offer "gmail.send"');
    expect(answer.error).toContain('zendesk.create_ticket');
    expect(events).toHaveLength(0);
  });

  it('describes only the listed actions, so the model is never shown a card it may not offer', () => {
    const tool = recommendActionTool(supportCtx([], listed)) as unknown as Invokable;

    expect(tool.description).toContain('zendesk.create_ticket');
    expect(tool.description).not.toContain('gmail.send —');
  });

  it('keeps the list when a caller names an action outside it (the card pass names its card up front)', () => {
    const tool = recommendActionTool(supportCtx([], listed), { actionIds: ['gmail.send'] }) as unknown as Invokable;

    expect(tool.description).toContain('zendesk.create_ticket');
    expect(tool.description).not.toContain('gmail.send —');
  });

  it('never refuses a recommendation with no action id, which is a person\'s next step and not a card', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(supportCtx(events, listed)) as unknown as Invokable;

    await tool.invoke({ action_id: '', action_input: {}, label: 'Call the member back tomorrow' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { label: 'Call the member back tomorrow' } });
  });
});

describe('an empty card list on a stored row', () => {
  it('reads as no list, since the YAML refuses an empty one and "no cards" is excludeTools: [recommend_action]', () => {
    expect(offeredCardActions({ recommendActions: [] })).toBeNull();
    expect(offersCardFor(offeredCardActions({ recommendActions: [] }), 'gmail.send')).toBe(true);
  });
});

describe('a card list across an action rename', () => {
  const current = githubDispatchWorkflowAction.id;
  const former = githubDispatchWorkflowAction.aliases![0]!;

  it('a list written with the former id still offers the renamed action, and the reverse', () => {
    expect(current).not.toBe(former);
    expect(offersCardFor(offeredCardActions({ recommendActions: [former] }), current)).toBe(true);
    expect(offersCardFor(offeredCardActions({ recommendActions: [current] }), former)).toBe(true);
    expect(offersCardFor(offeredCardActions({ recommendActions: [former] }), 'gmail.send')).toBe(false);
  });
});
