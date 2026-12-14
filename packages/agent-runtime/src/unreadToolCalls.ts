/**
 * Say so when the model called a tool and the call could not be read.
 *
 * A tool call whose arguments do not parse as JSON never reaches a tool: the
 * library files it on the model's message as an `invalid_tool_call`, the graph
 * finds nothing to run, and the turn ends on whatever the model said before
 * it. Nothing was logged and no event went out, so the only sign was an agent
 * that announced a lookup and stopped (seen live 2026-11-30, when every call
 * to a tool with no input was lost this way — see `./emptyToolInput.ts`). The
 * same thing happens when a call is cut off by the output limit mid-argument.
 *
 * So after a turn, every unread call — the lead's, and each specialist's as
 * it finishes — goes out as the `tool_error` event core already logs and
 * records on the saved turn as a failed tool run (the third-party live chat trace shows
 * nothing, since the call never started), and to this process's stderr for
 * whoever is reading container logs. The message is fixed text and the
 * arguments are never included: they are the model's words and may quote the
 * person. The turn is not failed — the model may still have answered.
 */

import type { AgentEvent } from './contract.js';

/** One tool call the library could not read. */
export type UnreadToolCall = { tool: string; id: string };

type InvalidToolCall = { type?: unknown; id?: unknown; name?: unknown };
type MessageLike = { invalid_tool_calls?: unknown; content?: unknown };

/** What the `tool_error` says. Fixed, so nothing the model wrote is repeated. */
export const UNREAD_TOOL_CALL_MESSAGE = 'the model called this tool but the call\'s arguments were not valid JSON, so the tool did not run';

/**
 * Add one unread call to the list unless a call with its id is already there.
 * A call with no id is always added: there is nothing to match it on.
 * @param found - The calls found so far, added to in place.
 * @param seenIds - Ids already in `found`, added to in place.
 * @param call - The library's record of the call.
 */
function addUnreadCall(found: UnreadToolCall[], seenIds: Set<string>, call: InvalidToolCall): void {
  const id = typeof call.id === 'string' ? call.id : '';
  if (id && seenIds.has(id)) {
    return;
  }
  if (id) {
    seenIds.add(id);
  }
  found.push({ tool: typeof call.name === 'string' && call.name ? call.name : 'tool', id });
}

/**
 * The tool calls in a turn's messages that the library could not read.
 *
 * The library records one in two places depending on the path that built the
 * message: the `invalid_tool_calls` field, and a content block of type
 * `invalid_tool_call`. Both are read, and a call in both is counted once.
 * @param messages - The messages the turn produced.
 */
export function unreadToolCallsIn(messages: unknown): UnreadToolCall[] {
  const found: UnreadToolCall[] = [];
  if (!Array.isArray(messages)) {
    return found;
  }
  const seenIds = new Set<string>();
  for (const message of messages as Array<MessageLike | null | undefined>) {
    if (!message) {
      continue;
    }
    if (Array.isArray(message.invalid_tool_calls)) {
      for (const call of message.invalid_tool_calls as InvalidToolCall[]) {
        if (call) {
          addUnreadCall(found, seenIds, call);
        }
      }
    }
    if (Array.isArray(message.content)) {
      for (const block of message.content as InvalidToolCall[]) {
        if (block && block.type === 'invalid_tool_call') {
          addUnreadCall(found, seenIds, block);
        }
      }
    }
  }
  return found;
}

/**
 * Report every tool call a turn made that could not be read: one `tool_error`
 * event and one stderr line each.
 * @param messages - The graph's messages when the turn ended.
 * @param agentSlug - Who made the calls, for the log line: the agent's slug, with the specialist's name when one made them.
 * @param emit - This invocation's event sink.
 */
export function reportUnreadToolCalls(messages: unknown, agentSlug: string, emit: (event: AgentEvent) => void): void {
  for (const call of unreadToolCallsIn(messages)) {
    console.error(`[agent-runtime] agent ${agentSlug}: tool ${call.tool} did not run: ${UNREAD_TOOL_CALL_MESSAGE}${call.id ? ` (call ${call.id})` : ''}`);
    emit({ type: 'tool_error', tool: call.tool, message: UNREAD_TOOL_CALL_MESSAGE });
  }
}
