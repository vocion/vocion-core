/**
 * Wire contract for the Vocion BYOA agent runtime.
 *
 * The runtime is a GENERIC artifact: it holds no agent definitions, no
 * database access, and no tenant state. Everything an invocation needs
 * arrives in the request payload — the agent definition (compiled from
 * workspace YAML by vocion-core), the mounted files, the tool catalog,
 * and an opaque signed tenant claim the runtime forwards on every tool
 * call but never inspects.
 *
 * `AgentEvent` mirrors vocion-core's `services/agents/types.ts` — the
 * SSE contract the chat UI consumes is frozen (the core provider relays
 * these verbatim, minus runtime-internal events like `usage`). Keep the
 * two in sync when either changes.
 */

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

export type SearchDocument = {
  document_id: string;
  semantic_identifier: string;
  link: string;
  source_type: string;
  blurb: string;
  metadata?: Record<string, unknown>;
  updated_at?: string;
};

export type SkillResultEventPayload = {
  skillName: string;
  skillSlug: string;
  runId: number;
  content: string;
  status: 'pending' | 'auto';
  prospectName?: string;
  prospectCompany?: string;
};

export type HitlGatePayload = {
  name: string;
  question: string;
  payload?: Record<string, unknown>;
  resumeUrl?: string;
};

export type AgentEvent
  = | { type: 'thinking' }
    | { type: 'thinking_delta'; delta: string }
    | { type: 'tool_start'; tool: string; input: Record<string, unknown> }
    | { type: 'tool_end'; tool: string; input: Record<string, unknown>; output: string }
    | { type: 'subagent_start'; name: string }
    | { type: 'subagent_end'; name: string }
    | { type: 'answering' }
    | { type: 'response_delta'; delta: string }
    | { type: 'documents'; documents: SearchDocument[] }
    | { type: 'retrieval_progress'; stage: 'started' | 'candidates' | 'fused' | 'reranking' | 'complete'; meta?: Record<string, number | string> }
    | { type: 'skill_result'; skillResult: SkillResultEventPayload }
    | { type: 'hitl_gate'; gate: HitlGatePayload }
    /**
     * One tool call failed — the endpoint refused it, timed out, or could not
     * be reached. Distinct from `error`, which ends the turn: the loop carries
     * on after a failed tool, and the model is handed the failure as that
     * tool's output so it can react to it.
     *
     * It exists because that text was the ONLY signal, and nothing obliges a
     * model to relay it — so an unreachable tool endpoint reads as a
     * confident, ungrounded answer. The usual cause is a
     * `VOCION_TOOL_ENDPOINT_URL` that AWS cannot reach, where every tool fails
     * identically and the agent still answers from the model alone. A typed
     * event gives core something to log and alert on that does not depend on
     * the model's cooperation.
     */
    | { type: 'tool_error'; tool: string; message: string; status?: number }
    /**
     * Approved learnings were mounted for this turn (parity with core's
     * event union). Core emits it when it builds the payload; the artifact
     * never needs to. Silent in chat by design.
     */
    | { type: 'memories_mounted'; paths: string[] }
    | { type: 'done'; response: string; traceId?: string }
    | { type: 'error'; message: string }
    /**
     * Runtime-internal: per-model-turn token usage, emitted so the
     * caller (vocion-core's runtime provider) can charge agent budgets.
     * Never forwarded to the browser.
     */
    | { type: 'usage'; model: string; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; cacheWrite1hTokens?: number };

/* ------------------------------------------------------------------ */
/* Invocation payload                                                  */
/* ------------------------------------------------------------------ */

export type AgentDefinition = {
  slug: string;
  name: string;
  /** The agent's authored system prompt (workspace YAML → agent row). */
  systemPrompt: string;
  /** Model id override (provider-interpreted); runtime default applies when unset. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * Graph steps one turn may take, passed to deepagents as `recursionLimit`.
   *
   * Absent means deepagents' own default (10,000). Core sends it only when the
   * agent's `harness:` block set `maxSteps` — see core's
   * `services/agents/stepLimit.ts` for the unit and why there is no default.
   */
  maxSteps?: number;
  /** `excludeTools`: the teammate's own seat withholds these, consulted too. */
  subagents?: Array<{ name: string; description: string; systemPrompt: string; excludeTools?: string[] }>;
  /** deepagents built-in tool names to withhold from the catalog. */
  excludeTools?: string[];
  /**
   * Whether to ask the vendor to cache this agent's prompt prefix.
   *
   * Absent means the runtime's own default, which is on. Core sends it only
   * when the agent's `harness:` block said something, so an author who wrote
   * `promptCache: false` — an agent whose prompt must not sit in a vendor's
   * cache — is obeyed here as well as on the in-process loop. Without this
   * field the only way to turn caching off for a runtime-hosted agent would be
   * `VOCION_PROMPT_CACHE=0` on the whole runtime host, which is every agent it
   * serves, not one. See `./promptCache.ts`.
   */
  promptCache?: boolean;
};

export type ToolCatalogEntry = {
  name: string;
  description: string;
  /** JSON Schema for the tool's input (z.toJSONSchema output on the core side). */
  inputSchema: Record<string, unknown>;
};

export type MountedFile = {
  content: string;
  mimeType: string;
  created_at: string;
  modified_at: string;
};

export type InvocationRequest = {
  version: 1;
  agent: AgentDefinition;
  message: string;
  /**
   * What this turn owes the person, decided by core BEFORE the turn runs and
   * carried here as a typed field rather than as prompt wording:
   *
   *   `artifact`  the turn must end with an artifact beside the conversation —
   *               call a `render_*` tool. Core guarantees one either way (it
   *               wraps or stubs the answer when the loop produced none), so a
   *               loop that renders its own is strictly better than one that
   *               gets wrapped.
   *   `answer`    the reply is the whole deliverable.
   *
   * Absent means `answer`. See vocion-core `libs/chat/deliverable.ts`.
   */
  deliverable?: 'artifact' | 'answer';
  /**
   * Files the person attached to this turn. Core has already read them: a
   * document arrives as its extracted `text`, an image as a `dataUrl`. The
   * loop puts the text under the message and the images beside it as image
   * blocks — the same composition core's in-process loop makes
   * (`services/chat/attachments.ts`).
   */
  attachments?: Array<{ title: string; contentType: string; text?: string; dataUrl?: string }>;
  conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** Playbooks + learnings, pre-rendered by core (deepagents FileData shape). */
  files?: Record<string, MountedFile>;
  tools: {
    /** Where the runtime executes domain tools (core's claim-verified tool API, or a Gateway). */
    endpoint: string;
    catalog: ToolCatalogEntry[];
    /** Signed tenant claim — opaque here; verified by the tool endpoint. */
    claim: string;
  };
  /** Non-authoritative tags for tracing (authority lives in the claim). */
  trace?: { orgId: string; userId: string; sessionId?: string };
  sessionId?: string;
  /**
   * AgentCore Memory session (Phase 5, opt-in). When present AND the
   * artifact has VOCION_AGENTCORE_MEMORY_ID, the loop loads its history
   * from Memory (the caller may then omit conversationHistory) and
   * appends the completed turn. Absent → payload history, exactly as
   * before.
   */
  memory?: { sessionId: string; actorId: string };
  /**
   * Temporary AWS credentials for the Bedrock model path, minted by core
   * from the org's own stored access key.
   *
   * Present only when that org has stored one. Absent means "do not
   * override" — the model client then resolves credentials from this
   * process's own chain (execution role, or a Bedrock API key in
   * `AWS_BEARER_TOKEN_BEDROCK`), which is the platform's account rather
   * than the customer's.
   *
   * All three fields are required together: a temporary access key is
   * rejected by AWS unless the session token proving STS issued it comes
   * with it. Ignored entirely on the Anthropic model path.
   */
  aws?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    /** ISO-8601 instant the session expires. Informational. */
    expiresAt?: string;
  };
};

/** Tool endpoint response: the tool's output plus any side-channel events it emitted. */
export type ToolCallResult = {
  output: string;
  events?: AgentEvent[];
  /**
   * The cards this call put in front of someone reading the turn as it
   * happens, by label: the turn ends before its next model call
   * (`./handOff.ts`). Core decides which cards these are, from the signed
   * claim (vocion-core `services/agents/handOff.ts`). Absent when the call put
   * up none or nobody is waiting, such as a mission run; an older core never
   * sends it, and the turn then runs on as it always did.
   */
  handedOff?: string[];
};
