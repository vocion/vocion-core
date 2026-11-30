/**
 * Let a tool that takes no input be called on Bedrock.
 *
 * A model calling a tool with no arguments streams the call with no input
 * text at all, and on this loop that call never ran. LangGraph's v3 events
 * make the model take `@langchain/aws`'s event-stream path, whose converter
 * (`utils/stream_events.js`, 1.4.2) starts every tool call with the argument
 * text `""` and only appends input that is not empty. `@langchain/core` then
 * parses that text with `JSON.parse(chunk.args ?? "{}")`
 * (`language_models/compat.js`, 1.2.14), and `??` covers a
 * missing value, not an empty string — so the call comes out as an
 * `invalid_tool_call` ("Failed to parse tool call arguments as JSON"), the
 * graph has no tool to run, and the turn ends on the sentence that announced
 * the call. Seen live on a deployed runtime (2026-11-30): an agent whose first
 * step is a list tool with no input never got its list, on every turn. Tools
 * that take arguments were untouched, which is why it read as a flaky model.
 * The library's other path, which builds message chunks
 * (`handleConverseStreamContentBlockStart` in `utils/message_outputs.js`),
 * starts a call with no argument text at all, so a loop on that path never
 * showed this.
 *
 * So this sits on the same seam as `./reasoningSignatures.ts`, the Bedrock
 * client's `send`: when a tool call's block closes having streamed no input,
 * one input delta carrying `{}` is put in front of the close. A call that
 * streamed any input is passed through untouched, including one whose JSON is
 * broken — that is a real failure and `./unreadToolCalls.ts` reports it.
 * Delete this when the library reads an empty input as no arguments.
 */

type ToolInputStreamEvent = {
  contentBlockStart?: { contentBlockIndex?: number; start?: { toolUse?: { toolUseId?: string } } };
  contentBlockDelta?: { contentBlockIndex?: number; delta?: { toolUse?: { input?: string } } };
  contentBlockStop?: { contentBlockIndex?: number };
};
type ConverseResponse = { stream?: AsyncIterable<ToolInputStreamEvent> };
type ConverseSend = (command: unknown, ...rest: unknown[]) => Promise<unknown>;
type SendableClient = { send: ConverseSend };

/** The input a call with no arguments is given: an empty JSON object. */
const NO_ARGUMENTS = '{}';

/**
 * Pass a Converse stream through, giving `{}` to every tool call that closed
 * without streaming any input, or only blank input.
 * @param source - The response stream.
 * @yields {ToolInputStreamEvent} Every event of the source, with one added input event per empty call.
 */
export async function* completeEmptyToolInput(source: AsyncIterable<ToolInputStreamEvent>): AsyncGenerator<ToolInputStreamEvent> {
  // Block index of each tool call still open, with whether any input that is
  // not blank has arrived. Blank input parses no better than none.
  const inputSeen = new Map<number, boolean>();
  for await (const event of source) {
    const started = event.contentBlockStart;
    if (started?.start?.toolUse) {
      inputSeen.set(started.contentBlockIndex ?? 0, false);
    }
    const delta = event.contentBlockDelta;
    if (delta?.delta?.toolUse?.input?.trim()) {
      const index = delta.contentBlockIndex ?? 0;
      if (inputSeen.has(index)) {
        inputSeen.set(index, true);
      }
    }
    const stopped = event.contentBlockStop;
    if (stopped) {
      const index = stopped.contentBlockIndex ?? 0;
      if (inputSeen.get(index) === false) {
        yield { contentBlockDelta: { contentBlockIndex: index, delta: { toolUse: { input: NO_ARGUMENTS } } } };
      }
      inputSeen.delete(index);
    }
    yield event;
  }
}

/**
 * Send one Converse command and complete the empty tool inputs in the stream
 * it answers with. A response that is not streamed carries each call's input
 * as a whole object already and is returned as it came.
 * @param send - The client's own `send`, bound to the client.
 * @param command - The command to send.
 * @param rest - Whatever else the caller passed `send`.
 */
async function sendCompletingEmptyToolInput(send: ConverseSend, command: unknown, ...rest: unknown[]): Promise<unknown> {
  const response = await send(command, ...rest) as ConverseResponse | undefined;
  if (response?.stream) {
    response.stream = completeEmptyToolInput(response.stream);
  }
  return response;
}

/**
 * Wrap a Bedrock chat model's client so a tool call with no input reaches the
 * graph as a call with `{}`. Returns the same model.
 * @param model - A `ChatBedrockConverse` (or subclass) instance.
 */
export function acceptEmptyToolInput<T>(model: T): T {
  const client = (model as unknown as { client?: SendableClient }).client;
  if (!client || typeof client.send !== 'function') {
    return model;
  }
  client.send = sendCompletingEmptyToolInput.bind(null, client.send.bind(client));
  return model;
}
