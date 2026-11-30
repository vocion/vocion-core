/**
 * A turn whose tool call could not be read says so.
 *
 * Before this, the call left no trace: no tool ran, no event went out, and
 * the turn ended on the sentence announcing the lookup. The turn here ends
 * that way, with a specialist that lost a call of its own, and the run must
 * carry a `tool_error` naming each tool while still finishing with what the
 * model said.
 */
import type { AgentEvent, InvocationRequest } from './contract.js';
import { describe, expect, it, vi } from 'vitest';
import { UNREAD_TOOL_CALL_MESSAGE } from './unreadToolCalls.js';

/**
 * One `run.messages` stream from the model.
 * @param text - What it says.
 */
function modelStream(text: string) {
  return {
    node: 'model_request',
    text: (async function* () {
      yield text;
    })(),
    reasoning: (async function* () {})(),
  };
}

const unreadCall = { type: 'invalid_tool_call', id: 'tooluse_list', name: 'list_articles', args: '', error: 'Failed to parse tool call arguments as JSON' };

const specialistUnreadCall = { type: 'invalid_tool_call', id: 'tooluse_search', name: 'search_knowledge', args: '{"query":', error: 'Failed to parse tool call arguments as JSON' };

vi.mock('deepagents', () => ({
  StateBackend: class {},
  createDeepAgent: () => ({
    streamEvents: () => Promise.resolve({
      messages: (async function* () {
        yield modelStream('Let me list the articles.');
      })(),
      subagents: (async function* () {
        yield {
          name: 'researcher',
          output: Promise.resolve({
            messages: [
              { role: 'user', content: 'find the refund policy' },
              { content: [specialistUnreadCall], invalid_tool_calls: [specialistUnreadCall], tool_calls: [] },
            ],
          }),
        };
      })(),
      toolCalls: (async function* () {})(),
      output: Promise.resolve({
        messages: [
          { role: 'user', content: 'which articles cover refunds?' },
          { content: [{ type: 'text', text: 'Let me list the articles.' }, unreadCall], invalid_tool_calls: [unreadCall], tool_calls: [] },
        ],
      }),
    }),
  }),
  StoreBackend: class {},
  CompositeBackend: class {},
  filesValue: {},
}));
vi.mock('./model.js', () => ({ resolvedModelId: () => 'test-model', buildChatModel: () => Promise.resolve({}) }));
vi.mock('./tools.js', () => ({ buildTransportTools: () => [] }));
vi.mock('./memory.js', () => ({
  memoryEnabled: () => false,
  loadHistory: () => Promise.resolve(null),
  retrieveLongTerm: () => Promise.resolve([]),
  saveTurn: () => Promise.resolve(),
}));
vi.mock('./tracing.js', () => ({ createRuntimeTrace: () => ({ handler: {}, traceId: 't', end: () => Promise.resolve() }) }));

const { runInvocation } = await import('./loop.js');

describe('a turn whose tool call could not be read', () => {
  it('sends a tool_error naming each tool, the lead\'s and a specialist\'s, and still finishes with the model\'s words', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: AgentEvent[] = [];
    const request = {
      version: 1,
      agent: { slug: 'support-desk', name: 'Support Desk', systemPrompt: 'Be helpful.' },
      message: 'which articles cover refunds?',
      tools: { endpoint: 'https://tools.example.com', catalog: [], claim: 'claim' },
      trace: { orgId: 'org_unread_calls', userId: 'user' },
    } as unknown as InvocationRequest;

    await runInvocation(request, event => events.push(event));

    // The specialist's call is reported as it finishes, the lead's at the end.
    expect(events.filter(event => event.type === 'tool_error')).toEqual([
      { type: 'tool_error', tool: 'search_knowledge', message: UNREAD_TOOL_CALL_MESSAGE },
      { type: 'tool_error', tool: 'list_articles', message: UNREAD_TOOL_CALL_MESSAGE },
    ]);
    expect(events.some(event => event.type === 'error')).toBe(false);

    const done = events.find(event => event.type === 'done') as Extract<AgentEvent, { type: 'done' }>;

    expect(done.response).toBe('Let me list the articles.');
    expect(logged.mock.calls.some(call => String(call[0]).includes('agent support-desk: tool list_articles did not run'))).toBe(true);
    expect(logged.mock.calls.some(call => String(call[0]).includes('agent support-desk (specialist researcher): tool search_knowledge did not run'))).toBe(true);

    logged.mockRestore();
  });
});
