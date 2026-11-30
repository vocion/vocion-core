/**
 * A tool call the library could not read is reported, once, with nothing the
 * model wrote in it.
 *
 * The message shapes are the two the library produces: the
 * `invalid_tool_calls` field and a content block of type `invalid_tool_call`
 * (the event-stream path fills both for one call).
 */
import type { AgentEvent } from './contract.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportUnreadToolCalls, UNREAD_TOOL_CALL_MESSAGE, unreadToolCallsIn } from './unreadToolCalls.js';

/**
 * A model message carrying one unread call in both places the library files it.
 * @param id - The call's id.
 * @param name - The tool the model named.
 */
function messageWithUnreadCall(id: string, name: string) {
  const call = { type: 'invalid_tool_call', id, name, args: '{"note":"the person said something private', error: 'Failed to parse tool call arguments as JSON' };
  return { content: [{ type: 'text', text: 'Let me look.' }, call], invalid_tool_calls: [call], tool_calls: [] };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the unread tool calls in a turn', () => {
  it('counts a call filed in both places once', () => {
    expect(unreadToolCallsIn([messageWithUnreadCall('tooluse_1', 'list_articles')])).toEqual([{ tool: 'list_articles', id: 'tooluse_1' }]);
  });

  it('finds a call filed only as a content block, and one filed only in the field', () => {
    const blockOnly = { content: [{ type: 'invalid_tool_call', id: 'tooluse_block', name: 'list_articles' }] };
    const fieldOnly = { content: 'Looking.', invalid_tool_calls: [{ id: 'tooluse_field', name: 'search_knowledge' }] };

    expect(unreadToolCallsIn([blockOnly, fieldOnly])).toEqual([
      { tool: 'list_articles', id: 'tooluse_block' },
      { tool: 'search_knowledge', id: 'tooluse_field' },
    ]);
  });

  it('keeps two calls that have no id apart, and names a call with no tool name "tool"', () => {
    const message = { content: '', invalid_tool_calls: [{ name: 'list_articles' }, {}] };

    expect(unreadToolCallsIn([message])).toEqual([{ tool: 'list_articles', id: '' }, { tool: 'tool', id: '' }]);
  });

  it('skips an empty slot in the list of unread calls and still finds the call beside it', () => {
    const message = { content: '', invalid_tool_calls: [null, { id: 'tooluse_real', name: 'list_articles' }] };

    expect(unreadToolCallsIn([message])).toEqual([{ tool: 'list_articles', id: 'tooluse_real' }]);
  });

  it('finds none in a turn whose calls all ran, in plain text turns, or in no messages at all', () => {
    const ranFine = { content: [{ type: 'tool_call', id: 'tooluse_ok', name: 'list_articles', args: {} }], tool_calls: [{ id: 'tooluse_ok', name: 'list_articles', args: {} }], invalid_tool_calls: [] };

    expect(unreadToolCallsIn([{ role: 'user', content: 'hello' }, ranFine, null])).toEqual([]);
    expect(unreadToolCallsIn(undefined)).toEqual([]);
  });
});

describe('reporting them', () => {
  it('sends one tool_error per call and logs the agent, tool and call id, never the arguments', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: AgentEvent[] = [];

    reportUnreadToolCalls([messageWithUnreadCall('tooluse_1', 'list_articles')], 'support-desk', event => events.push(event));

    expect(events).toEqual([{ type: 'tool_error', tool: 'list_articles', message: UNREAD_TOOL_CALL_MESSAGE }]);
    expect(logged).toHaveBeenCalledTimes(1);

    const line = String(logged.mock.calls[0]![0]);

    expect(line).toContain('agent support-desk');
    expect(line).toContain('tool list_articles');
    expect(line).toContain('tooluse_1');
    expect(line).not.toContain('private');
  });

  it('sends and logs nothing for a turn with no unread call', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: AgentEvent[] = [];

    reportUnreadToolCalls([{ role: 'user', content: 'hello' }], 'support-desk', event => events.push(event));

    expect(events).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });
});
