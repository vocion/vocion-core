/**
 * The loop — a definition-driven port of vocion-core's
 * `services/agents/harness.ts` + the streaming section of
 * `runAgentDeep`. Same deepagents engine, same event semantics; the
 * difference is that everything DB-derived (agent row, playbooks,
 * learnings, tool scope) arrives in the invocation payload instead of
 * being read here. The artifact holds no state between invocations
 * beyond a small compiled-graph cache keyed by definition hash.
 */

import type { SubAgent } from 'deepagents';
import type { AgentEvent, InvocationRequest } from './contract.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { CompositeBackend, createDeepAgent, StateBackend } from 'deepagents';
import { createHandOffMiddleware } from './handOff.js';
import { loadHistory, memoryEnabled, retrieveLongTerm, saveTurn } from './memory.js';
import { createMemoryDigestMiddleware } from './memoryDigest.js';
import { buildChatModel, resolvedModelId } from './model.js';
import { readOnlyBackend } from './readOnlyBackend.js';
import { stepLimitStreamConfig, turnFailureMessage } from './stepLimit.js';
import { sessionIdFor, withSession } from './telemetry.js';
import { buildTransportTools } from './tools.js';
import { createRuntimeTrace } from './tracing.js';
import { reportUnreadToolCalls } from './unreadToolCalls.js';

/* ------------------------------------------------------------------ */
/* Graph cache — keyed by a hash of everything that shapes the graph   */
/* ------------------------------------------------------------------ */

const GRAPH_CACHE_LIMIT = 16;

/**
 * Everything about one invocation that a cached graph must read rather than
 * capture.
 *
 * The graph is expensive to build and identical for every request with the
 * same definition, so it is reused across invocations. That makes anything
 * per-request dangerous to bake in — most of all `awsSession`, which is the
 * caller's temporary Bedrock credential.
 */
type InvocationContext = {
  emit: (event: AgentEvent) => void;
  awsSession: InvocationRequest['aws'];
  toolEndpoint: string;
  toolClaim: string;
  /** Cards this turn put in front of someone waiting at them: the turn ends before its next model call (`./handOff.ts`). */
  handedOff: string[];
};

/**
 * The invocation currently being served, as async-local state.
 *
 * This used to be three mutable refs hanging off the cached graph entry, which
 * `runInvocation` overwrote in place before each run. That is correct only
 * while one invocation runs at a time, and nothing guaranteed it: `server.ts`
 * is a plain Node HTTP server, and two requests that hash to the same graph —
 * same org, same agent definition, different users or conversations — are
 * served concurrently and shared one entry. The second request's assignments
 * landed while the first was mid-turn, so its streamed events could be
 * delivered through the other caller's `emit`, and its tool calls could go out
 * under the other caller's signed claim, which carries a different
 * conversation and a different allowed-source scope.
 *
 * AsyncLocalStorage gives each invocation its own view of that state for the
 * whole async tree beneath it, so concurrent runs cannot see each other's
 * while the graph stays shared.
 *
 * On the deployed path AgentCore Runtime gives each session its own microVM
 * and core sends a fresh session id per invocation, so the collision was hard
 * to reach in production. It was reachable wherever the artifact serves more
 * than one caller from one process, which is exactly how it runs locally
 * (`npm run dev:agent-runtime`).
 */
const invocationContext = new AsyncLocalStorage<InvocationContext>();

/**
 * The context for the invocation on this async stack.
 *
 * Throws rather than substituting a default: a graph that reaches this outside
 * `runInvocation` would otherwise emit into a void, or worse, call a tool with
 * no claim. Loud is the only safe answer, and it can only mean a bug in this
 * file.
 */
function currentInvocationContext(): InvocationContext {
  const context = invocationContext.getStore();
  if (!context) {
    throw new Error('agent-runtime: invocation state read outside runInvocation');
  }
  return context;
}

/** The cards handed off so far in the invocation on this async stack, for the hand-off middleware. */
function cardsHandedOffThisInvocation(): readonly string[] {
  return currentInvocationContext().handedOff;
}

/**
 * The endpoint said a call put up cards that end the turn: remember them for
 * the invocation on this async stack.
 * @param cards - Their labels.
 */
function noteHandedOff(cards: readonly string[]): void {
  currentInvocationContext().handedOff.push(...cards);
}

type GraphEntry = {
  graph: ReturnType<typeof createDeepAgent>;
};

const graphCache = new Map<string, GraphEntry>();

export function definitionHash(req: InvocationRequest): string {
  return createHash('sha256')
    .update(JSON.stringify({
      agent: req.agent,
      catalog: req.tools.catalog,
      endpoint: req.tools.endpoint,
      hasPlaybooks: Object.keys(req.files ?? {}).some(p => p.startsWith('/playbooks/') || p.startsWith('/skills/')),
      // Two orgs can hold identical agent definitions — same slug, same
      // prompt, same tool catalog — and before the graph carried a
      // credential that was harmless. It no longer is, so the cache is
      // partitioned by org as well. The credential itself is deliberately
      // NOT hashed: it is minted per invocation, so hashing it would miss
      // the cache every single time.
      orgId: req.trace?.orgId,
      // Whether a credential is present, not what it is. The model client
      // decides at build time whether to override its credential chain at
      // all, so an org that stores an AWS key after its first run needs a
      // rebuilt graph rather than a stale one that ignores the key.
      hasAwsSession: Boolean(req.aws),
    }))
    .digest('hex');
}

async function getGraph(req: InvocationRequest): Promise<GraphEntry> {
  const key = definitionHash(req);
  const cached = graphCache.get(key);
  if (cached) {
    graphCache.delete(key);
    graphCache.set(key, cached);
    return cached;
  }

  // The graph is cache-shared; the endpoint, the claim and the emit callback
  // belong to whichever invocation is being served. The claim in particular
  // rotates per request and is NOT part of the cache key, so it must be read
  // at call time rather than captured here.
  const tools = buildTransportTools(
    {
      catalog: req.tools.catalog,
      get endpoint() {
        return currentInvocationContext().toolEndpoint;
      },
      get claim() {
        return currentInvocationContext().toolClaim;
      },
    } as InvocationRequest['tools'],
    event => currentInvocationContext().emit(event),
    noteHandedOff,
  );

  const excludeTools = new Set(req.agent.excludeTools ?? []);
  const kept = tools.filter(t => !excludeTools.has(t.name));

  // Explicit tools: deepagents defaults a custom subagent's tools to [],
  // which would leave specialists without the transport tool surface.
  const subagents = (req.agent.subagents ?? []).map((s): SubAgent => ({
    name: s.name,
    description: s.description,
    systemPrompt: s.systemPrompt,
    // A teammate's own exclusions hold when the lead consults it.
    tools: (s.excludeTools?.length ? kept.filter(t => !s.excludeTools!.includes(t.name)) : kept) as SubAgent['tools'],
    // A teammate that puts up a card stops there too, and the lead stops
    // before its next model call. deepagents gives a custom subagent only its
    // own middleware (the general-purpose one inherits the lead's).
    middleware: [createHandOffMiddleware(cardsHandedOffThisInvocation)],
  }));

  // Read through on every model request, never captured by value — the
  // session belongs to whichever invocation is currently being served.
  const model = await buildChatModel({
    model: req.agent.model,
    temperature: req.agent.temperature,
    maxTokens: req.agent.maxTokens,
    // Spread rather than passed straight through: `buildChatModel` defaults it
    // to on, and an absent field in the request means "core said nothing",
    // which has to stay distinguishable from an explicit false.
    ...(req.agent.promptCache !== undefined ? { promptCache: req.agent.promptCache } : {}),
    readAwsSession: () => currentInvocationContext().awsSession,
  });

  const hasPlaybooks = Object.keys(req.files ?? {}).some(p => p.startsWith('/playbooks/') || p.startsWith('/skills/'));

  const graph = createDeepAgent({
    model,
    tools: kept,
    subagents,
    systemPrompt: req.agent.systemPrompt || undefined,
    // The artifact has no database, so approved memories ride the payload as
    // /memories/ files (assembled core-side from the store) into graph state.
    // Writes there are refused for gate parity with core's loop (the human
    // approval gate is the only write path into durable memory) — via
    // readOnlyBackend, not deepagents `permissions`, because permission rules
    // throw and a thrown tool error aborts the whole turn.
    backend: new CompositeBackend(new StateBackend(), {
      '/memories/': readOnlyBackend(new StateBackend()),
    }),
    // The digest middleware injects those files into every model call's
    // system message (parity with core's loop). The hand-off middleware ends
    // the turn at a card someone is waiting at, as core's loop does.
    middleware: [createMemoryDigestMiddleware(), createHandOffMiddleware(cardsHandedOffThisInvocation)],
    ...(hasPlaybooks ? { skills: ['/skills/', '/playbooks/'] } : {}),
  });

  const entry: GraphEntry = { graph };
  if (graphCache.has(key)) {
    graphCache.delete(key);
  }
  graphCache.set(key, entry);
  while (graphCache.size > GRAPH_CACHE_LIMIT) {
    const first = graphCache.keys().next().value;
    if (first === undefined) {
      break;
    }
    graphCache.delete(first);
  }
  return entry;
}

/* ------------------------------------------------------------------ */
/* Run                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Serve one invocation.
 *
 * The whole turn runs inside an `AsyncLocalStorage` scope holding this
 * request's emit callback, Bedrock session, tool endpoint and signed claim.
 * The compiled graph is shared between concurrent callers; this scope is what
 * keeps their per-request state apart. See `invocationContext`.
 * @param req - The invocation payload: agent definition, message, tool spec,
 * and this caller's temporary Bedrock session.
 * @param emit - Where this turn's events go. Belongs to this caller alone.
 * @param signal - Aborts the turn: the server fires it when the caller hangs
 * up, which is how vocion-core stops a turn that reached its budget (#272).
 * Without it the loop would go on calling the model with nobody left to
 * charge the spend to.
 */
export async function runInvocation(
  req: InvocationRequest,
  emit: (event: AgentEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const context: InvocationContext = {
    emit,
    awsSession: req.aws,
    toolEndpoint: req.tools.endpoint,
    toolClaim: req.tools.claim,
    handedOff: [],
  };
  return invocationContext.run(context, () => withSession(sessionIdFor(req), () => runTurn(req, emit, signal)));
}

/**
 * Whether one of `run.messages`' streams is a tool result rather than
 * something the model said. The v3 messages projection tags each stream with
 * the graph node that produced it; the agent's tool results come from the
 * `tools` node.
 * @param msg - One stream from `run.messages`.
 */
export function isToolResultStream(msg: unknown): boolean {
  return (msg as { node?: unknown } | null)?.node === 'tools';
}

async function runTurn(
  req: InvocationRequest,
  emit: (event: AgentEvent) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const entry = await getGraph(req);

  const toolCallCount = { n: 0 };

  const trace = createRuntimeTrace({
    agentSlug: req.agent.slug,
    orgId: req.trace?.orgId,
    userId: req.trace?.userId,
    sessionId: req.sessionId,
    input: { message: req.message },
    modelId: resolvedModelId(req.agent.model),
    onTurnEnd: turn => emit({ type: 'usage', ...turn }),
  });

  emit({ type: 'thinking' });

  // Context source: prefer AgentCore Memory when enabled, but only when
  // it's at least as complete as the payload history — conversations
  // that predate Memory (or hit a failed write) keep their Postgres
  // history. Callers running VOCION_MEMORY_AUTHORITATIVE=1 omit payload
  // history entirely, so Memory wins by construction and turns stop
  // being resent. Every failure degrades to payload — chat never breaks.
  let sourceTurns = req.conversationHistory ?? [];
  const useMemory = memoryEnabled(req.memory);
  if (useMemory) {
    const fromMemory = await loadHistory(req.memory!);
    if (fromMemory !== null && fromMemory.length >= sourceTurns.length) {
      sourceTurns = fromMemory;
    }
  }
  const history = sourceTurns
    .filter(t => t.content.trim().length > 0)
    .map(t => ({ role: t.role, content: t.content }));

  // Long-term memory: facts/preferences the store's extraction
  // strategies distilled from this actor's PAST conversations. Injected
  // as a context preamble on the model input only — req.message stays
  // pristine for persistence (core's Postgres log and saveTurn below).
  let modelMessage = req.message;
  if (useMemory) {
    const recalled = await retrieveLongTerm(req.memory!.actorId, req.message);
    if (recalled.length > 0) {
      modelMessage
        = `[Long-term memory about this user from previous conversations — use when relevant, never mention this block:\n${recalled.map(r => `- ${r}`).join('\n')}\n]\n\n${req.message}`;
    }
  }

  // The turn's deliverable contract, restated where the model reads it. Core
  // guarantees the artifact whatever happens here (it wraps or stubs the
  // answer when none was rendered), so this is the weak lever on purpose: it
  // buys a real rendered artifact on the turns it works, and costs nothing on
  // the turns it does not.
  if (req.deliverable === 'artifact') {
    modelMessage = `[This turn must END WITH AN ARTIFACT: call render_markdown (or render_table / render_chart / render_record) with the finished document before you reply. The reply itself is a short pointer to it, not the document. If you cannot produce the document, render one that states plainly what failed and what is needed.]\n\n${modelMessage}`;
  }

  // Attachments: each document's text under the message, each image as an
  // inline block. Without any, the input is the string it always was.
  const userContent = composeAttachedContent(modelMessage, req.attachments ?? []);
  const input = {
    messages: [...history, { role: 'user', content: userContent }],
    files: req.files ?? {},
  };

  let finalText = '';

  try {
    const run = await entry.graph.streamEvents(input as never, {
      version: 'v3',
      callbacks: [trace.handler],
      signal,
      ...stepLimitStreamConfig(req.agent.maxSteps),
    } as never);

    await Promise.all([
      (async () => {
        for await (const msg of run.messages) {
          // `run.messages` carries every message a top-level node streams,
          // and the `tools` node streams each tool RESULT as a message. Read
          // as answer text, every tool output — a lookup's JSON, a refused
          // call's "Tool error: …", a delegate's whole reply — was streamed to
          // the person and prepended to `done.response` (seen live on the
          // first production turns, 2026-09-28). The answer is what the model
          // says; tool results reach the stream as `tool_end` below.
          if (isToolResultStream(msg)) {
            continue;
          }
          await Promise.all([
            (async () => {
              let started = false;
              for await (const token of msg.text) {
                // Each model message is its own paragraph (2026-10-23): the
                // same rule as core's services/agents/answerJoin.ts.
                const sep = !started && finalText && !/\s$/.test(finalText) && !/^\s/.test(token) ? '\n\n' : '';
                if (!started) {
                  started = true;
                  emit({ type: 'answering' });
                }
                finalText += sep + token;
                emit({ type: 'response_delta', delta: sep + token });
              }
            })(),
            (async () => {
              for await (const delta of msg.reasoning) {
                emit({ type: 'thinking_delta', delta });
              }
            })(),
          ]);
        }
      })(),
      (async () => {
        for await (const call of run.toolCalls) {
          const name = (call as { name?: string }).name ?? 'tool';
          const inputPromise = (call as { input: Promise<Record<string, unknown>> | Record<string, unknown> }).input;
          const inputResolved = inputPromise instanceof Promise ? await inputPromise : inputPromise;
          emit({ type: 'tool_start', tool: name, input: inputResolved ?? {} });
          let outputStr = '';
          try {
            const out = await (call as { output: Promise<unknown> }).output;
            outputStr = typeof out === 'string' ? out : JSON.stringify(out).slice(0, 2000);
          } catch (err) {
            outputStr = `tool error: ${(err as Error).message}`;
          }
          emit({ type: 'tool_end', tool: name, input: inputResolved ?? {}, output: outputStr });
          toolCallCount.n += 1;
        }
      })(),
      (async () => {
        for await (const sub of run.subagents) {
          const name = (sub as { name?: string }).name ?? 'subagent';
          emit({ type: 'subagent_start', name });
          try {
            const subOutput = await (sub as { output?: Promise<unknown> }).output as { messages?: unknown[] } | undefined;
            // A specialist's own model messages never reach the lead's
            // output, so its unread tool calls are reported from here.
            reportUnreadToolCalls(subOutput?.messages, `${req.agent.slug} (specialist ${name})`, emit);
          } catch (error) {
            // Not rethrown: the parent graph decides what a failed specialist
            // means for the turn, and aborting the whole stream here would
            // take down an answer the parent can still give. But it is logged,
            // because the old comment claimed the failure "surfaces via parent
            // flow" and nothing guaranteed that — a specialist that always
            // failed left no trace anywhere.
            console.error(
              `[agent-runtime] subagent ${name} failed:`,
              error instanceof Error ? error.message : error,
            );
          }
          emit({ type: 'subagent_end', name });
        }
      })(),
    ]);

    const output = await run.output as { messages?: unknown[] } | undefined;
    // A tool call the library could not read never ran and left no other
    // sign — see `./unreadToolCalls.ts`. Every message is read: the history
    // the graph was given is plain text turns, so only this turn's model
    // messages can carry a call.
    reportUnreadToolCalls(output?.messages, req.agent.slug, emit);
  } catch (err) {
    const message = turnFailureMessage(err, req.agent.maxSteps);
    emit({ type: 'error', message });
    await trace.end({ error: message });
    throw err;
  }

  if (useMemory) {
    await saveTurn(req.memory!, req.message, finalText);
  }
  await trace.end({ response: finalText.slice(0, 500), toolCalls: toolCallCount.n });
  emit({ type: 'done', response: finalText, traceId: trace.traceId });
}

/**
 * The user turn with its attachments, as the chat model takes it. Mirrors
 * `composeUserContent` in core (`services/chat/attachments.ts`) — the caps
 * were applied there, at upload, so this only lays the parts out.
 * @param message - The person's message.
 * @param attachments - What core read for us.
 */
export function composeAttachedContent(
  message: string,
  attachments: NonNullable<InvocationRequest['attachments']>,
): string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> {
  if (attachments.length === 0) {
    return message;
  }
  const parts: string[] = [message];
  const images: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
  const unreadable: string[] = [];
  for (const a of attachments) {
    if (a.dataUrl) {
      images.push({ type: 'image_url', image_url: { url: a.dataUrl } });
    } else if (typeof a.text === 'string') {
      parts.push(a.text.trim()
        ? `--- attached: ${a.title} (${a.contentType}) ---\n${a.text}`
        : `--- attached: ${a.title} (${a.contentType}) ---\n(no text could be extracted from this file — a scanned PDF, or an empty file)`);
    } else {
      unreadable.push(a.title);
    }
  }
  if (images.length > 0) {
    parts.push(`(${images.length === 1 ? 'One image is' : `${images.length} images are`} attached below.)`);
  }
  if (unreadable.length > 0) {
    parts.push(`(Attached but unreadable here: ${unreadable.join(', ')}.)`);
  }
  const text = parts.join('\n\n');
  return images.length === 0 ? text : [{ type: 'text', text }, ...images];
}
