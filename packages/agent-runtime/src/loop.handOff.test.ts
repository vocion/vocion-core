/**
 * THE CONTAINER'S TURN ENDS AT THE CARD, THROUGH A REAL deepagents LOOP.
 *
 * On 2026-12-16 an app relayed an end user's turn to an agent on the AgentCore
 * container. The agent wrote one line, put up a "chat with a live person"
 * card, and then a second model call wrote a paragraph about the card under
 * it: nothing told the container the card ended the turn. Core now says so in
 * the tool result (`handedOff`), and the loop ends before its next model call.
 *
 * Real here: the graph, its middleware, the transport tools and the loop's
 * event relay. Written down: the model (two scripted steps) and the tool
 * endpoint (a stubbed `fetch` answering as core would). No live model, no
 * network, no AWS.
 */
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import type { AgentEvent, InvocationRequest, ToolCallResult } from './contract.js';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LEAD_IN = 'Tap the card below to reach the support team.';
const AFTER_THE_CARD = 'Got it, you would like to speak with a real person. The button opens a chat.';
/** The lead's teammate, consulted through deepagents' `task` tool. */
const SPECIALIST = 'support-specialist';

/**
 * The scripted turn. The step that puts up `cardStepCards` is the first model
 * call, or the second when the lead first hands the work to its teammate
 * (`delegate`); any later step answers with {@link AFTER_THE_CARD}.
 */
const script = vi.hoisted(() => ({ cardStepCards: [] as string[], delegate: false, calls: 0 }));

/**
 * The model's answer on one call of the scripted turn.
 * @param call - Which model call this is, from 1, across the lead and its teammate.
 */
function scriptedStep(call: number): AIMessage {
  if (script.delegate && call === 1) {
    return new AIMessage({ content: '', tool_calls: [{ id: 'call_task', name: 'task', args: { subagent_type: SPECIALIST, description: 'Offer the person a live chat.' } }] });
  }
  if (call === (script.delegate ? 2 : 1)) {
    return new AIMessage({
      content: LEAD_IN,
      tool_calls: script.cardStepCards.map((label, index) => ({ id: `call_${index + 1}`, name: 'recommend_action', args: { action_id: 'third_party_live_chat.start', label } })),
    });
  }
  return new AIMessage({ content: AFTER_THE_CARD });
}

/** Plays {@link scriptedStep}, whichever agent of the turn calls it. */
class CardThenTalkModel extends BaseChatModel {
  _llmType(): string {
    return 'card-then-talk';
  }

  override bindTools(): this {
    return this;
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    script.calls += 1;
    return { generations: [{ text: '', message: scriptedStep(script.calls) }] };
  }
}

// vi.mock factories are hoisted above every import and must be written inline:
// they have no module-level form.
vi.mock('./model.js', () => ({
  resolvedModelId: () => 'scripted',
  buildChatModel: () => Promise.resolve(new CardThenTalkModel({})),
}));
vi.mock('./memory.js', () => ({
  memoryEnabled: () => false,
  loadHistory: () => Promise.resolve(null),
  retrieveLongTerm: () => Promise.resolve([]),
  saveTurn: () => Promise.resolve(),
}));
vi.mock('./tracing.js', async () => {
  const { BaseCallbackHandler } = await import('@langchain/core/callbacks/base');
  /** Stands in for the Langfuse/OTel handler: hears nothing, sends nothing. */
  class SilentHandler extends BaseCallbackHandler {
    name = 'silent';
  }
  return { createRuntimeTrace: () => ({ handler: new SilentHandler(), traceId: 'trace-hand-off', end: () => Promise.resolve() }) };
});

const { runInvocation } = await import('./loop.js');

/**
 * What core's tool endpoint answers for one `recommend_action` call: the card
 * as an event, and, when someone is waiting at it, its label in `handedOff`.
 * @param endsTurn - Whether core says the card ends the turn.
 * @param init - The request the tool sent.
 */
function endpointAnswer(endsTurn: boolean, init: RequestInit | undefined): Response {
  const { input } = JSON.parse(String(init?.body)) as { input: { label: string } };
  const body: ToolCallResult = {
    output: `Put "${input.label}" under your reply as a button the person taps. Your turn ends at the card: write nothing after it.`,
    events: [{ type: 'recommended_action', recommendation: { actionId: 'third_party_live_chat.start', input: {}, label: input.label } } as unknown as AgentEvent],
    ...(endsTurn ? { handedOff: [input.label] } : {}),
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/**
 * One invocation; the slug keeps each test on its own cached graph. The lead
 * has a teammate when the script delegates.
 * @param slug - The agent slug.
 */
function request(slug: string): InvocationRequest {
  return {
    version: 1,
    agent: { slug, name: 'Support lead', systemPrompt: 'Help the person.', ...(script.delegate ? { subagents: [{ name: SPECIALIST, description: 'Handles requests to reach a person.', systemPrompt: 'Offer the person a way to reach someone.' }] } : {}) },
    message: 'Can I talk to a real person?',
    tools: {
      endpoint: 'https://tools.example.test/api/internal/agent-tools',
      catalog: [{ name: 'recommend_action', description: 'Put a card in front of the person.', inputSchema: { type: 'object', properties: { action_id: { type: 'string' }, label: { type: 'string' } }, required: ['label'] } }],
      claim: 'signed-claim',
    },
    trace: { orgId: 'org_hand_off', userId: 'token:7' },
  };
}

/**
 * Runs one turn and returns what it streamed.
 * @param slug - The agent slug.
 */
async function turn(slug: string): Promise<{ events: AgentEvent[]; response: string }> {
  const events: AgentEvent[] = [];
  await runInvocation(request(slug), event => events.push(event));
  const done = events.find((e): e is Extract<AgentEvent, { type: 'done' }> => e.type === 'done');
  return { events, response: done?.response ?? '' };
}

function cardsIn(events: AgentEvent[]): string[] {
  return events.filter(e => (e as { type: string }).type === 'recommended_action').map(e => (e as unknown as { recommendation: { label: string } }).recommendation.label);
}

beforeEach(() => {
  script.calls = 0;
  script.cardStepCards = ['Chat with a live person'];
  script.delegate = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a container turn whose tool call put up a card someone is waiting at', () => {
  it('ends before the next model call: the lead-in is the answer and nothing is written after the card', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => endpointAnswer(true, init)));

    const { events, response } = await turn('support-lead-ends');

    expect(script.calls).toBe(1);
    expect(response).toBe(LEAD_IN);
    expect(response).not.toContain('real person');
    expect(cardsIn(events)).toEqual(['Chat with a live person']);
    // Ended as an ordinary turn, not a failure.
    expect(events.some(e => e.type === 'error')).toBe(false);
  });

  it('still lands every card the same model step asked for', async () => {
    script.cardStepCards = ['Chat with a live person', 'Open a ticket'];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => endpointAnswer(true, init)));

    const { events, response } = await turn('support-lead-two-cards');

    expect(script.calls).toBe(1);
    expect(cardsIn(events).sort()).toEqual(['Chat with a live person', 'Open a ticket']);
    expect(response).toBe(LEAD_IN);
  });

  it('runs on when core says nobody is waiting (a mission run, an API turn with no end user)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => endpointAnswer(false, init)));

    const { response } = await turn('support-lead-runs-on');

    expect(script.calls).toBe(2);
    expect(response).toContain(AFTER_THE_CARD);
  });

  it('stops a teammate that put up the card, and its lead after it, before either calls the model again', async () => {
    script.delegate = true;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => endpointAnswer(true, init)));

    const { events, response } = await turn('support-lead-delegates');

    // The lead's hand-off, then the teammate's step that put up the card: no third call from either.
    expect(script.calls).toBe(2);
    expect(cardsIn(events)).toEqual(['Chat with a live person']);
    expect(response).not.toContain(AFTER_THE_CARD);
    expect(events.some(e => e.type === 'error')).toBe(false);
  });
});
