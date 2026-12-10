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
import { appStoreReplyReviewAction } from '@/libs/actions/app-store-reply-review';
import { githubDispatchWorkflowAction } from '@/libs/actions/github-dispatch';
import { NO_CARDS_IN_SOURCE_SCOPE, offeredCardActions, offeredCardsCatalogNote, offersCardFor, unregisteredCardActions } from '@/libs/actions/offeredCards';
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

describe('a card list that names an id no registered action carries', () => {
  const typo = 'zendesk.create_tickt';

  it('names only registered actions when it refuses a card, never the typo', async () => {
    const tool = recommendActionTool(supportCtx([], { recommendActions: ['zendesk.create_ticket', typo] })) as unknown as Invokable;

    const answer = JSON.parse(await tool.invoke(EMAIL_CARD)) as { ok: boolean; error: string };

    expect(answer.error).toContain('It may offer only: zendesk.create_ticket.');
    expect(answer.error).not.toContain(typo);
  });

  it('when that is the whole list: says the agent offers no action cards, in the description and in every refusal', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(supportCtx(events, { recommendActions: [typo] })) as unknown as Invokable;

    // Not sent to ACTIONS, which lists every action the list refuses.
    expect(tool.description).not.toContain('listed under ACTIONS in your instructions');
    expect(tool.description).toContain('names no registered action, so it offers no action cards');

    const refused = JSON.parse(await tool.invoke(TICKET_CARD)) as { ok: boolean; error: string };

    expect(refused.ok).toBe(false);
    expect(refused.error).toContain('does not offer "zendesk.create_ticket"');
    expect(refused.error).toContain('names no registered action, so it offers no action cards');
    expect(refused.error).not.toContain('It may offer only');

    // The listed id itself passes the list and is refused as no such action, naming no empty list.
    const unregistered = JSON.parse(await tool.invoke({ ...TICKET_CARD, action_id: typo })) as { ok: boolean; error: string };

    expect(unregistered.error).toContain(`No registered action "${typo}"`);
    expect(unregistered.error).toContain('offers no action cards');
    expect(unregistered.error).not.toContain('Registered: .');
    expect(events).toHaveLength(0);

    // A person's next step still goes up.
    await tool.invoke({ action_id: '', action_input: {}, label: 'Call the member back tomorrow' });

    expect(events).toHaveLength(1);
  });

  it('is reported by unregisteredCardActions, as written, for the apply-time warning', () => {
    const former = githubDispatchWorkflowAction.aliases![0]!;

    expect(unregisteredCardActions(['zendesk.create_ticket', typo, former])).toEqual([typo]);
    expect(unregisteredCardActions(undefined)).toEqual([]);
  });
});

/**
 * A support seat with only a mail source, so an app store action on its list
 * needs a source it lacks.
 * @param recommendActions - The seat's card list.
 */
function mailOnlyCtx(recommendActions: string[]): RuntimeContext {
  return { ...supportCtx([], { recommendActions }), connectorSources: ['gmail'], sourceKinds: { gmail: 'gmail' } } as RuntimeContext;
}

describe('a card list with actions that need sources the agent lacks', () => {
  it('the fixture action really needs a source the agent lacks', () => {
    const needs = appStoreReplyReviewAction.sourceKinds ?? [];

    expect(needs.length).toBeGreaterThan(0);
    expect(needs).not.toContain('gmail');
  });

  it('when that is every listed action: the description and the refusal say none works with its sources, and name none of them', async () => {
    const tool = recommendActionTool(mailOnlyCtx([appStoreReplyReviewAction.id])) as unknown as Invokable;

    expect(tool.description).not.toContain('Available actions:');
    expect(tool.description).toContain(NO_CARDS_IN_SOURCE_SCOPE);

    const refused = JSON.parse(await tool.invoke(EMAIL_CARD)) as { ok: boolean; error: string };

    expect(refused.ok).toBe(false);
    expect(refused.error).toBe(`This agent does not offer "gmail.send" cards. ${NO_CARDS_IN_SOURCE_SCOPE}`);
  });

  it('names the same in-scope actions when a listed id turns out to be no registered action', async () => {
    const typo = 'zendesk.create_tickt';
    const tool = recommendActionTool(mailOnlyCtx([typo, 'zendesk.create_ticket', appStoreReplyReviewAction.id])) as unknown as Invokable;

    const answer = JSON.parse(await tool.invoke({ ...TICKET_CARD, action_id: typo })) as { ok: boolean; error: string };

    expect(answer.error).toContain(`No registered action "${typo}". Registered: zendesk.create_ticket.`);
    expect(answer.error).not.toContain(appStoreReplyReviewAction.id);
  });

  it('with no list, a mistyped id still names every registered action, out-of-scope ones included, as before the list', async () => {
    const tool = recommendActionTool({ ...mailOnlyCtx([]), harnessConfig: {} } as RuntimeContext) as unknown as Invokable;

    const answer = JSON.parse(await tool.invoke({ ...TICKET_CARD, action_id: 'zendesk.create_tickt' })) as { ok: boolean; error: string };

    expect(answer.error).toContain('No registered action "zendesk.create_tickt". Registered: ');
    expect(answer.error).toContain(appStoreReplyReviewAction.id);
  });

  it('when only some are: the refusal names the ones the description shows, not the one out of reach', async () => {
    const tool = recommendActionTool(mailOnlyCtx(['zendesk.create_ticket', appStoreReplyReviewAction.id])) as unknown as Invokable;

    expect(tool.description).toContain('zendesk.create_ticket —');
    expect(tool.description).not.toContain(`${appStoreReplyReviewAction.id} —`);

    const refused = JSON.parse(await tool.invoke(EMAIL_CARD)) as { ok: boolean; error: string };

    expect(refused.error).toContain('It may offer only: zendesk.create_ticket.');
    expect(refused.error).not.toContain(appStoreReplyReviewAction.id);
  });
});

describe('the line an agent\'s instructions carry after ACTIONS', () => {
  const mailOnly = { connectorSources: ['gmail'], sourceKinds: { gmail: 'gmail' } };

  it('is empty with no list, names only registered listed actions, and says so when there are none', () => {
    expect(offeredCardsCatalogNote(offeredCardActions({}), mailOnly)).toBe('');
    expect(offeredCardsCatalogNote(offeredCardActions({ recommendActions: ['zendesk.create_ticket', 'zendesk.create_tickt'] }), mailOnly))
      .toBe('This agent\'s recommend_action offers cards only for: zendesk.create_ticket. It refuses any other id listed above.');
    expect(offeredCardsCatalogNote(offeredCardActions({ recommendActions: ['zendesk.create_tickt'] }), mailOnly))
      .toContain('names no registered action, so it offers no action cards');
  });

  it('names only listed actions that work with the agent\'s sources, as ACTIONS above it does', () => {
    expect(offeredCardsCatalogNote(offeredCardActions({ recommendActions: ['zendesk.create_ticket', appStoreReplyReviewAction.id] }), mailOnly))
      .toBe('This agent\'s recommend_action offers cards only for: zendesk.create_ticket. It refuses any other id listed above.');
    expect(offeredCardsCatalogNote(offeredCardActions({ recommendActions: [appStoreReplyReviewAction.id] }), mailOnly))
      .toBe(NO_CARDS_IN_SOURCE_SCOPE);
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
