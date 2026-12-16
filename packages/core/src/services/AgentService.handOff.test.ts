/**
 * A person's turn ends at the card it put in front of them (`agents/handOff.ts`).
 *
 * The loop is the budget-stop test's stand-in: each model call streams a word,
 * every callback hears the call start, and the stream gives up once the signal
 * it was given is aborted. Between calls a tool puts a card up through the
 * turn's emit, the way `offer_connection` and `recommend_action` do. Under
 * test is the wiring in `runAgentDeep`: the card is noticed, the next model
 * call is where the turn stops, the words before the card are the answer, and
 * the stop is not a failure. A mission run is not stopped: nobody is waiting.
 * An app's API-token turn that hands its end user cards to tap stops at the
 * card that user taps, on the in-process loop and on the AgentCore container.
 */
import type { AgentEvent } from '@/services/agents/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

vi.mock('@/services/agents/turnJudge', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/agents/turnJudge')>();
  return { ...real, readIntent: vi.fn(async () => ({ asks: 'answer', changed_record_type: null, record_type: null, summary: '' })) };
});

// The turn's effort read, scripted: no classifier is called.
vi.mock('@/services/agents/effort', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/agents/effort')>();
  return { ...real, inferEffort: vi.fn(async () => ({ level: 'standard', reason: 'scripted' })) };
});

// The answer pass's model, scripted: what a second model would write under the card if anything let it.
vi.mock('@/services/agents/answerBackstop', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/agents/answerBackstop')>();
  return { ...real, composeAnswerWithModel: vi.fn(async () => 'A second answer, written under the card.') };
});

// The AgentCore container, scripted: the events it relays for one turn.
const containerTurn = vi.hoisted(() => ({ events: [] as unknown[], response: '' }));
vi.mock('@/services/agents/providers/runtime', () => ({ runAgentOnRuntime: relayContainerTurn }));

/**
 * Stands in for `runAgentOnRuntime`: relays the scripted container turn's
 * events, then answers as the container would.
 * @param opts - The turn; only its event sink is read.
 * @param opts.onEvent - Where the relayed events go.
 */
async function relayContainerTurn(opts: { onEvent?: (e: unknown) => void }) {
  for (const event of containerTurn.events) {
    opts.onEvent?.(event);
  }
  return { response: containerTurn.response, traceId: 'trace-container', toolCalls: [{ tool: 'recommend_action', input: {}, output: 'Card up.' }] };
}

const streamEvents = vi.fn();
/** The turn's emit, as `compileAgentForRequest` was handed it — what a tool emits through. */
const turnEmit = vi.hoisted(() => ({ fn: null as null | ((e: unknown) => void) }));

vi.mock('@/services/agents/harness', () => ({
  chatModelOptionsFor: () => ({}),
  chatModelOptionsWithOverride: (_h: unknown, o?: { model: string }) => (o ? { ...o } : {}),
  buildInitialFiles: vi.fn(async () => ({})),
  compileAgentForRequest: vi.fn(async (_org: string, _slug: string, deps: { emit: (e: unknown) => void }) => {
    turnEmit.fn = deps.emit;
    return {
      graph: { streamEvents },
      agentRow: { id: 1, slug: 'product-manager', name: 'Product manager', systemPrompt: 'Be useful.', harnessConfig: {} },
      ctx: { delegations: new Map() },
    };
  }),
}));

vi.mock('@/libs/Langfuse', () => ({
  createLangfuseCallback: vi.fn(() => ({ handler: {}, trace: { id: 'trace-1', update: vi.fn() } })),
  flushTraces: vi.fn(async () => {}),
}));

vi.mock('@/services/BudgetService', () => ({ preflightCheck: vi.fn(async () => ({ ok: true })), chargeUsage: vi.fn(async () => {}) }));

const { db } = await import('@/libs/DB');
const { agentSchema } = await import('@/models/Schema');
const { runAgentDeep } = await import('@/services/AgentService');

const ORG = 'org_hand_off';

type StreamConfig = { signal?: AbortSignal; callbacks?: Array<{ handleChatModelStart?: () => Promise<void> }> };

let modelCallsStarted = 0;

const CONNECT_CARD = { type: 'card', card: { id: 'card-1', kind: 'link', title: 'Connect Sentry', rationale: 'Read the production errors.', actions: [], source: {}, href: '/dashboard/connectors?add=sentry', hrefLabel: 'Connect Sentry', state: 'proposed' } };
const RECOMMENDATION = { type: 'recommended_action', recommendation: { id: 'rec-1', label: 'Approve the reply', actionId: 'gmail.send', input: {} } };
const PENDING_CARD = { type: 'card', card: { id: 'card-2', kind: 'action', title: 'Propose candidate: northwind/send-api', actions: [{ label: 'Approve', actionId: 'objects.propose_candidate', input: {}, style: 'primary' }], source: {}, runId: 77, state: 'filed' } };
// A card an app's end user taps: its action is one an end user may run (`cardRunnable`).
const LIVE_CHAT_CARD = { type: 'recommended_action', recommendation: { id: 'rec-2', label: 'Chat with a live person', actionId: 'third_party_live_chat.start', input: {} } };
/** An app's API token, as `ask_workspace` names the turn's author. */
const APP_TOKEN = 'token:7';

/**
 * Three model calls; after the call numbered `cardAfter`, a tool puts `card` up.
 * @param cardAfter - The call after which the card is emitted.
 * @param card - The event the tool emits.
 * @param config - The stream config `runAgentDeep` passed.
 */
function stream(cardAfter: number, card: unknown, config: StreamConfig): AsyncIterable<unknown> {
  return { async* [Symbol.asyncIterator]() {
    for (let call = 1; call <= 3; call += 1) {
      for (const callback of config.callbacks ?? []) {
        await callback.handleChatModelStart?.();
      }
      if (config.signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      modelCallsStarted += 1;
      yield { event: 'on_chat_model_stream', metadata: { checkpoint_ns: `model_request:m${call}` }, data: { chunk: { content: [{ type: 'text', text: `part${call} ` }] } } };
      if (call === cardAfter) {
        // The card tool runs as the step's tool: its end event is what the
        // loop logs as a tool call, and it emits the card through the turn.
        yield { event: 'on_tool_start', name: 'offer_connection', run_id: 'run-offer', metadata: { checkpoint_ns: 'tools:t1' }, data: { input: { connector: 'sentry' } } };
        turnEmit.fn!(card);
        yield { event: 'on_tool_end', name: 'offer_connection', run_id: 'run-offer', metadata: { checkpoint_ns: 'tools:t1' }, data: { input: { connector: 'sentry' }, output: { content: 'Card up.', status: 'success' } } };
      }
    }
  } };
}

async function run(opts: { userId?: string; missionRunId?: number; endUserCards?: boolean; agentSlug?: string } = {}) {
  const events: AgentEvent[] = [];
  const outcome = await runAgentDeep({
    orgId: ORG,
    agentSlug: 'product-manager',
    message: 'Set up Production Watch',
    conversationId: 91,
    onEvent: e => void events.push(e),
    ...opts,
  }).then(result => ({ result, error: null }), (error: unknown) => ({ result: null, error }));
  return { ...outcome, events };
}

beforeEach(async () => {
  await db.delete(agentSchema);
  await db.insert(agentSchema).values([
    { orgId: ORG, slug: 'product-manager', name: 'Product manager', systemPrompt: 'Be useful.', harnessConfig: {} },
    // Its loop runs on the AgentCore container.
    { orgId: ORG, slug: 'support-lead', name: 'Support lead', systemPrompt: 'Help the person.', harnessConfig: { runsOn: 'agentcore-container' } },
  ] as never);
  modelCallsStarted = 0;
  turnEmit.fn = null;
});

describe('a turn that puts a card in front of a person', () => {
  it('ends before the next model call, keeps the words before the card, and is not a failure', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(1, CONNECT_CARD, config));

    const { result, error, events } = await run({ userId: 'usr-jamie' });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(1);
    expect(result?.response).toContain('part1');
    expect(result?.response).not.toContain('part2');
    expect(result?.toolCalls.map(c => c.tool)).toEqual(['offer_connection']);
    expect(events.some(e => e.type === 'card')).toBe(true);
    expect(events.some(e => e.type === 'error' || e.type === 'tool_error')).toBe(false);
    // The turn ended on a tool, which usually owes an answer; behind a card
    // nothing composes one, so no second model writes under it.
    expect(events.some(e => e.type === 'status' && /Writing the answer/.test(e.label))).toBe(false);

    const done = events.find(e => e.type === 'done') as { response: string } | undefined;

    expect(done?.response).toBe(result?.response);
  });

  it('is not armed for a person\'s turn outside a conversation (a briefing, an eval, a workflow)', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(1, CONNECT_CARD, config));

    const { error } = await runAgentDeep({ orgId: ORG, agentSlug: 'product-manager', message: 'Set up Production Watch', userId: 'eval-runner', onEvent: () => {} }).then(() => ({ error: null }), (e: unknown) => ({ error: e }));

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(3);
  });

  it('treats a proposal filed for approval (a card in state filed) the same way', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(1, PENDING_CARD, config));

    const { result, error } = await run({ userId: 'usr-jamie' });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(1);
    expect(result?.response).not.toContain('part2');
  });

  it('treats a recommended action the same way', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(2, RECOMMENDATION, config));

    const { result, error } = await run({ userId: 'usr-jamie' });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(2);
    expect(result?.response).toContain('part2');
    expect(result?.response).not.toContain('part3');
  });

  it('lets a mission run carry on past its cards: nobody is waiting on them', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(1, CONNECT_CARD, config));

    const { result, error } = await run({ missionRunId: 7 });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(3);
    expect(result?.response).toContain('part3');
  });

  it('runs to the end when no card goes up', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(0, CONNECT_CARD, config));

    const { result, error } = await run({ userId: 'usr-jamie' });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(3);
    expect(result?.response).toContain('part3');
  });
});

describe('an app\'s API-token turn that hands its end user cards to tap', () => {
  it('ends at the card the end user taps, keeping the words before it', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(2, LIVE_CHAT_CARD, config));

    const { result, error, events } = await run({ userId: APP_TOKEN, endUserCards: true });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(2);
    expect(result?.response).toContain('part2');
    expect(result?.response).not.toContain('part3');
    expect(events.some(e => e.type === 'error')).toBe(false);
  });

  it('runs on past a card filed to Review, which no end user taps, so the agent can say it raised it', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(1, RECOMMENDATION, config));

    const { result, error } = await run({ userId: APP_TOKEN, endUserCards: true });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(3);
    expect(result?.response).toContain('part3');
  });

  it('runs on when the app asked for no end-user cards: every card is filed to Review', async () => {
    streamEvents.mockReset().mockImplementation(async (_input: unknown, config: StreamConfig) => stream(1, LIVE_CHAT_CARD, config));

    const { result, error } = await run({ userId: APP_TOKEN });

    expect(error).toBeNull();
    expect(modelCallsStarted).toBe(3);
    expect(result?.response).toContain('part3');
  });

  it('on the AgentCore container, gets no answer written under the card by a second model', async () => {
    const leadIn = 'Tap the card below to reach the support team.';
    containerTurn.response = leadIn;
    containerTurn.events = [
      { type: 'response_delta', delta: leadIn },
      { type: 'tool_start', tool: 'recommend_action', input: { action_id: 'third_party_live_chat.start' } },
      LIVE_CHAT_CARD,
      { type: 'tool_end', tool: 'recommend_action', input: { action_id: 'third_party_live_chat.start' }, output: 'Card up.' },
      { type: 'done', response: leadIn, traceId: 'trace-container' },
    ];

    const { result, error, events } = await run({ userId: APP_TOKEN, endUserCards: true, agentSlug: 'support-lead' });

    expect(error).toBeNull();
    expect(result?.response).toBe(leadIn);
    expect(events.some(e => e.type === 'status' && /Writing the answer/.test(e.label))).toBe(false);

    const done = events.find(e => e.type === 'done') as { response: string } | undefined;

    expect(done?.response).toBe(leadIn);
  });
});
