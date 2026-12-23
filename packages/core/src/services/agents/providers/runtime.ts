/**
 * BYOA runtime provider — `harness.provider: runtime`.
 *
 * Runs the agent on the standalone runtime artifact
 * (packages/agent-runtime) instead of the in-process deepagents loop.
 * The artifact is GENERIC: this provider assembles everything per
 * invocation — the compiled agent definition, mounted playbook/learning
 * files, the tool catalog, and a signed TenantClaim — and streams the
 * artifact's AgentEvents back to the caller verbatim, so the SSE route
 * and chat UI need no changes (same contract as the other providers).
 *
 * Where the artifact runs is configuration:
 *   - VOCION_AGENT_RUNTIME_ARN set → the deployed AgentCore Runtime,
 *     invoked via the AWS SDK (SigV4, streamed SSE response).
 *   - else VOCION_AGENT_RUNTIME_URL (default http://localhost:8080) →
 *     plain HTTP to a locally running artifact
 *     (npm run dev -w @vocion/agent-runtime).
 * Same artifact, same payload, same event stream — only the transport
 * differs. NOTE for the deployed path: the tool endpoint URL sent in
 * the payload must be reachable FROM AWS (VOCION_TOOL_ENDPOINT_URL);
 * localhost only works for the local transport.
 *
 * Bedrock credentials: the artifact has no database access and no KMS
 * grant, so it cannot resolve the org's stored AWS key itself. Core mints a
 * short-lived STS session from that key and sends it in the payload; the
 * artifact signs Bedrock with it, so model spend lands on the customer's
 * account. An org that stored no key sends no credential and the artifact
 * falls through to its own chain — the platform's secrets. See
 * `mintBedrockSessionForRuntime`.
 *
 * Budget accounting: the artifact can't reach the DB, so it emits
 * runtime-internal `usage` events per model turn; we charge
 * BudgetService here and do NOT forward those to the browser.
 */

import type { AgentEvent } from '../types';
import { Buffer } from 'node:buffer';
import { and, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { mintBedrockSessionForRuntime } from '@/libs/llm/bedrockCredentials';
import { clockLine, resolveTimeZone } from '@/libs/time/zone';
import { agentSchema } from '@/models/Schema';
import { chargeUsage } from '@/services/BudgetService';
import { conversationSessionId } from '@/services/evals/sessionIds';
import { TurnBudgetGuard } from '../budgetStop';
import { signClaim } from '../claims';
import { buildAgentDefinition, buildInitialFiles } from '../harness';
import { memoryMountPaths } from '../memoryDigest';
import { runtimeContextFromScope, workScopeFor } from '../runtimeContext';
import { buildToolCatalog } from '../tools/registry';

/**
 * Container events that mean the turn is going on to another model call or
 * tool: after a charged call crossed its budget, the first of these stops the
 * relay (#272). `done`, `error`, `usage` and the ends of tools and delegations
 * already running are let through, so a turn that finished on the call that
 * crossed the cap keeps its answer.
 */
const STARTS_MORE_WORK: ReadonlySet<AgentEvent['type']> = new Set(['thinking', 'answering', 'response_delta', 'thinking_delta', 'tool_start', 'subagent_start']);

const RUNTIME_URL = (): string => process.env.VOCION_AGENT_RUNTIME_URL ?? 'http://localhost:8080';
const TOOL_ENDPOINT = (): string =>
  process.env.VOCION_TOOL_ENDPOINT_URL
  ?? `${process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000'}/api/internal/agent-tools`;

export type RuntimeRunOptions = {
  orgId: string;
  agentSlug: string;
  message: string;
  /** Files attached to this turn — carried to the container as text and inline image data. */
  attachments?: import('@/services/chat/attachments').LoadedAttachment[];
  userId?: string;
  allowedSourceSlugs?: string[];
  missionSlug?: string;
  /** The mission_run driving this turn — carried in the claim so the tool calls it makes are the run's. */
  missionRunId?: number;
  /** Persisted conversation id — keys the AgentCore Memory session (Phase 5). */
  conversationId?: number;
  /** The person's zone for this turn; the workspace's when absent. */
  timeZone?: string;
  /** Where the person is in the app — carried in the claim for `page_context` and record-scoped tools. */
  pageContext?: import('@/services/chat/pageContext').PageContext;
  /** A turn a person started in chat: their own MCP servers join it, on the claim too (`followingSources.ts`). */
  personTurn?: boolean;
  /** The turn hands its caller cards to tap; signed into the claim for the tools (`claims.ts`). */
  endUserCards?: boolean;
  /**
   * The end user's own tokens for this turn, keyed by source slug, signed into
   * the claim for the REST tools (`claims.ts`). The claim rides the invocation
   * payload to the agent runtime, readable for the claim's life, so the tokens
   * are never put anywhere else in the payload and the caller should mint them
   * short-lived.
   */
  endUserTokens?: Record<string, string>;
  /**
   * What this turn's spans are grouped under, as `session.id`.
   *
   * AWS groups spans into a session by this id, and a session is the unit its
   * evaluators score. Left unset it falls back to the conversation, and with
   * no conversation either the runtime falls back to the agent slug — which
   * collapses every turn from every user into one session, so anything that
   * reads sessions sees one enormous run per agent. Callers that know what the
   * turn belongs to should say so; the eval runner does.
   */
  sessionId?: string;
  conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /**
   * What the turn owes (`libs/chat/deliverable.ts`). Carried into the payload
   * so the out-of-process loop knows too — the core-side backstop still
   * guarantees the artifact, but a loop that knows an artifact was asked for
   * can render one itself, which is always better than being wrapped.
   */
  deliverable?: 'artifact' | 'answer';
  onEvent?: (event: AgentEvent) => void;
};

export async function runAgentOnRuntime(opts: RuntimeRunOptions): Promise<{
  response: string;
  traceId: string;
  toolCalls: Array<{ tool: string; input: Record<string, unknown>; output: string }>;
}> {
  const emit = opts.onEvent ?? (() => {});

  const [row] = await db
    .select()
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, opts.orgId), eq(agentSchema.slug, opts.agentSlug)));
  if (!row) {
    throw new Error(`agent ${opts.agentSlug} not found`);
  }

  // The SAME definition the in-process loop compiles: the system prompt with
  // the shared rules appended (clock, output discipline, capabilities,
  // initiative, operating intent) and the delegation roster derived from the
  // registry. The container used to get the bare `system_prompt` column and
  // the deprecated inline `subagents`, which made a lead that moved here
  // unable to reach its own team.
  const definition = await buildAgentDefinition(opts.orgId, opts.agentSlug);
  const timeZone = resolveTimeZone(opts.timeZone, definition.defaultTimeZone);

  // The catalog needs the same ctx shape the endpoint rebuilds at
  // execution time — descriptions embed source/operation lists, and
  // plugin-owned tools exist only when their plugin is on. The definition
  // already carries the resolved scope, so nothing is read twice.
  // The person's own servers, so the catalog the container sees and the tools
  // the endpoint runs agree (the endpoint reads them again from the claim).
  const { followingMcpSources } = await import('@/services/outboundMcp/followingSources');
  const followingMcp = opts.personTurn && !opts.missionRunId
    ? await followingMcpSources({ userId: opts.userId, orgId: opts.orgId, personTurn: true }).catch(() => [])
    : [];
  // The work's project (set where the turn started, `runAgentDeep`) and the
  // connections it may not use, so the catalog offers no tool for another
  // project's connection; the claim carries the project to the endpoint.
  const work = await workScopeFor(opts.orgId);
  const catalog = buildToolCatalog(runtimeContextFromScope(opts.orgId, row, definition, {
    ...work,
    userId: opts.userId,
    allowedSourceSlugs: opts.allowedSourceSlugs,
    missionSlug: opts.missionSlug,
    missionRunId: opts.missionRunId,
    timeZone,
    pageContext: opts.pageContext,
    conversationId: opts.conversationId,
    ...(opts.endUserCards ? { endUserCards: true } : {}),
    ...(followingMcp.length > 0 ? { followingMcp } : {}),
  }));

  const claim = signClaim({
    orgId: opts.orgId,
    agentSlug: row.slug,
    userId: opts.userId,
    allowedSourceSlugs: opts.allowedSourceSlugs,
    missionSlug: opts.missionSlug,
    missionRunId: opts.missionRunId,
    conversationId: opts.conversationId,
    timeZone,
    pageContext: opts.pageContext,
    ...(opts.personTurn && !opts.missionRunId ? { personTurn: true } : {}),
    ...(opts.endUserCards ? { endUserCards: true } : {}),
    ...(opts.endUserTokens ? { endUserTokens: opts.endUserTokens } : {}),
    ...(work.workProjectId !== null ? { workProjectId: work.workProjectId } : {}),
  });

  const files = await buildInitialFiles(opts.orgId, opts.agentSlug, { userId: opts.userId, missionSlug: opts.missionSlug });
  const hc = row.harnessConfig ?? {};

  // Silent signal for the adoption surfaces (same as the in-process loop):
  // the chat consumer has no case for it, so the transcript is untouched.
  const memoryPaths = memoryMountPaths(files);
  if (memoryPaths.length > 0) {
    emit({ type: 'memories_mounted', paths: memoryPaths });
  }

  // Resolved for every run, not only for `modelProvider: bedrock` agents:
  // which vendor the artifact actually calls depends on ITS environment
  // (no ANTHROPIC_API_KEY means Bedrock), which core cannot see from here.
  // Sending the session whenever the org has one keeps the deployed path
  // billed to the customer without core having to guess.
  const awsSession = await mintBedrockSessionForRuntime(opts.orgId);

  // AgentCore Memory session (Phase 5, opt-in): keyed by the persisted
  // conversation. Default posture is belt-and-suspenders — history still
  // rides the payload and the artifact prefers whichever source is more
  // complete. VOCION_MEMORY_AUTHORITATIVE=1 omits payload history for
  // the real token savings once Memory-backed conversations are trusted.
  // The actor id MUST carry orgId, exactly like sessionId above: long-term
  // memory (facts/preferences, see memory.ts retrieveLongTerm) is namespaced
  // by actor alone, with no org dimension of its own. Without orgId here, a
  // user who belongs to two orgs would share one long-term memory across
  // both, and every run with no userId (missions, background work) would
  // collapse onto the single literal actor "system" shared by every org in
  // the memory store. This intentionally changes the actor id format, which
  // orphans any long-term records already written under the old unscoped
  // namespaces (`/facts/<userId-or-system>`, `/preferences/<userId-or-system>`)
  // — those records become unreachable. That is the point: an unscoped
  // record could belong to the wrong org, so leaving it unreachable is safer
  // than migrating it forward under a guessed org.
  // A turn for a product's end user (endUserTokens, endUserCards) gets no
  // memory at all: every end user reaches core as the one caller, so the
  // actor id above would be shared by all of them, and long-term facts
  // distilled from one person's turn (a balance, a counterparty) would be
  // recalled into the next person's. Until a turn carries the end user's own
  // identity there is nothing safe to key memory on.
  const endUserTurn = Boolean(opts.endUserTokens || opts.endUserCards);
  const memorySession = process.env.VOCION_AGENTCORE_MEMORY_ID && opts.conversationId && !endUserTurn
    ? {
        sessionId: conversationSessionId(opts.conversationId, opts.orgId),
        actorId: `${opts.orgId}-${opts.userId ?? 'system'}`.replace(/[^\w-]/g, '-').slice(0, 100),
      }
    : undefined;
  const omitHistory = memorySession && process.env.VOCION_MEMORY_AUTHORITATIVE === '1';

  // Same id the memory session uses for the same conversation, so a trace and
  // the memory that turn wrote can be found from one another.
  const sessionId = opts.sessionId
    ?? (opts.conversationId ? conversationSessionId(opts.conversationId, opts.orgId) : undefined);

  // The container has no database and no artifacts volume: a document travels
  // as its text, an image as a data URL, both read here.
  const { attachmentsForWire } = await import('@/services/chat/attachments');
  const attachments = await attachmentsForWire(opts.attachments ?? []);
  const payload = {
    version: 1 as const,
    agent: {
      slug: row.slug,
      name: row.name,
      systemPrompt: definition.systemPrompt ?? row.systemPrompt,
      model: hc.model,
      temperature: row.temperature ? Number(row.temperature) : undefined,
      maxTokens: hc.maxTokens,
      // Absent when unset, so the runtime keeps deepagents' own limit.
      ...(hc.maxSteps ? { maxSteps: hc.maxSteps } : {}),
      subagents: definition.subagentSpecs.map(s => ({
        name: s.name,
        description: s.description,
        systemPrompt: s.systemPrompt,
        ...(definition.teammateExcludes?.[s.name] ? { excludeTools: definition.teammateExcludes[s.name] } : {}),
      })),
      excludeTools: hc.excludeTools,
      // Sent only when the author wrote it. The runtime defaults to caching
      // on, so an absent field means "nothing said" and a present `false`
      // means an agent whose prompt must not be cached — the same distinction
      // `chatModelOptionsFor` keeps on the in-process loop.
      ...(hc.promptCache !== undefined ? { promptCache: hc.promptCache } : {}),
    },
    // NOW rides on the turn, exactly as on the in-process loop (`clockLine`
    // in `runAgentDeep`): the prompt's clock rules say what to do with it, and
    // a turn that carries no date cannot tell a stale document from today's.
    message: `${clockLine(new Date(), timeZone)}\n\n${opts.message}`,
    ...(opts.deliverable ? { deliverable: opts.deliverable } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    conversationHistory: omitHistory ? undefined : opts.conversationHistory,
    files,
    tools: { endpoint: TOOL_ENDPOINT(), catalog, claim },
    ...(awsSession ? { aws: awsSession } : {}),
    trace: { orgId: opts.orgId, userId: opts.userId ?? 'system' },
    ...(sessionId ? { sessionId } : {}),
    memory: memorySession,
  };

  // Relay the artifact's SSE stream. `usage` is consumed here (budget
  // charge), everything else forwards verbatim.
  let response = '';
  let traceId = '';
  const toolCalls: Array<{ tool: string; input: Record<string, unknown>; output: string }> = [];
  let errorMessage: string | null = null;
  // Reads the caps again after each model call the container reports, and
  // once one is crossed aborts the stream at the first sign of more work
  // (#272) — the preflight in `runAgent` only sees the turn's start. A turn
  // that crossed its cap on its last call still delivers its `done`.
  const budgetGuard = new TurnBudgetGuard(opts.orgId, opts.agentSlug);

  const handleEvent = async (event: AgentEvent): Promise<void> => {
    if (budgetGuard.crossed && STARTS_MORE_WORK.has(event.type)) {
      budgetGuard.beforeModelCall();
      return;
    }
    if (event.type === 'usage') {
      await chargeUsage({
        orgId: opts.orgId,
        agentSlug: opts.agentSlug,
        model: event.model,
        usage: {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cacheReadTokens: event.cacheReadTokens,
          cacheWriteTokens: event.cacheWriteTokens,
          ...(event.cacheWrite1hTokens ? { cacheWrite1hTokens: event.cacheWrite1hTokens } : {}),
        },
        ...(traceId ? { traceId } : {}),
      }).catch((err) => {
        // Charging is best-effort against the event stream — we never want a
        // billing hiccup to abort someone's chat turn — but a swallowed
        // failure here means budget enforcement silently stops working for
        // this org. Logged as an error, with its cause, where production reads.
        const error = err instanceof Error ? err : new Error(String(err));
        import('@/libs/Logger')
          .then(({ logger }) => logger.error('runtime provider: a model call was not charged (usage NOT recorded)', { orgId: opts.orgId, agentSlug: opts.agentSlug, model: event.model, error: error.message, cause: error.cause ? String(error.cause) : undefined }))
          .catch(() => console.error(`runtime provider: budget charge failed for org ${opts.orgId} agent ${opts.agentSlug} (usage NOT recorded): ${error.message}`));
      });
      await budgetGuard.afterModelCall();
      return;
    }
    if (event.type === 'tool_end') {
      toolCalls.push({ tool: event.tool, input: event.input, output: event.output });
      // Skill reads happen inside the artifact (file tools never cross the
      // transport), so capability usage is recorded here from the event
      // stream. Domain-tool rows are written by the tool endpoint instead.
      if (event.tool === 'read_file') {
        const path = typeof event.input?.file_path === 'string'
          ? event.input.file_path
          : (typeof event.input?.path === 'string' ? event.input.path : '');
        const m = path.match(/^\/(?:skills|playbooks)\/([^/]+)\//);
        if (m) {
          const { persistToolCall } = await import('../toolCallRecord');
          void persistToolCall({
            ctx: {
              orgId: opts.orgId,
              userId: opts.userId,
              agentSlug: opts.agentSlug,
              conversationId: opts.conversationId,
              provider: 'runtime',
              connectorSources: [],
              objectTypeSlugs: [],
              searchConfig: {},
              harnessConfig: {},
              emit: () => {},
              citationSeq: { current: 0 },
            },
            tool: 'skill_read',
            input: { slug: m[1], path },
            output: '',
            durationMs: 0,
            ns: '',
          });
        }
      }
    }
    if (event.type === 'tool_error') {
      // Logged here as well as inside the artifact, because this is the side
      // holding the org and agent — and because the most common cause is a
      // VOCION_TOOL_ENDPOINT_URL this deployment set wrong, where every tool
      // fails identically while the agent still answers fluently from the
      // model alone. The turn is deliberately NOT failed: the model has the
      // failure as that tool's output and may still give a useful answer.
      console.warn(
        `runtime provider: tool ${event.tool} failed for org ${opts.orgId} agent ${opts.agentSlug}`
        + `${event.status === undefined ? '' : ` (status ${event.status})`}: ${event.message}`,
      );
    }
    if (event.type === 'done') {
      response = event.response;
      traceId = event.traceId ?? '';
    }
    if (event.type === 'error') {
      errorMessage = event.message;
    }
    emit(event);
  };

  // SSE frame parser shared by both transports.
  let buffer = '';
  const handleChunk = async (chunk: string): Promise<void> => {
    buffer += chunk;
    let sep = buffer.indexOf('\n\n');
    // A budget stop ends the relay at the frame that would have started more
    // work: whatever the container sent after it is not the person's answer.
    while (sep >= 0 && !budgetGuard.stoppedBy) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      sep = buffer.indexOf('\n\n');
      const data = frame
        .split('\n')
        .filter(l => l.startsWith('data: '))
        .map(l => l.slice('data: '.length))
        .join('');
      if (!data) {
        continue; // keepalive comment frame
      }
      try {
        await handleEvent(JSON.parse(data) as AgentEvent);
      } catch (err) {
        // A truncated or malformed frame silently drops whatever event it
        // carried — possibly a response_delta, done, or error — which is
        // invisible in production if we say nothing. Log it, but keep
        // skipping just this one frame rather than aborting the stream:
        // one bad frame does not mean the rest of the run is unusable, and
        // ending the run here would lose a response the model may still
        // finish producing in later frames.
        console.warn(`agent runtime provider: dropped malformed SSE frame: ${(err as Error).message}`);
      }
    }
  };

  // Both transport branches below can fail before or during the stream
  // (SigV4 call rejected, HTTP connect refused, non-2xx response, stream
  // reader throwing mid-read). Previously nothing caught that: the promise
  // this function returns would reject, but a caller consuming `onEvent`
  // as an event stream would just see the stream end with no `error`
  // event — indistinguishable from the artifact quietly giving up. Emit a
  // typed error event first, mirroring loop.ts's own catch, then rethrow
  // so the caller's promise still rejects exactly as before.
  try {
    const runtimeArn = process.env.VOCION_AGENT_RUNTIME_ARN;
    if (runtimeArn) {
      // Deployed transport: InvokeAgentRuntime (SigV4) against AgentCore.
      const { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } = await import('@aws-sdk/client-bedrock-agentcore');
      const client = new BedrockAgentCoreClient({ region: process.env.VOCION_AGENTCORE_REGION ?? 'us-west-2' });
      const { randomUUID } = await import('node:crypto');
      const res = await client.send(new InvokeAgentRuntimeCommand({
        agentRuntimeArn: runtimeArn,
        runtimeSessionId: randomUUID(),
        ...(opts.userId ? { runtimeUserId: opts.userId } : {}),
        contentType: 'application/json',
        accept: 'text/event-stream',
        payload: Buffer.from(JSON.stringify(payload), 'utf8'),
      }), { abortSignal: budgetGuard.signal });
      const stream = res.response as unknown as AsyncIterable<Uint8Array> | undefined;
      if (!stream) {
        throw new Error('agent runtime (AgentCore) returned no stream');
      }
      const decoder = new TextDecoder();
      for await (const value of stream) {
        await handleChunk(decoder.decode(value, { stream: true }));
        if (budgetGuard.stoppedBy) {
          break;
        }
      }
    } else {
      // Local transport: plain HTTP to the artifact.
      const res = await fetch(`${RUNTIME_URL()}/invocations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: budgetGuard.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => '');
        throw new Error(`agent runtime returned ${res.status}${body ? `: ${body.slice(0, 300)}` : ''}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        await handleChunk(decoder.decode(value, { stream: true }));
        if (budgetGuard.stoppedBy) {
          await reader.cancel().catch((cancelError: unknown) => console.warn(`agent runtime provider: could not close the stream after a budget stop: ${(cancelError as Error).message}`));
          break;
        }
      }
    }
  } catch (err) {
    // The abort itself surfaces here as the transport failing; it is the
    // budget stop, and ends the turn the same way the break below does.
    const budgetStop = budgetGuard.stopError();
    if (budgetStop) {
      console.warn(`agent runtime provider: stopped at its budget for org ${opts.orgId} agent ${opts.agentSlug}: ${(err as Error).message}`);
      emit({ type: 'error', message: budgetStop.message });
      throw budgetStop;
    }
    const message = (err as Error).message ?? 'agent runtime transport failed';
    console.error(`agent runtime provider: transport failed for org ${opts.orgId} agent ${opts.agentSlug}: ${message}`);
    emit({ type: 'error', message });
    throw err;
  }

  const budgetStop = budgetGuard.stopError();
  if (budgetStop) {
    emit({ type: 'error', message: budgetStop.message });
    throw budgetStop;
  }
  if (errorMessage) {
    throw new Error(errorMessage);
  }
  return { response, traceId, toolCalls };
}
