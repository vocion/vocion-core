/**
 * A tool that takes no input can be called on Bedrock.
 *
 * The streams here are what Bedrock Converse sends for a tool call: a block
 * start naming the tool, input deltas (none at all when the model passes no
 * arguments), and a block stop. The last group drives the real library with a
 * fake Bedrock client, because the bug this fixes lives in the library: if a
 * later version reads an empty input as no arguments, the "without the fix"
 * test fails and `./emptyToolInput.ts` can be deleted.
 */
import { ChatBedrockConverse } from '@langchain/aws';
import { describe, expect, it } from 'vitest';
import { acceptEmptyToolInput, completeEmptyToolInput } from './emptyToolInput.js';
import { unreadToolCallsIn } from './unreadToolCalls.js';

type StreamEvent = Record<string, unknown>;

/**
 * A Converse stream holding one tool call.
 * @param inputDeltas - The input text the call streams, piece by piece.
 * @yields {StreamEvent} The stream's events.
 */
async function* toolCallStream(inputDeltas: string[]): AsyncGenerator<StreamEvent> {
  yield { messageStart: { role: 'assistant' } };
  yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Let me list them.' } } };
  yield { contentBlockStop: { contentBlockIndex: 0 } };
  yield { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'tooluse_list', name: 'list_articles' } } } };
  for (const input of inputDeltas) {
    yield { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input } } } };
  }
  yield { contentBlockStop: { contentBlockIndex: 1 } };
  yield { messageStop: { stopReason: 'tool_use' } };
  yield { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } };
}

/**
 * A Converse stream holding two tool calls, neither with any input.
 * @yields {StreamEvent} The stream's events.
 */
async function* twoCalls(): AsyncGenerator<StreamEvent> {
  yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'tooluse_a', name: 'list_articles' } } } };
  yield { contentBlockStop: { contentBlockIndex: 0 } };
  yield { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'tooluse_b', name: 'list_sections' } } } };
  yield { contentBlockStop: { contentBlockIndex: 1 } };
}

/**
 * A Converse stream whose one tool call, with no input, is closed twice.
 * @yields {StreamEvent} The stream's events.
 */
async function* callClosedTwice(): AsyncGenerator<StreamEvent> {
  yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'tooluse_a', name: 'list_articles' } } } };
  yield { contentBlockStop: { contentBlockIndex: 0 } };
  yield { contentBlockStop: { contentBlockIndex: 0 } };
}

type ClientHoldingItsAnswer = { answer: AsyncIterable<StreamEvent>; send: (command: unknown) => Promise<unknown> };

/**
 * A client `send` that only works when called on its own client, as the AWS
 * client's does: it answers with the stream that client holds.
 * @param this - The client `send` was called on.
 */
function sendOwnAnswer(this: ClientHoldingItsAnswer): Promise<unknown> {
  return Promise.resolve({ stream: this.answer });
}

/**
 * A Converse stream holding only text.
 * @yields {StreamEvent} The stream's events.
 */
async function* textOnly(): AsyncGenerator<StreamEvent> {
  yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hello.' } } };
  yield { contentBlockStop: { contentBlockIndex: 0 } };
}

/**
 * Every event a stream yields, in order.
 * @param source - The stream to read to its end.
 */
async function collect(source: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of source) {
    events.push(event);
  }
  return events;
}

/**
 * The input text one block streamed, joined.
 * @param events - The stream's events.
 * @param blockIndex - The block to read.
 */
function streamedInput(events: StreamEvent[], blockIndex: number): string {
  let input = '';
  for (const event of events) {
    const delta = event.contentBlockDelta as { contentBlockIndex?: number; delta?: { toolUse?: { input?: string } } } | undefined;
    if (delta?.contentBlockIndex === blockIndex && delta.delta?.toolUse?.input) {
      input += delta.delta.toolUse.input;
    }
  }
  return input;
}

/**
 * A real Bedrock chat model whose client answers with one fixed stream
 * instead of calling AWS.
 * @param inputDeltas - The input text the model's one tool call streams.
 */
function modelAnsweringWith(inputDeltas: string[]): ChatBedrockConverse {
  const model = new ChatBedrockConverse({
    model: 'anthropic.claude-test',
    region: 'us-west-2',
    credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
  });
  (model as unknown as { client: { send: () => Promise<unknown> } }).client = {
    send: () => Promise.resolve({ stream: toolCallStream(inputDeltas) }),
  };
  return model;
}

describe('a tool call that streamed no input', () => {
  it('is given an empty object as its input, before its block closes', async () => {
    const events = await collect(completeEmptyToolInput(toolCallStream([])));

    expect(streamedInput(events, 1)).toBe('{}');

    const stopAt = events.findIndex(event => (event.contentBlockStop as { contentBlockIndex?: number } | undefined)?.contentBlockIndex === 1);
    const inputAt = events.findIndex(event => (event.contentBlockDelta as { contentBlockIndex?: number } | undefined)?.contentBlockIndex === 1);

    expect(inputAt).toBeGreaterThan(-1);
    expect(inputAt).toBeLessThan(stopAt);
  });

  it('is given it when the only input it streamed was blank, which parses no better than none', async () => {
    const message = await acceptEmptyToolInput(modelAnsweringWith(['  ', '\n'])).streamEvents('list the articles');

    expect(message.tool_calls).toEqual([expect.objectContaining({ name: 'list_articles', args: {} })]);
  });

  it('is given it once per call when two calls in one reply both streamed none', async () => {
    const events = await collect(completeEmptyToolInput(twoCalls()));

    expect(streamedInput(events, 0)).toBe('{}');
    expect(streamedInput(events, 1)).toBe('{}');
  });

  it('is given it only once when its block is closed twice', async () => {
    const events = await collect(completeEmptyToolInput(callClosedTwice()));

    expect(streamedInput(events, 0)).toBe('{}');
  });

  it('is given it when the client\'s send needs to be called on the client itself', async () => {
    const client: ClientHoldingItsAnswer = { answer: toolCallStream([]), send: sendOwnAnswer };
    const model = acceptEmptyToolInput({ client });

    const response = await model.client.send({}) as { stream: AsyncIterable<StreamEvent> };

    expect(streamedInput(await collect(response.stream), 1)).toBe('{}');
  });
});

describe('everything else in the stream', () => {
  it('leaves a call that streamed its arguments exactly as it came', async () => {
    const original = await collect(toolCallStream(['{"query":', '"refunds"}']));
    const events = await collect(completeEmptyToolInput(toolCallStream(['{"query":', '"refunds"}'])));

    expect(events).toEqual(original);
  });

  it('leaves a call whose arguments are broken JSON alone, so it is still reported as unread', async () => {
    const events = await collect(completeEmptyToolInput(toolCallStream(['{"query":'])));

    expect(streamedInput(events, 1)).toBe('{"query":');
  });

  it('adds no input to a block that is not a tool call', async () => {
    expect(await collect(completeEmptyToolInput(textOnly()))).toEqual(await collect(textOnly()));
  });
});

describe('the Bedrock model the runtime builds', () => {
  it('without the fix, loses a call to a tool with no input (delete ./emptyToolInput.ts when this fails)', async () => {
    const message = await modelAnsweringWith([]).streamEvents('list the articles');

    expect(message.tool_calls ?? []).toEqual([]);
    expect(unreadToolCallsIn([message])).toEqual([{ tool: 'list_articles', id: 'tooluse_list' }]);
  });

  it('with the fix, makes that call with no arguments', async () => {
    const message = await acceptEmptyToolInput(modelAnsweringWith([])).streamEvents('list the articles');

    expect(message.tool_calls).toEqual([expect.objectContaining({ name: 'list_articles', id: 'tooluse_list', args: {} })]);
    expect(unreadToolCallsIn([message])).toEqual([]);
  });

  it('with the fix, still passes a call\'s own arguments through', async () => {
    const message = await acceptEmptyToolInput(modelAnsweringWith(['{"query":', '"refunds"}'])).streamEvents('find refunds');

    expect(message.tool_calls).toEqual([expect.objectContaining({ name: 'list_articles', args: { query: 'refunds' } })]);
  });

  it('returns a model with no Bedrock client untouched', () => {
    const notBedrock = { invoke: () => 'ok' };

    expect(acceptEmptyToolInput(notBedrock)).toBe(notBedrock);
  });
});
