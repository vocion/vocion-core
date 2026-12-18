/**
 * The agent HARNESS — the reusable execution layer every Vocion agent
 * runs on. An agent is pure declarative config (workspace YAML → the
 * `agent` table); the harness is everything that turns that definition
 * into a running agent:
 *
 *   definition (agent row)  ──►  compiled graph  ──►  event stream
 *
 * Per `(orgId, agentSlug)` it loads (and LRU-caches) a BLUEPRINT — the
 * parts of an agent that are identical on every request — and compiles a
 * FRESH graph for each request from it, so nothing a single turn owns is
 * ever shared (see `compileAgentForRequest`). A compiled graph wires:
 *   - LangChain `BaseChatModel` from the role registry, honoring the
 *     agent's `harness_config` knobs (e.g. `maxTokens`).
 *   - Tool factories from `./tools/*` (the single registry).
 *   - Subagents from registered child agents + the `agent.subagents`
 *     JSONB column.
 *   - Skill + playbook mount via deepagents `createSkillsMiddleware`.
 *
 * The harness DEPLOYS AS PART OF CORE — in-process with the Next.js
 * app, same compose/EC2 topology; there is no separate runtime service
 * to host per agent. Entry points: chat SSE (`/rpc/agent/stream` →
 * AgentService.runAgentDeep), missions, workflows.
 *
 * The harness is OPT-IN behind `VOCION_AGENT_RUNTIME=deepagents`. The
 * legacy hand-rolled loop in services/AgentService.ts stays the default
 * until the new path is verified end-to-end against existing flows.
 */

import type { StructuredToolInterface } from '@langchain/core/tools';
import type { SubAgent } from 'deepagents';
import type { AgentMiddleware } from 'langchain';
import type { HandOffGuard } from './handOff';
import type { ToolLoadingSummary } from './toolLoading';
import type { FilingType } from './tools/fileRecord';
import type { RuntimeContext } from './types';
import type { DenyLists } from '@/libs/actions/denyMatch';
import type { LangChainProvider } from '@/libs/llm';
import type { RestSourceSpec } from '@/libs/rest/spec';
import type { OperatingIntentManifest } from '@/libs/workspace/schemas';
import type { Initiative } from '@/services/agents/initiative';
import { tool as makeTool } from '@langchain/core/tools';
import { CompositeBackend, createDeepAgent, StateBackend, StoreBackend } from 'deepagents';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { SUGGEST_INSTRUCTION } from '@/libs/chat/suggestions';
import { db } from '@/libs/DB';
import { buildChatModelForOrg, inferProviderForModel } from '@/libs/llm';
import { logger } from '@/libs/Logger';
import { readOnlyBackend } from '@/libs/memory/readOnlyBackend';
import { DrizzleMemoryStore, MEMORY_STORE_NAMESPACE } from '@/libs/memory/store';
import { isSeededLead, leadName } from '@/libs/workspace/leadName';
import { listPlugins } from '@/libs/workspace/plugins';
import { agentSchema, playbookSchema } from '@/models/Schema';
import { readInitiative } from '@/services/agents/initiative';
import { SHOW_THE_CONNECT_CARD } from '@/services/connect/connectCardOnGap';
import { assembleAgentMemory } from '@/services/MemoryService';
import { mountSkills } from '@/services/playbooks/mount';
import { enabledPluginsForOrg } from '@/services/PluginService';
import { mountWiki } from '@/services/wiki/WikiService';
import { leadWorkspaceLabelFor } from '@/services/workspace/leadNaming';
import { operatingIntentForOrg } from '@/services/workspace/OperatingIntentService';
import { CLOCK_RULES } from './clockRules';
import { deriveDelegationRoster } from './delegationRoster';
import { createLegworkThinkingMiddleware, legworkConfig, stepThinkingDiffers } from './effort';
import { FINISH_THE_READ } from './finishTheRead';
import { createHandOffMiddleware } from './handOff';
import { createMemoryDigestMiddleware } from './memoryDigest';
import { PROGRESS_WORDS } from './progressWords';
import { agentScope, createEvidenceHandoffMiddleware, createLookupMemoMiddleware, runtimeContextFromScope, turnDenyLists, workScopeFor } from './runtimeContext';
import { NO_SCREEN_CLAIMS } from './screenClaims';
import { createSeenImagesMiddleware, takesToolResultImages } from './toolResultImages';
import { buildDomainTools } from './tools/registry';
import { canonicalToolNames, createToolAliasMiddleware, TOOL_ALIASES } from './tools/toolAliases';

/* ------------------------------------------------------------------ */
/* LRU cache of agent blueprints — never of per-request state          */
/* ------------------------------------------------------------------ */

// Only what every request on an agent shares is cached: the agent's DB
// row, its compiled system prompt, its delegable subagent descriptions,
// and its chat model. Everything one turn owns — who asked, which
// sources that person may read, where their events go, this turn's
// citation numbers — is built fresh per request.
//
// This used to cache the compiled graph itself, whose tools had closed
// over a single shared RuntimeContext that each request then overwrote
// in place. Two overlapping turns on the same agent therefore traded
// identities: one person's tokens arrived on the other's stream, and one
// person's retrieval ran under the other's source permissions. A
// background `refresh_briefing` run overlapping the turn that started it
// was enough to trigger it (issue #109), so this is not a rare race.
//
// Keep the cache small: each blueprint holds a model plus N subagent
// descriptions, so the working set per org should stay tight.

const BLUEPRINT_CACHE_LIMIT = 16;
const blueprintCache = new Map<string, AgentBlueprint>();

function cacheKey(orgId: string, agentSlug: string): string {
  return `${orgId}::${agentSlug}`;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > limit) {
    const first = cache.keys().next().value;
    if (first === undefined) {
      break;
    }
    cache.delete(first);
  }
}

/* ------------------------------------------------------------------ */
/* Model selection                                                     */
/* ------------------------------------------------------------------ */

/** The subset of `agent.harnessConfig` that decides which chat model is built. */
export type HarnessModelConfig = {
  model?: string;
  modelProvider?: 'anthropic' | 'openai' | 'bedrock';
  maxTokens?: number;
  promptCache?: boolean;
};

/**
 * Turn an agent's harness block into `buildChatModelForOrg` options.
 *
 * Each key is omitted when unset, so an agent that names none falls all the way
 * through to the per-role env defaults and behaves exactly as it did before
 * this function existed.
 *
 * `modelProvider` is the axis that lets one agent answer on a different vendor
 * from the rest of the deployment: `modelProvider: bedrock` on a
 * `provider: local` agent runs the in-process loop against Amazon Bedrock, on
 * the org's own stored AWS key. Passing it explicitly is what makes
 * `buildChatModelForOrg` resolve that org's credential for the right vendor
 * rather than for the env-configured one.
 *
 * `model` is honoured ONLY alongside `modelProvider`, and that condition is
 * load-bearing rather than tidiness. The local loop used to ignore `model`
 * entirely, so every `model:` already written in workspace YAML was authored
 * for the agentcore or runtime harness and holds a Bedrock id
 * (`global.anthropic.claude-sonnet-4-6` in Larkfield's own agent). Reading it
 * unconditionally would hand that id to ChatAnthropic the moment an agentcore
 * agent fell back to the local loop — which `VOCION_DISABLE_AGENTCORE=1` does
 * routinely in dev — and every turn would fail on an unknown model. Naming the
 * provider is how an author says which vendor's id this is.
 *
 * `promptCache` is forwarded only when the author actually wrote it, and the
 * test is `!== undefined` rather than truthiness, because the whole point of
 * the field is to carry `false`. Leaving it out when the author said nothing
 * is what keeps `VOCION_PROMPT_CACHE=0` and the on-by-default behaviour in
 * `buildChatModel` reachable.
 * @param harnessConfig - The agent's harness block, or an empty object.
 */
export function chatModelOptionsFor(harnessConfig: HarnessModelConfig): {
  provider?: LangChainProvider;
  model?: string;
  maxTokens?: number;
  promptCache?: boolean;
} {
  const provider = harnessConfig.modelProvider;
  return {
    ...(provider ? { provider } : {}),
    ...(provider && harnessConfig.model ? { model: harnessConfig.model } : {}),
    ...(harnessConfig.maxTokens ? { maxTokens: harnessConfig.maxTokens } : {}),
    ...(harnessConfig.promptCache !== undefined ? { promptCache: harnessConfig.promptCache } : {}),
  };
}

/**
 * A model named by the caller for ONE compiled graph, over whatever the agent's
 * harness block says. The model-upgrade test is the caller: it runs the same
 * agent on a baseline and a candidate model and compares the two.
 *
 * `provider` is optional; when absent it is read off the id's shape by
 * `inferProviderForModel`, and an id whose shape says nothing is refused —
 * handing an unknown id to the env-default vendor would fail on the first
 * turn with a less useful error than this one.
 */
export type ModelOverride = {
  model: string;
  provider?: LangChainProvider;
  /** Per-conversation thinking effort (`libs/llm/modelPrefs.ts`), when the person chose one. */
  thinking?: 'off' | 'low' | 'medium' | 'high';
};

/**
 * The `buildChatModelForOrg` options for an agent, with an override applied.
 *
 * The override's `model` and `provider` win over the harness block; the
 * harness block's `maxTokens` still applies, because a cap is about the
 * agent's job, not about which model does it.
 * @param harnessConfig - The agent's harness block, or an empty object.
 * @param override - The caller's model, or undefined for the agent's own.
 */
export function chatModelOptionsWithOverride(
  harnessConfig: HarnessModelConfig,
  override: ModelOverride | undefined,
): ReturnType<typeof chatModelOptionsFor> & { thinking?: ModelOverride['thinking'] } {
  const base = chatModelOptionsFor(harnessConfig);
  if (!override) {
    return base;
  }
  const provider = override.provider ?? inferProviderForModel(override.model);
  if (!provider) {
    throw new Error(
      `cannot tell which provider serves model "${override.model}"; pass provider explicitly (anthropic | openai | bedrock)`,
    );
  }
  return { ...base, provider, model: override.model, ...(override.thinking ? { thinking: override.thinking } : {}) };
}

/* ------------------------------------------------------------------ */
/* Blueprint — what every request on one agent shares                  */
/* ------------------------------------------------------------------ */

export type CompiledAgentGraph = {
  /** The compiled deepagents instance, built for ONE request. */
  graph: ReturnType<typeof createDeepAgent>;
  /** The agent's row from `agent` (for prompt + few-shot). */
  agentRow: typeof agentSchema.$inferSelect;
  /**
   * The runtime context this request's tools closed over. It belongs to this
   * request alone — no other turn reads it and no other turn writes it — so
   * the caller may safely stamp this turn's own details on it (the Langfuse
   * `traceId`, for one) after the graph is compiled.
   */
  ctx: RuntimeContext;
  /** The teammates it may consult, slug to name, for the steps that name them. */
  teammateNames?: Record<string, string>;
  /** How this turn's tools were loaded (`toolLoading.ts`), for `run_meta` and the trace. */
  toolLoading?: ToolLoadingSummary;
  /** Every domain tool name the turn has, loaded or deferred: a call to any other is to an unknown tool. */
  toolNames?: string[];
};

/**
 * Everything about an agent that does not change from one request to the
 * next, so it can be built once and reused. Per-request state — the
 * person, their source permissions, their event stream — is deliberately
 * absent: it lives in the `RuntimeContext` that `compileAgentForRequest`
 * builds fresh each time.
 */
type AgentBlueprint = {
  /** The agent's row from `agent`. */
  agentRow: typeof agentSchema.$inferSelect;
  /** The fully compiled system prompt: authored text + the shared rules appended to it. */
  systemPrompt?: string;
  /**
   * The agents this one may delegate to, WITHOUT their tools. Tools carry
   * the requesting person's context, so they are attached per request.
   */
  subagentSpecs: Array<Omit<SubAgent, 'tools'>>;
  /**
   * The registered teammates it may consult, slug to name, so a step reads
   * "Founder GTM Lead finished" rather than a slug turned into words, and
   * Auto knows this agent is a lead (`effort.ts` `synthesisLevel`).
   */
  teammateNames?: Record<string, string>;
  /**
   * The teammates whose own seat pins a model (`harness.modelProvider` + `harness.model`),
   * slug to that pin. Consulted through `task`, they run on it rather than on the lead's
   * legwork model, so a writer pinned to Opus 5.5 writes on Opus 5.5 whoever asks.
   */
  teammateModels?: Record<string, { modelProvider: 'anthropic' | 'openai' | 'bedrock'; model: string }>;
  /**
   * The registered teammates' own skills, slug to skill slugs: consulted, each
   * reads its skills from `/teammates/<slug>/skills/` (`buildInitialFiles`
   * mounts them), not the lead's.
   */
  teammateSkills?: Record<string, string[]>;
  /**
   * The registered teammates' own playbooks, slug to playbook slugs: consulted,
   * each reads them at `/playbooks/<slug>/` (`buildInitialFiles` mounts them),
   * the same path it reads them at when it runs itself.
   */
  teammatePlaybooks?: Record<string, string[]>;
  /** The registered teammates' own granted tools (`harness.grantTools`), slug to grants. */
  teammateGrants?: Record<string, string[]>;
  /**
   * The teammates whose own seat withholds tools (`harness.excludeTools`),
   * slug to those tools. Consulted through `task`, a teammate gets the lead's
   * tools less its own exclusions: the SEO writer never reads the agency's
   * brand, whoever asks it to write.
   */
  teammateExcludes?: Record<string, string[]>;
  /** This agent's chat model. Stateless per call, so one instance serves every request. */
  model: Awaited<ReturnType<typeof buildChatModelForOrg>>;
  /** The workspace's own zone (`project.time_zone`), the fallback when a turn names none. */
  defaultTimeZone: string;
  /** Whether this agent mounts any skill or playbook folders (decides the skills middleware). */
  hasMounts: boolean;
  /** The workspace's enabled plugin slugs; plugin-owned tools are built only with their plugin. */
  enabledPlugins: string[];
  /** `project.kind`; a personal workspace's agent reaches the person's other workspaces (`tools/assistant.ts`). */
  workspaceKind?: 'shared' | 'personal';
  /** The agent's types filed through their own typed tool (`tools/fileRecord.ts`). */
  filingTypes?: FilingType[];
  /** The agent's `rest` sources with their declared endpoints (`tools/restDirect.ts`). */
  restSources?: RestSourceSpec[];
  /** Connector kinds retained for source-gated tools in every chat runtime. */
  sourceKinds?: Record<string, string>;
  /** The workspace's grants deny list as read with the scope; a turn reads it again per request (`turnDenyLists`). */
  grantsDeny?: string[];
  /** The tools this agent keeps loaded; the rest are found by tool search (`toolTiers.ts`). Null defers nothing. */
  hotTools?: string[] | null;
  /** In `core` tool loading, the text of the agent's skills and playbooks: a tool they name stays loaded (`toolLoading.ts`). */
  skillText?: string;
  /** This agent's model with thinking off, for calls that read tool results (`effort.ts`). Absent when it would be the same model. */
  stepModel?: Awaited<ReturnType<typeof buildChatModelForOrg>>;
  /** The model teammates do legwork on (`effort.ts`). Absent keeps them on this agent's model. */
  legworkModel?: Awaited<ReturnType<typeof buildChatModelForOrg>>;
};

/**
 * What ONE request brings to an agent: who is asking, what they may read,
 * and where their events go. Every field here is per-turn, which is why
 * none of it may be cached alongside the agent.
 */
export type AgentRequest = {
  /** Where this turn's structured events go — this person's SSE stream. */
  emit: RuntimeContext['emit'];
  /** Who triggered the run; omitted for schedules, MCP and API callers. */
  userId?: string;
  /** This person's source ACL (`SourceAccessService`); omitted means no narrowing. */
  allowedSourceSlugs?: string[];
  /** The mission this run belongs to, for mission-scoped tools. */
  missionSlug?: string;
  /** The `mission_run` driving this turn, for the audit trail. */
  missionRunId?: number;
  /** The persisted conversation this turn belongs to, stamped on `tool_call` rows. */
  conversationId?: number;
  /** Where the person is in the app right now, read by the `page_context` tool. */
  pageContext?: RuntimeContext['pageContext'];
  /** The person's message this turn, for gates on the turn's own ask. */
  turnMessage?: string;
  /** The person's own time zone for this turn; falls back to the workspace's. */
  timeZone?: string;
  /** A turn a person started in chat: their own MCP servers join it (`followingSources.ts`). */
  personTurn?: boolean;
  /**
   * The turn hands its caller cards to tap (`ask_workspace` with `end_user_cards`,
   * `services/chat/workspaceTurn.ts`). Only such a turn offers or accepts a card for
   * an action only an end user's tap can run (`cardRunnable.tapOnly`).
   */
  endUserCards?: boolean;
  /**
   * The end user's own tokens for this turn, keyed by source slug
   * (`ask_workspace` with `end_user_tokens`). A REST or MCP source that
   * declares an `endUserHeader` sends only the token under its own slug
   * (`tools/restDirect.ts`, `tools/mcpDirect.ts`). Secrets: never logged,
   * never persisted, never shown to the model.
   */
  endUserTokens?: Record<string, string>;
  /** Only these domain tools, by name, this turn (a workflow's `agent` step). Absent: the agent's own. */
  toolAllowlist?: string[];
  /** The Project this work is for, or null for none; the call context's when omitted (`connectionScope.ts`). */
  workProjectId?: number | null;
};

/**
 * The part of a blueprint that is the agent's DEFINITION rather than its
 * machinery: the row, the compiled system prompt, the delegation roster, the
 * workspace's zone and plugins. No model is built here.
 *
 * Split out of `buildBlueprint` so that the out-of-process loop sends the SAME
 * definition the in-process loop runs. The container used to receive the
 * authored `system_prompt` column and the deprecated inline `subagents` JSONB
 * — no clock rules, no output discipline, no capabilities or operating-intent
 * notes, and no registered specialists to delegate to — so moving an agent to
 * `agentcore-container` quietly made it a different agent.
 */
export type AgentDefinition = Omit<AgentBlueprint, 'model' | 'hasMounts'>;

/**
 * The definition an agent runs with, wherever its loop runs. See
 * {@link AgentDefinition}.
 * @param orgId - Tenant scope.
 * @param agentSlug - The agent to load.
 */
export async function buildAgentDefinition(orgId: string, agentSlug: string): Promise<AgentDefinition> {
  // Org-scoped, not slug-only: slugs repeat across projects (two workspaces on
  // one box, plus orphaned rows from older deploys), and an unscoped pick is
  // arbitrary — one org's chat silently compiling ANOTHER org's prompt/config.
  // Bit us in prod: the revenue-lead graph compiled a stale duplicate row, so
  // freshly granted tools never reached the model.
  const [row] = await db
    .select()
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.slug, agentSlug)));
  if (!row) {
    throw new Error(`agent ${agentSlug} not found in org ${orgId}`);
  }

  // The agent's scope, once per blueprint, from the one builder every loop
  // uses (`runtimeContext.ts`): the workspace's zone; the plugins it has on
  // (plugin-owned tool sets are present only with their plugin, and the
  // prompt names what is off); the agent's types filed through their own
  // tool (`file_<slug>`), references resolved to this workspace's record
  // slugs; and the REST sources it holds with the endpoints each declares.
  // An apply resets the blueprint cache, so a toggle reaches the next turn.
  const { enabledPlugins, defaultTimeZone, filingTypes, restSources, sourceKinds, workspaceKind, grantsDeny } = await agentScope(orgId, row);
  // The workspace's stated operating intent, once per blueprint, from the
  // column the applier writes. `null` is "nobody has told this factory
  // anything", which the note says out loud rather than treating as permission.
  const operatingIntent = await operatingIntentForOrg(orgId).catch(() => null);

  // ONE mechanism: agents are agents. A lead's delegable roster DERIVES from
  // the registry (agent-chat-surface.md §9 — routing is delegation): agents
  // that name this agent as their parent, plus — for the workspace lead —
  // every team's lead AND members, and — for a team lead — its own team's
  // members. Same rows the Agents page/org chart shows, so delegation and the
  // registry can't drift, and a workspace author never enumerates
  // `subagents` by hand. The inline `subagents` JSONB is DEPRECATED: kept
  // only as a fallback for names not registered (legacy brief-runner etc.).
  // See services/agents/delegationRoster.ts for the ordering rules.
  const roster = await deriveDelegationRoster(orgId, row);
  // Authored config first, and it WINS a name collision with the derived
  // roster: an author who wrote a `subagents` entry for a slug tuned its
  // description/prompt on purpose; the registry row is the fallback, not the
  // override. The team-table entry for that slug is skipped.
  //
  // Tools are absent here on purpose. Specialists get the SAME domain tool
  // surface as the lead (deepagents defaults a custom subagent's tools to
  // [], which silently left every registered specialist with filesystem
  // tools only), but those tools carry the requesting person's context, so
  // `compileAgentForRequest` attaches this request's own set.
  const authored = row.subagents ?? [];
  const authoredNames = new Set(authored.map(s => s.name));
  const subagentSpecs: Array<Omit<SubAgent, 'tools'>> = authored.map(s => ({
    name: s.name,
    description: s.description,
    systemPrompt: s.systemPrompt,
  }));
  for (const d of roster.delegates) {
    if (!authoredNames.has(d.slug)) {
      subagentSpecs.push({ name: d.slug, description: d.description, systemPrompt: d.systemPrompt });
    }
  }

  // Lead-less teams are named in the workspace lead's system prompt so the
  // answer degrades per team ("no lead yet") rather than silently omitting
  // one (F1 acceptance #5).
  let systemPrompt = row.systemPrompt ?? undefined;
  if (roster.leadlessTeams.length > 0) {
    const leadless = roster.leadlessTeams;
    const note = `Teams with no lead yet — you cannot consult them; say so plainly per team (e.g. "${leadless[0]} has no lead yet"), never silently omit them: ${leadless.join(', ')}.`;
    systemPrompt = [systemPrompt, note].filter(Boolean).join('\n\n');
  }

  // WHO THE SEEDED LEAD IS: its role named for the workspace ("Revenue lead"),
  // and its given name when an Org set one, computed from the workspace's
  // current name so a rename reaches the next turn. Never "workspace lead"
  // (founder, 2026-10-09; `libs/workspace/leadName.ts`).
  const leadLabel = isSeededLead(row.slug) ? await leadWorkspaceLabelFor(orgId).catch(() => null) : null;
  if (leadLabel) {
    const n = leadName({ agentName: row.name, workspaceLabel: leadLabel });
    const who = n.given
      ? `Who you are: your name is ${n.given}, and you are the ${n.role}. Introduce yourself as "${n.given}, the ${n.role}" — never as a "workspace lead".`
      : `Who you are: you are the ${n.role}. Introduce yourself as "the ${n.role}" — never as a "workspace lead".`;
    systemPrompt = [systemPrompt, who].filter(Boolean).join('\n\n');
    // It hands domain work to the team that owns it, never does it (2026-10-29:
    // it planned an SEO team's pages itself). Routing hands the thread over
    // too (`routeFollowUp`); this is the turn's own half.
    const owners = roster.delegates.filter(d => d.source === 'team-lead').map(d => d.slug);
    if (owners.length > 0) {
      systemPrompt = `${systemPrompt}\n\nWork a team here owns is that team's, not yours (team leads: ${owners.join(', ')}). Asked for it, consult its lead or say in one line that you are handing it to them; never plan, research or write that work yourself.`;
    }
  }

  // THE CLOCK (CORE, all agents).
  //
  // The agent did not know what day it was. Nowhere in the prompt, for any
  // agent, was there a date — and it shows: `crm.ts` works around it per tool
  // ("so you never have to know today's date"), briefing titles are authored
  // by the model and one of them copied the example date out of its own schema
  // description, and on 2026-09-17 the lead read a stale briefing's critical
  // path and served it as "right now", naming a call that was not on the
  // calendar. Chris: *"WTF. do you know what day it is?"* It did not.
  //
  // A model with no clock cannot tell a stale document from a current one, and
  // will always resolve that ambiguity in favour of answering. So: state the
  // time, and say plainly that a dated document older than today is history.
  // The time itself is NOT written here: this prompt is compiled once and the
  // graph is cached across requests for hours, so a NOW baked into it was the
  // time of whichever request built the graph (found 2026-09-18). Each turn
  // states NOW at the top of the person's message instead (`clockLine`, in
  // `runAgentDeep`), in the person's own zone.
  const CLOCK = CLOCK_RULES;
  systemPrompt = [systemPrompt, CLOCK].filter(Boolean).join('\n\n');
  // An answer that offers to read what the agent could read is an unfinished
  // turn (2026-10-23: "do you want me to dig into the notes?"). `finishTheRead.ts`.
  systemPrompt = `${systemPrompt}\n\n${FINISH_THE_READ}`;
  // It cannot see the screen (2026-10-23: "already rendered and open as
  // artifact #5261" to a person who had closed it). `screenClaims.ts`.
  systemPrompt = `${systemPrompt}\n\n${NO_SCREEN_CLAIMS}`;
  // A place in Vocion is a link, not a description (2026-09-18: eight paragraphs of Zoom scope steps, no link). The tool holds the table; this line makes the call.
  systemPrompt = `${systemPrompt}\n\nWhen a person has to do something in Vocion themselves (fix a credential, approve a proposal, adopt a learning), call where_to first and put the link it returns inline in your reply — never describe where to click without the link.`;
  // A system that is not connected is answered with its connect card, never
  // an offer to walk them through it (2026-10-29). `connectCardOnGap.ts`
  // shows the card on its own when a tool finds the gap; this is the rule.
  systemPrompt = `${systemPrompt}\n\n${SHOW_THE_CONNECT_CARD}`;
  // Words between steps never read as the end, and no "Perfect." openers
  // (2026-10-29). `progressWords.ts`.
  systemPrompt = `${systemPrompt}\n\n${PROGRESS_WORDS}`;

  // CAPABILITIES (CORE, all agents). What the workspace could turn on and has
  // not: the chat recommends a plugin when the conversation calls for it
  // (Chris, 2026-09-18) instead of working around the gap. Data, not prose:
  // the same catalogue the Plugins page lists. The graph cache resets on
  // apply, so this line is as current as the toggle.
  const capabilitiesNote = capabilitiesPromptNote(enabledPlugins);
  if (capabilitiesNote) {
    systemPrompt = `${systemPrompt}\n\n${capabilitiesNote}`;
  }

  // INITIATIVE (CORE, all agents). Whether a turn ends with an offer to carry
  // the work forward is the agent's authored `initiative`, not a habit each
  // prompt reinvents — one line here, the same words for every agent, so a
  // workspace turns it up or down in YAML and the graph rebuilds on apply.
  const initiativeNote = initiativePromptNote(readInitiative(row.initiative));
  if (initiativeNote) {
    systemPrompt = `${systemPrompt}\n\n${initiativeNote}`;
  }

  // OPERATING INTENT (CORE, all agents). What a person wants the factory
  // doing, from `operating-intent.yaml` by way of `project.operating_intent`.
  // An agent that chooses or ranks work reads this before it chooses; every
  // other agent reads it as the standing context it is. Silent when the
  // workspace has stated nothing, because an empty section would read as
  // "there are no constraints", which is a different claim.
  const intentNote = operatingIntentPromptNote(operatingIntent);
  if (intentNote) {
    systemPrompt = `${systemPrompt}\n\n${intentNote}`;
  }

  // Output discipline (CORE, all agents). The answer is synthesis, never raw
  // tool output. A sanctioned <scratch> block for laying data out used to sit
  // here; by 2026-10-04 no scratch block in three days of production turns
  // held raw data — they were planning essays (2.3k chars on average, 5.3k at
  // p90) the person waited through before the first word (conversation 470:
  // over a minute). Removed rather than rationed. `answerStream.ts` still
  // keeps a stray block out of the answer.
  const { resolveVoice, voicePrompt } = await import('@/libs/agents/voice');
  const voice = resolveVoice(row.voice, row.voiceOverride);
  const stylePage = voice.style
    ? await import('@/services/wiki/WikiService').then(w => w.getWikiPage(orgId, voice.style!)).catch(() => null)
    : null;
  const voiceSection = voicePrompt(voice, stylePage ? { slug: stylePage.slug, content: stylePage.md } : null);
  const OUTPUT_DISCIPLINE = [
    'OUTPUT FORMAT (strict):',
    'The answer is clean synthesis in plain language: NO raw records, JSON, field:value lists, search hits, email headers/bodies, ids, or /dashboard links. When asked to "find an email" or "go get" something, the answer is the EXTRACTED fact in words (e.g. "Eric — erinb@northwind.example"), never the search results you read to find it.',
    // Codes (`libs/codes.ts`): every tool names records and runs by one, so the answer can too.
    'RECORD REFERENCES: name a record, run, ask or conversation by its code exactly as tool output gives it — FE-294, PL-295, RUN-439, ACT-5590, ASK-267, CHAT-405 — the one reference a person may read in your answer. Never a bare number or "#294"; a pull request stays repo#number (squatch-core#147). Tools take the code as input too (read_object FE-294).',
    // How this agent talks: its `voice:` (YAML, then a person's override), composed once here (`libs/agents/voice.ts`).
    voiceSection,
    'CITATIONS: tool output that carries a bracketed number — search_knowledge hits rendered as "[3] **title** [source]", and a briefing returned as "[4] Latest … briefing" — is a citable source. When a sentence states a fact you took from one, cite it inline with that number immediately after the claim, e.g. "He owns healthcare-IT at Kestrel [3]." Use the exact numbers you were given (they are globally unique for this turn); cite more than one where relevant ("[2][5]"); never invent a number or cite a source you did not use. Not every sentence needs a marker — your own synthesis, judgement and sequencing do not. But ANY concrete claim about the reader\'s world does: a meeting and its time, a dollar amount, a deal stage, a date, a person\'s name, how long something has been waiting. Those are the claims a reader needs to check, and an uncited one is indistinguishable from an invented one. A specific you cannot cite, leave out or say plainly that it is unverified — the answer is checked against its sources after you write it.',
    // Up to three follow-ups as pills under the answer, written in the same
    // reply — no second call (`libs/chat/suggestions.ts`). Not for an agent
    // a person turned down to keep quiet.
    readInitiative(row.initiative) === 'low' ? '' : SUGGEST_INSTRUCTION,
  ].filter(Boolean).join(' ');
  // THE ACTIONS, ONCE (2026-10-04): recommend_action and propose_action each
  // carried the whole registry — every id, description and input field,
  // ~13k characters — in their own descriptions, so every model call paid
  // for it twice. It is stated here once, cached with the prompt, and both
  // tools point at it. An agent that holds neither tool carries none of it.
  const heldTools = new Set(canonicalToolNames(row.harnessConfig?.excludeTools));
  const { actionCatalog } = await import('@/libs/actions/registry');
  // Actions a grants deny list names outright are left out. This list is
  // cached with the blueprint, which a turn rebuilds when the lists it reads
  // differ (`denyListsChanged`); the cards and every run read them fresh.
  const ACTIONS = heldTools.has('recommend_action') && heldTools.has('propose_action') ? '' : actionCatalog({ connectorSources: row.connectorSources ?? [], sourceKinds, denyLists: { workspace: grantsDeny ?? [], agent: row.harnessConfig?.grants?.deny ?? [], agentSlug: row.slug } });
  const { CAN_DO_RULE } = await import('./canDo');
  systemPrompt = [systemPrompt, OUTPUT_DISCIPLINE, CAN_DO_RULE, ACTIONS].filter(Boolean).join('\n\n');

  // deepagents auto-injects a built-in `general-purpose` subagent whose prompt
  // is generic (DEFAULT_SUBAGENT_PROMPT — no answer-style rules). So when the
  // lead delegates "what should I do" to it, that subagent calls lookup_objects
  // and, told nothing otherwise, pastes the raw record back — the lead's
  // "synthesize, never dump" rule never reaches the actor that composes the
  // reply. Pre-define our own `general-purpose` carrying the discipline; the
  // injector skips its default when one already exists by that name.
  if (!subagentSpecs.some(s => s.name === 'general-purpose')) {
    subagentSpecs.push({
      name: 'general-purpose',
      description: 'General-purpose worker for research and multi-step tasks the lead delegates.',
      systemPrompt: 'You do delegated research and multi-step work, then return a concise, SYNTHESIZED result to the lead. NEVER paste raw tool output, record field-dumps (key: value lists), internal ids, /dashboard/... deep-links, or profile URLs — name people and the human reason in plain language. Return only what the lead needs to answer, tightly.',
    });
  }

  const teammateNames = Object.fromEntries(roster.delegates.map(d => [d.slug, d.name]));
  const registered = roster.delegates.filter(d => !authoredNames.has(d.slug));
  const pinned = registered.filter(d => d.pinnedModel);
  const teammateModels = pinned.length > 0 ? Object.fromEntries(pinned.map(d => [d.slug, d.pinnedModel!])) : undefined;
  const skilled = registered.filter(d => d.skillSlugs?.length);
  const teammateSkills = skilled.length > 0 ? Object.fromEntries(skilled.map(d => [d.slug, d.skillSlugs!])) : undefined;
  const readers = registered.filter(d => d.playbookSlugs?.length);
  const teammatePlaybooks = readers.length > 0 ? Object.fromEntries(readers.map(d => [d.slug, d.playbookSlugs!])) : undefined;
  const granted = registered.filter(d => d.grantTools?.length);
  const teammateGrants = granted.length > 0 ? Object.fromEntries(granted.map(d => [d.slug, d.grantTools!])) : undefined;
  const withholding = registered.filter(d => d.excludeTools?.length);
  const teammateExcludes = withholding.length > 0 ? Object.fromEntries(withholding.map(d => [d.slug, canonicalToolNames(d.excludeTools)])) : undefined;
  return { agentRow: row, systemPrompt, subagentSpecs, teammateNames, ...(teammateModels ? { teammateModels } : {}), ...(teammateSkills ? { teammateSkills } : {}), ...(teammatePlaybooks ? { teammatePlaybooks } : {}), ...(teammateGrants ? { teammateGrants } : {}), ...(teammateExcludes ? { teammateExcludes } : {}), defaultTimeZone, enabledPlugins, filingTypes, restSources, sourceKinds, workspaceKind, grantsDeny };
}

async function buildBlueprint(orgId: string, agentSlug: string, modelOverride?: ModelOverride): Promise<AgentBlueprint> {
  const definition = await buildAgentDefinition(orgId, agentSlug);
  const row = definition.agentRow;
  // A teammate that pins its own model is consulted on it (`teammateModels`),
  // built once per blueprint. One that cannot be built is NOT quietly run on
  // the fast model: it is logged as an error, left out of the roster, and the
  // lead is told, so the person hears that the writer could not be consulted
  // rather than reading a page "written by" a model that never wrote it.
  if (definition.teammateModels) {
    const pins = definition.teammateModels;
    const unbuilt: string[] = [];
    const specs = await Promise.all(definition.subagentSpecs.map(async (spec) => {
      const pin = pins[spec.name];
      if (!pin) {
        return spec;
      }
      try {
        return { ...spec, model: await buildChatModelForOrg('main', orgId, chatModelOptionsFor(pin)) };
      } catch (error) {
        logger.error(`teammate "${spec.name}" pins ${pin.modelProvider}/${pin.model}, which could not be built; it is left out of "${agentSlug}"'s roster`, { error });
        unbuilt.push(`${definition.teammateNames?.[spec.name] ?? spec.name} (${spec.name}): its model ${pin.model} could not be started — ${(error as Error).message}`);
        return null;
      }
    }));
    definition.subagentSpecs = specs.filter((s): s is NonNullable<typeof s> => s !== null);
    if (unbuilt.length > 0) {
      definition.systemPrompt = [definition.systemPrompt, `TEAMMATES YOU CANNOT CONSULT THIS TURN, because their pinned model failed to start. Do not do their work yourself in their place; say plainly that it could not be done and why: ${unbuilt.join(' | ')}`].filter(Boolean).join('\n\n');
    }
  }
  // Creativity sets the sampling temperature only when a voice sets it: an
  // agent with no voice keeps the builder's deterministic default, and a model
  // that refuses sampling parameters never receives one (the builder drops it).
  const creativity = row.voiceOverride?.creativity ?? row.voice?.creativity;
  const modelOptions = {
    ...chatModelOptionsWithOverride(row.harnessConfig ?? {}, modelOverride),
    ...(typeof creativity === 'number' ? { temperature: creativity } : {}),
  };
  const model = await buildChatModelForOrg('main', orgId, modelOptions);
  // LEGWORK ROUTING (`effort.ts`): the calls that read tool results run with
  // thinking off, and teammates run on the fast model — unless the agent says
  // otherwise, or a person chose a thinking level for this turn.
  const legwork = legworkConfig(row.harnessConfig);
  const stepModel = legwork.thinking === 'off' && !modelOptions.thinking && stepThinkingDiffers(modelOptions)
    ? await buildChatModelForOrg('main', orgId, { ...modelOptions, thinking: 'off' })
    : undefined;
  const legworkModel = legwork.model === 'fast'
    ? await buildChatModelForOrg('classifier', orgId, { ...(modelOptions.provider ? { provider: modelOptions.provider } : {}), maxTokens: 16_000 }).catch(() => undefined)
    : undefined;

  // Only mount deepagents' SkillsMiddleware when THIS AGENT actually
  // mounts something. The middleware requires initialized state fields and
  // fails in the webpack production bundle ("Middleware SkillsMiddleware
  // has required state fields that must be initialized") — dev/Turbopack
  // tolerated it, so this broke PROD chat only while production built with
  // webpack. Production builds on Turbopack since #670, and nobody has checked
  // whether a Turbopack production build tolerates it too, so the gate stays.
  // With nothing mounted the middleware buys nothing; bodies still mount via
  // initialFiles for the file tools.
  const { hotToolNames } = await import('./toolTiers');
  const [[playbookCount], hotTools] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(playbookSchema)
      .where(eq(playbookSchema.orgId, orgId)),
    hotToolNames(orgId, agentSlug),
  ]);
  const hasAnyFolders = Number(playbookCount?.n ?? 0) > 0;
  const hasMounts = hasAnyFolders && ((row.skillSlugs ?? []).length > 0 || (row.playbookSlugs ?? []).length > 0);
  // A registered teammate reads its OWN skills (deepagents gives a custom
  // subagent none of the lead's), mounted for it under /teammates/<slug>/.
  // Its own playbooks it reads where it always does, at /playbooks/.
  if (hasAnyFolders && (definition.teammateSkills || definition.teammatePlaybooks)) {
    const skills = definition.teammateSkills ?? {};
    const playbooks = definition.teammatePlaybooks ?? {};
    definition.subagentSpecs = definition.subagentSpecs.map((spec) => {
      const roots = [...(skills[spec.name] ? [teammateSkillRoot(spec.name)] : []), ...(playbooks[spec.name] ? ['/playbooks/'] : [])];
      return roots.length > 0 ? { ...spec, skills: roots } : spec;
    });
  }

  // In `core` tool loading a tool the agent's skills or playbooks name stays
  // loaded, as one its prompt names does. Read once per blueprint; never
  // in the default mode, which reads only the prompt.
  const { resolveToolLoading } = await import('./toolLoading');
  const skillText = hasMounts && resolveToolLoading(row.harnessConfig as Record<string, unknown>) === 'core'
    ? await mountSkills({ orgId, skillSlugs: row.skillSlugs ?? [], playbookSlugs: row.playbookSlugs ?? [] })
        .then(files => Object.values(files).join('\n'))
        .catch(() => undefined)
    : undefined;

  return { ...definition, model, hasMounts, hotTools, ...(skillText ? { skillText } : {}), ...(stepModel ? { stepModel } : {}), ...(legworkModel ? { legworkModel } : {}) };
}

/**
 * Whether the deny lists a cached blueprint's ACTIONS list was built with differ from the ones read
 * for this request. An apply runs in its own process and cannot clear this server's cache, so a
 * turn that reads changed lists rebuilds the blueprint rather than name a denied action in its
 * prompt. Unread lists (undefined) keep the cached one.
 * @param blueprint - The cached blueprint.
 * @param lists - The lists read for this request (`turnDenyLists`).
 */
function denyListsChanged(blueprint: AgentBlueprint, lists: DenyLists | undefined): boolean {
  if (!lists) {
    return false;
  }
  const bakedWorkspace = JSON.stringify(blueprint.grantsDeny ?? []);
  const bakedAgent = JSON.stringify(blueprint.agentRow.harnessConfig?.grants?.deny ?? []);
  return bakedWorkspace !== JSON.stringify(lists.workspace) || bakedAgent !== JSON.stringify(lists.agent);
}

/**
 * This agent's blueprint, from the cache when it is already there.
 *
 * Reading it moves the key to the back of the LRU, so a busy agent stays
 * in the cache and an idle one falls out of it.
 * @param orgId - Tenant scope.
 * @param agentSlug - The agent to load.
 */
async function getBlueprint(orgId: string, agentSlug: string): Promise<AgentBlueprint> {
  const key = cacheKey(orgId, agentSlug);
  const cached = blueprintCache.get(key);
  if (cached) {
    blueprintCache.delete(key);
    blueprintCache.set(key, cached);
    return cached;
  }
  const fresh = await buildBlueprint(orgId, agentSlug);
  lruSet(blueprintCache, key, fresh, BLUEPRINT_CACHE_LIMIT);
  return fresh;
}

/**
 * The runtime context for ONE request: the agent's fixed scope plus who is
 * asking, what they may read, and where their events go.
 *
 * A fresh object every time is the whole point. The tools this request
 * builds close over THIS object, so nothing another turn does can reach
 * into it — which is what went wrong when one context was shared and
 * overwritten per request (issue #109).
 * @param orgId - Tenant scope.
 * @param blueprint - The agent's cached, request-independent parts.
 * @param request - What this one request brings.
 * @param followingMcp
 * @param work - The work's project and the connections it may not use (`workScopeFor`).
 * @param work.workProjectId
 * @param work.withheldSourceSlugs
 * @param denyLists - The grants deny lists read for this request (`turnDenyLists`).
 */
function buildRequestContext(orgId: string, blueprint: AgentBlueprint, request: AgentRequest, followingMcp?: RuntimeContext['followingMcp'], work?: { workProjectId: number | null; withheldSourceSlugs: string[] }, denyLists?: DenyLists): RuntimeContext {
  const { personTurn: _personTurn, ...rest } = request;
  return runtimeContextFromScope(orgId, blueprint.agentRow, blueprint, {
    ...rest,
    ...work,
    ...(denyLists ? { denyLists } : {}),
    ...(followingMcp && followingMcp.length > 0 ? { followingMcp } : {}),
    provider: 'local',
    // Delegation attribution for this turn only: the tool-call record reads
    // it to credit a specialist's calls (taskId → specialist name).
    delegations: new Map(),
  });
}

/**
 * Compile a graph to answer ONE request, on this agent's cached blueprint.
 *
 * The blueprint (row, prompt, subagent descriptions, model) is shared; the
 * runtime context and the tools that close over it are not. That split is
 * the fix for issue #109: the graph used to be cached with its tools bound
 * to a single context that every request overwrote in place, so two
 * overlapping turns on one agent swapped identities — events to the wrong
 * stream, retrieval under the wrong source permissions, `tool_call` rows
 * stamped with the wrong person. Compiling per request costs a graph build
 * against a turn that already costs seconds of model time.
 * @param orgId - Tenant scope.
 * @param agentSlug - The agent to run.
 * @param request - Who is asking, what they may read, where their events go.
 * @param opts - Per-request overrides.
 * @param opts.modelOverride - Run this one request on a named model instead of the agent's own.
 * @param opts.handOff - The turn's hand-off guard: the graph ends on its own before a model call that would follow a card a person acts on (`handOff.ts`).
 * @param opts.turnMiddleware
 * @param opts.synthesisDue
 */
export async function compileAgentForRequest(
  orgId: string,
  agentSlug: string,
  request: AgentRequest,
  opts: {
    modelOverride?: ModelOverride;
    handOff?: HandOffGuard;
    /**
     * Middleware every model call of THIS turn runs through, the lead's and
     * each teammate's: the effort envelope's (`effort.ts`).
     */
    turnMiddleware?: AgentMiddleware[];
    /**
     * Whether this turn's next call is likely its synthesis (`effort.ts`
     * `EffortCeilings.synthesisDue`), given the sources it holds: from then on
     * the calls that read tool results keep the agent's thinking.
     */
    synthesisDue?: (turn: { sources: number }) => boolean;
  } = {},
): Promise<CompiledAgentGraph> {
  // An overridden model is never cached: the cache is keyed on the agent, and
  // a blueprint holding the candidate model would answer the next ordinary
  // chat turn on it. Building it per call keeps the agent's own model the
  // only one the cache ever holds.
  let blueprint = opts.modelOverride
    ? await buildBlueprint(orgId, agentSlug, opts.modelOverride)
    : await getBlueprint(orgId, agentSlug);

  // The person's own servers join a turn they started; reading them never blocks the turn.
  const followingMcp = request.personTurn
    ? await import('@/services/outboundMcp/followingSources')
        .then(m => m.followingMcpSources({ userId: request.userId, orgId, personTurn: true }))
        .catch((error) => {
          console.warn('agent turn: the person\'s own connections could not be read', { orgId, error: error instanceof Error ? error.message : String(error) });
          return [];
        })
    : undefined;
  // Which connections this turn's work may use, read per request: the blueprint
  // is cached, and a connection moved into a project must leave the next turn.
  // The grants deny lists too, so an entry an apply added takes its cards
  // away on the next turn, cached blueprint or not (`libs/actions/denyList.ts`).
  const [work, denyLists] = await Promise.all([workScopeFor(orgId, request.workProjectId), turnDenyLists(orgId, blueprint.agentRow.slug)]);
  if (!opts.modelOverride && denyListsChanged(blueprint, denyLists)) {
    forgetAgentBlueprint(orgId, agentSlug);
    blueprint = await getBlueprint(orgId, agentSlug);
  }
  const ctx = buildRequestContext(orgId, blueprint, request, followingMcp, work, denyLists);
  // A tool may show this turn's model a picture (a chart's review) only where
  // the model's API takes an image in a tool result (`toolResultImages.ts`).
  ctx.toolResultImages = takesToolResultImages(blueprint.model);

  // Tools: built-ins from createDeepAgent (ls/read_file/.../task/write_todos)
  // plus our domain-specific tools below.
  //
  // Retrieval is the native pgvector path (`search_knowledge`). Source-typed
  // filtering uses per-connector slugs (knowledge_source.slug).
  // `harness.excludeTools` withholds built-ins by name — the tool never
  // reaches the model's catalog, so the agent can't even offer it (vs.
  // `interrupts`, which keeps the tool but gates execution).
  const excludeTools = new Set(canonicalToolNames(ctx.harnessConfig.excludeTools));
  // A workflow's `agent` step may narrow the belt to the tools it names; the
  // grants and exclusions above still decide what exists to be named.
  const allowTools = request.toolAllowlist?.length ? new Set(canonicalToolNames(request.toolAllowlist)) : null;
  const domainTools = buildDomainTools(ctx).filter(t => !excludeTools.has(t.name) && (!allowTools || allowTools.has(t.name)));
  const { tools, loading, searchNote } = await tieredTools(blueprint, ctx, domainTools);
  // Deferred tools are invisible until searched for: without this line the
  // model told a person it could not make an image while generate_image sat
  // behind the search (live test, 2026-10-04). Stable per agent, so cached.
  const deferring = tools.length > domainTools.length;
  const TOOL_SEARCH_NOTE = searchNote;
  // Specialists answer with the SAME tool surface as the lead, on this
  // request's context — a delegate must not read more than the person who
  // asked.
  // A lookup repeated by the lead or a teammate is answered from the first
  // (`runtimeContext.ts`, turn evidence); every model call of the turn shares the one ledger.
  // A call under a renamed tool's old name runs as the new tool (`toolAliases.ts`).
  const turnMiddleware = [createToolAliasMiddleware(), ...(ctx.evidence ? [createLookupMemoMiddleware(ctx.evidence)] : []), ...(ctx.toolResultImages ? [createSeenImagesMiddleware()] : []), ...(opts.turnMiddleware ?? [])];
  //
  // On the fast model a teammate gets the tools in full rather than behind
  // tool search, which the fast model may not take (`effort.ts`).
  // A teammate granted tools of its own (`harness.grantTools`) gets them on
  // top of the lead's set, built on this request's context.
  const grantedTools = (slug: string): StructuredToolInterface[] | null => {
    const own = blueprint.teammateGrants?.[slug] ?? [];
    const lead = new Set(ctx.harnessConfig.grantTools ?? []);
    if (own.every(g => lead.has(g))) {
      return null;
    }
    const withGrants = { ...ctx, harnessConfig: { ...ctx.harnessConfig, grantTools: [...lead, ...own.filter(g => !lead.has(g))] } } as RuntimeContext;
    const extra = buildDomainTools(withGrants).filter(t => !excludeTools.has(t.name) && !domainTools.some(d => d.name === t.name));
    return extra.length > 0 ? extra : null;
  };
  const withheld = (spec: { name: string }, list: StructuredToolInterface[]) => {
    const held = new Set(blueprint.teammateExcludes?.[spec.name] ?? []);
    return held.size ? list.filter(t => !held.has(t.name)) : list;
  };
  const subagents: SubAgent[] = blueprint.subagentSpecs.map((spec) => {
    const extra = grantedTools(spec.name);
    const base = blueprint.legworkModel && !spec.model ? domainTools : tools;
    // A teammate handed the tiered set is told about the search, as the lead
    // is: a live editor on its own model never searched, and reported it
    // could not open the draft it was asked to review (2026-10-27).
    const searches = deferring && base === tools;
    return {
      ...spec,
      ...(searches ? { systemPrompt: `${spec.systemPrompt ?? ''}\n\n${TOOL_SEARCH_NOTE}` } : {}),
      // A teammate that pins its own model keeps it (`delegationRoster.ts` `pinnedModel`).
      ...(blueprint.legworkModel && !spec.model ? { model: blueprint.legworkModel } : {}),
      // A teammate's own exclusions hold when the lead consults it (`teammateExcludes`).
      tools: withheld(spec, extra ? [...base, ...extra] : base) as SubAgent['tools'],
      ...(turnMiddleware.length > 0 ? { middleware: turnMiddleware } : {}),
    };
  });

  const graph = createDeepAgent({
    model: blueprint.model,
    tools,
    subagents,
    // The agent's authored prompt goes HERE — deepagents combines it with its
    // own base/middleware system prompt and guarantees a single leading system
    // message. Passing it as an input `{role:'system'}` message instead makes
    // it a SECOND system message once the middleware prepends its own, which
    // the model API rejects ("System messages are only permitted as the first
    // passed message").
    systemPrompt: deferring ? `${blueprint.systemPrompt ?? ''}\n\n${TOOL_SEARCH_NOTE}` : blueprint.systemPrompt,
    // Scratch stays ephemeral graph state; /memories/ routes to the LangGraph
    // Store over Postgres, so an agent's file reads there see the org's full
    // approved memory across threads. Writes under /memories/ are refused —
    // the human approval gate is the only write path into durable memory
    // (a poisoned "learning" is a persistent prompt injection; see the
    // PolinRider incident). Refused via readOnlyBackend, NOT deepagents
    // `permissions`: permission rules throw and a thrown tool error aborts
    // the whole turn, verified live.
    backend: new CompositeBackend(new StateBackend(), {
      '/memories/': readOnlyBackend(new StoreBackend({ store: new DrizzleMemoryStore(orgId), namespace: MEMORY_STORE_NAMESPACE })),
    }),
    // Approved learnings are injected into every model call's system message
    // (structural, not discoverable — see memoryDigest.ts). Safe to mount
    // unconditionally: it declares no required state fields.
    middleware: [
      createMemoryDigestMiddleware(),
      ...(opts.handOff ? [createHandOffMiddleware(opts.handOff)] : []),
      ...(blueprint.stepModel ? [createLegworkThinkingMiddleware(blueprint.stepModel, opts.synthesisDue ? () => opts.synthesisDue!({ sources: ctx.evidence?.sources.size ?? 0 }) : undefined)] : []),
      // A consult starts from what this turn already has (`runtimeContext.ts`, turn evidence).
      ...(ctx.evidence ? [createEvidenceHandoffMiddleware(ctx.evidence)] : []),
      ...turnMiddleware,
    ],
    // `skills` mounts deepagents's SKILL.md auto-loader (string source PATHS).
    ...(blueprint.hasMounts ? { skills: ['/skills/', '/playbooks/'] } : {}),
  });

  return { graph, agentRow: blueprint.agentRow, ctx, teammateNames: blueprint.teammateNames ?? {}, toolLoading: loading, toolNames: domainTools.map(t => t.name) };
}

/**
 * The turn's tools as the model will read them (`toolLoading.ts`, ADR 0009).
 * Only on the direct Anthropic API, where tool search runs: any other
 * provider carries every tool in full. `harness.toolLoading` picks the mode;
 * the default, `history`, is the behaviour from before the mode existed (the
 * tools this agent used lately, its grants and the tools its prompt names
 * stay loaded; no history defers nothing).
 * @param blueprint - The agent's cached parts.
 * @param ctx - This request's context.
 * @param tools - The turn's tools.
 */
async function tieredTools<T extends StructuredToolInterface>(blueprint: AgentBlueprint, ctx: RuntimeContext, tools: T[]): Promise<{ tools: T[]; loading: ToolLoadingSummary; searchNote: string }> {
  const { planToolLoading, resolveToolLoading, summarizePlan, toolSearchNote } = await import('./toolLoading');
  const harness = ctx.harnessConfig as { toolSearch?: boolean; toolLoading?: string; grantTools?: string[] };
  const mode = resolveToolLoading(harness);
  const { ChatAnthropic } = await import('@langchain/anthropic');
  const searchable = blueprint.model instanceof ChatAnthropic;
  const { TOOL_SEARCH, deferColdTools, namedInPrompt } = await import('./toolTiers');
  const { expandGrants } = await import('./tools/grantGroups');
  // Old names (a renamed tool's history, grant or prompt) count as the tool they became.
  const names = [...tools.map(t => t.name), ...Object.keys(TOOL_ALIASES)];
  const named = canonicalToolNames([
    ...namedInPrompt(blueprint.agentRow.systemPrompt, names),
    ...(mode === 'core' ? namedInPrompt(blueprint.skillText, names) : []),
  ]);
  const plan = planToolLoading({
    mode: searchable ? mode : 'all',
    tools,
    hot: blueprint.hotTools ? canonicalToolNames(blueprint.hotTools) : null,
    grants: canonicalToolNames(expandGrants(harness.grantTools ?? [])),
    named,
  });
  const loading = summarizePlan(plan);
  if (!plan.keep) {
    return { tools, loading, searchNote: toolSearchNote(plan) };
  }
  if (plan.overBudget) {
    console.warn('agent turn: the tools this agent must keep loaded are over the budget (ADR 0009)', { orgId: ctx.orgId, agentSlug: blueprint.agentRow.slug, loaded: plan.loaded, loadedTokens: loading.loadedTokens });
  }
  // Anthropic runs the search itself; this entry only puts it in the request.
  const search = makeTool(async () => '', { name: TOOL_SEARCH.name, description: 'Server-side tool search.', schema: z.object({}), extras: { providerToolDefinition: TOOL_SEARCH } }) as unknown as T;
  return { tools: deferColdTools(tools, plan.keep, search), loading, searchNote: toolSearchNote(plan) };
}

/**
 * The teammates an agent may consult, slug to name; empty for an agent that
 * leads nobody. Read from the cached blueprint the turn compiles from anyway.
 * @param orgId - Tenant scope.
 * @param agentSlug - The agent.
 */
export async function teammatesOf(orgId: string, agentSlug: string): Promise<Record<string, string>> {
  return (await getBlueprint(orgId, agentSlug)).teammateNames ?? {};
}

/**
 * Drop one agent's compiled blueprint, so its next turn reads what changed on
 * its row (a voice set from the page, MCP, the API or chat).
 * @param orgId - Tenant scope.
 * @param agentSlug - The agent.
 */
export function forgetAgentBlueprint(orgId: string, agentSlug: string): void {
  blueprintCache.delete(cacheKey(orgId, agentSlug));
}

/** Test/dev hook: flush the cache (e.g. after `workspace:apply`). */
export function resetAgentRuntimeCache(): void {
  blueprintCache.clear();
}

/**
 * Where a registered teammate's own skills mount: deepagents's skills loader
 * reads `<root><skill>/SKILL.md`.
 * @param slug - The teammate.
 */
export function teammateSkillRoot(slug: string): string {
  return `/teammates/${slug}/skills/`;
}

/* ------------------------------------------------------------------ */
/* Initial-files builder — playbooks + AGENTS.md + (Phase 5) learnings */
/* ------------------------------------------------------------------ */

/**
 * deepagents' FilesystemMiddleware validates the `files` state as
 * `Record<string, FileData>` (content + mimeType + timestamps) — NOT
 * plain strings. Passing raw strings fails the middleware's state
 * validation the moment the mount is non-empty ("Middleware
 * "FilesystemMiddleware" has required state fields that must be
 * initialized" with issue paths like `files./learnings/global.md`).
 * Orgs with no playbooks/learnings passed `{}` and never noticed.
 */
type MountedFileData = {
  content: string;
  mimeType: string;
  created_at: string;
  modified_at: string;
};

function toFileData(content: string): MountedFileData {
  const now = new Date().toISOString();
  return { content, mimeType: 'text/markdown', created_at: now, modified_at: now };
}

/**
 * The one-paragraph note the system prompt carries about plugins: the wiki's
 * mount when it is on, and each plugin that is OFF with when it helps. Empty
 * when nothing needs saying.
 * @param enabledPlugins - The workspace's enabled plugin slugs.
 */
/**
 * The one line that carries an agent's `initiative` into its prompt.
 *
 * `high`: a turn that produced a standing fact, a decision or a plan ends with
 * ONE offer to carry it forward, asked as a question — the researcher's "I can
 * put this on a wiki page, shall I?". `low`: answer what was asked and stop.
 * `normal` says nothing: the agent's own prompt decides, as it always has.
 * @param initiative - The agent's authored level.
 */
export function initiativePromptNote(initiative: Initiative): string {
  if (initiative === 'high') {
    return 'INITIATIVE: high. When a turn produces something standing — a fact that will hold, a decision, a plan, a rule a person stated — end the reply with ONE concrete offer to carry it forward (write it on a wiki page, file the decision, plan the next step, queue the follow-up), asked as a question a person can answer with yes. One offer, the most useful one; never a list of options, never for a turn that produced nothing standing.';
  }
  if (initiative === 'low') {
    return 'INITIATIVE: low. Answer what was asked and stop. Do not volunteer follow-ups, offers or next steps unless the person asks for them; a person turned this agent down to keep it quiet.';
  }
  return '';
}

/**
 * The paragraph that carries the workspace's operating intent into an agent's
 * prompt, so a stated priority changes what gets picked up.
 *
 * Read honestly, which is the whole point of the section:
 *
 *  - `null` produces NOTHING. A workspace that has stated no intent has told
 *    the factory nothing, and a section saying "no constraints" would be the
 *    factory inventing permission it was never given.
 *  - The priorities are ORDERED, and the order is the ranking. An agent
 *    choosing between two candidates reads down the list rather than
 *    comparing two integers, which is what makes "why this, why now"
 *    answerable in a person's own words.
 *  - The constraints are refusals, not preferences. An agent about to do one
 *    raises an ask and stops.
 *  - The budget ADVISES. It is composed here and it is not enforced:
 *    `services/autonomy` and the run caps are what actually stop spending,
 *    and a figure here that disagrees with those caps does not override them.
 *    The line says so, because an agent told it has a hard limit when it does
 *    not will report a limit that was never applied.
 *  - The autonomy lines are the stated intent; `trust.yaml` is what gates an
 *    action. Where the two disagree the ladder wins.
 * @param intent - The applied intent, or null when the workspace stated none.
 */
export function operatingIntentPromptNote(intent: OperatingIntentManifest | null): string {
  if (!intent) {
    return '';
  }
  const lines: string[] = [];
  if (intent.outcomes.length > 0) {
    lines.push(`WHAT WE ARE TRYING TO ACHIEVE NOW, most important first: ${intent.outcomes.map(o => `${o.statement}${o.because ? ` (because ${o.because})` : ''}${o.by ? ` (by ${o.by})` : ''}`).join(' | ')}`);
  }
  if (intent.priorities.length > 0) {
    lines.push(`WHAT BEATS WHAT, in order. This list IS the ranking: when two pieces of work compete, the one further up wins, and you say which rule decided it. ${intent.priorities.map((p, i) => `${i + 1}. ${p.statement}${p.over ? ` over ${p.over}` : ''}`).join(' ')}`);
  }
  if (intent.constraints.length > 0) {
    lines.push(`WHAT YOU MAY NOT DO WITHOUT ASKING. These are refusals, not preferences: if you are about to do one, do not do it. Raise an ask that quotes the constraint and stop. ${intent.constraints.map(c => `${c.statement}${c.because ? ` (because ${c.because})` : ''}`).join(' | ')}`);
  }
  if (intent.budget) {
    lines.push(`BUDGET STATED: $${(intent.budget.limitCents / 100).toFixed(2)} per ${intent.budget.window}.${intent.budget.note ? ` ${intent.budget.note}` : ''} This figure ADVISES you and is NOT enforced by the platform: the run caps and the autonomy service are what actually stop spending. Plan inside it, say when a plan would exceed it, and never tell a person a spend was blocked by it.`);
  }
  if (intent.autonomy.length > 0) {
    lines.push(`AUTONOMY AS STATED: ${intent.autonomy.map(a => `${a.actionClass}: ${a.policy}${a.because ? ` (${a.because})` : ''}`).join(' | ')}. This is the intent; the trust ladder in trust.yaml is what actually gates an action. Where they disagree the ladder wins and the disagreement is worth reporting.`);
  }
  if (intent.productJudgment.length > 0) {
    lines.push(`PRODUCT JUDGMENT you cannot derive from the records: ${intent.productJudgment.join(' | ')}`);
  }
  if (lines.length === 0) {
    return '';
  }
  const reviewed = intent.reviewedAt ? ` Last reviewed by a person on ${intent.reviewedAt}; if that is old, say so rather than treating it as fresh.` : ' Nobody has recorded when this was last reviewed.';
  return `OPERATING INTENT (the workspace's standing instructions, authored in operating-intent.yaml and readable at /dashboard/guide). Read this before you choose or rank work, and name the rule that decided when you report what you picked.${reviewed}\n${lines.join('\n')}`;
}

export function capabilitiesPromptNote(enabledPlugins: readonly string[]): string {
  let catalogue: ReturnType<typeof listPlugins>;
  try {
    catalogue = listPlugins();
  } catch {
    return '';
  }
  const lines: string[] = [];
  if (enabledPlugins.includes('wiki')) {
    lines.push('WIKI: the workspace wiki — long-term context that changes slowly (voice, standing rules, who is who, decisions) — is mounted at /wiki/index.md with the pages that fit at /wiki/<slug>.md. Read the relevant page before acting on a standing fact and cite it; read_wiki_page fetches one that did not fit. When you learn a durable fact or a person corrects a standing one, write it with write_wiki_page (honest confidence; above the bar it is done for you, below it a person decides).');
  }
  const off = catalogue.filter(p => !enabledPlugins.includes(p.manifest.slug));
  // Only what is on here does work here (2026-10-29: a reply told a person
  // "GTM can read your CRM" in a workspace without it).
  lines.push('Name only the apps and plugins that are on in this workspace as doing work here. One that is off is only ever named as a recommendation to turn on, never as something that can read, run or use anything now.');
  if (off.length > 0) {
    lines.push(`PLUGINS OFF in this workspace — recommend turning one on (recommend_action with action plugin.enable and input {"slug": "<slug>"}) when the conversation calls for it; list_capabilities has the full read: ${off.map(p => `${p.manifest.name} (${p.manifest.slug}) — ${p.manifest.description}${p.manifest.recommend.when.length ? ` Helps when: ${p.manifest.recommend.when.join('; ')}.` : ''}`).join(' | ')}`);
  }
  return lines.join('\n');
}

export async function buildInitialFiles(
  orgId: string,
  agentSlug: string,
  memoryCtx: { userId?: string; missionSlug?: string; workflowSlug?: string } = {},
): Promise<Record<string, MountedFileData>> {
  const [row] = await db
    .select()
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.slug, agentSlug)));
  if (!row) {
    return {};
  }
  // An unresolvable {{env.NAME}} token throws here. Log it and let it
  // through: an agent started with the raw token invents a value, which
  // is far harder to spot than a failed run.
  let mounted: Record<string, string>;
  try {
    mounted = await mountSkills({
      orgId,
      skillSlugs: row.skillSlugs ?? [],
      playbookSlugs: row.playbookSlugs ?? [],
    });
  } catch (error) {
    logger.error(`agent "${agentSlug}" cannot start: mounting its workspace files failed`, { error });
    throw error;
  }
  // Each registered teammate's own skills, at /teammates/<slug>/skills/, so a
  // writer consulted through `task` reads the writing skill, not the lead's;
  // and its own playbooks at /playbooks/, where it reads them running alone
  // (a playbook is the workspace's, the same text whoever reads it).
  try {
    const roster = await deriveDelegationRoster(orgId, row);
    for (const d of roster.delegates) {
      if (!d.skillSlugs?.length && !d.playbookSlugs?.length) {
        continue;
      }
      const own = await mountSkills({ orgId, skillSlugs: d.skillSlugs ?? [], playbookSlugs: d.playbookSlugs ?? [] });
      for (const [path, body] of Object.entries(own)) {
        mounted[path.replace(/^\/skills\//, teammateSkillRoot(d.slug))] = body;
      }
    }
  } catch (error) {
    logger.error(`agent "${agentSlug}": its teammates' skills did not mount this turn`, { error });
  }
  // Pre-rendered store content, one file per rule under /memories/…: the
  // digest middleware reads these out of graph state, and the same paths are
  // readable through the StoreBackend route. Rendering happened at write
  // time; this is one indexed select per mounted namespace. The layer stack
  // (workspace → agent → workflow → mission → user) resolves from who this
  // turn is for.
  const memories = await assembleAgentMemory(orgId, {
    agentSlug,
    workspaceSteps: row.learningSteps ?? [],
    ...memoryCtx,
  });
  // The wiki (plugin `wiki`): the index and the pages that fit, at /wiki/…,
  // fresh every turn — slow-changing context beside the fast-changing rules.
  let wiki: Record<string, string> = {};
  try {
    if ((await enabledPluginsForOrg(orgId)).includes('wiki')) {
      wiki = await mountWiki(orgId);
    }
  } catch (error) {
    logger.warn(`agent "${agentSlug}": the wiki did not mount this turn`, { error });
  }
  return Object.fromEntries(
    Object.entries({ ...mounted, ...memories, ...wiki }).map(([path, body]) => [path, toFileData(body)]),
  );
}

/* ------------------------------------------------------------------ */
/* tslint silence for unused makeTool / z imports (used by tool files) */
/* ------------------------------------------------------------------ */

// Re-export so the tool index can be a one-liner if we add more later.
export { makeTool, z };
