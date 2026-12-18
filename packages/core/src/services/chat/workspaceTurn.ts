/**
 * One turn with the workspace, from a caller that is not a browser.
 *
 * The web chat streams (`app/[locale]/rpc/agent/stream/route.ts`); Slack and
 * mail answer in their own threads (`ChatSurfaceService`, `EmailSurfaceService`).
 * An MCP client had neither: it could work *as* an agent through the bridged
 * tools, but could not ask the workspace a question and get an answer. This
 * is that verb — `ask_workspace` over MCP — and it is deliberately the
 * workspace, not a named agent: the caller says what it wants, the router
 * picks who answers (`services/agents/router.ts`), and the decision comes
 * back with the reply so the caller can see why. A slug may still be named
 * to skip the router, the way an `@mention` does in chat.
 *
 * The turn itself is `runAgentDeep` — the same harness, tools, trust gating,
 * plugin gating and wiki mount the dashboard turn gets, because all of that
 * lives inside the harness rather than in the route that calls it — and it is
 * always persisted as a conversation: a caller with no screen has nothing
 * else to read back from, and a person can open it in the dashboard.
 *
 * Time. The web route has no turn limit; a tool call cannot wait forever.
 * A turn here is raced against {@link turnTimeLimitMs}; past it, the text
 * so far is returned with `truncated: true` and persisted, the turn keeps
 * running (the harness has no abort signal), and whatever it says after the
 * cut is appended to the same conversation when it finishes.
 */

import type { RoutingDecision } from '@/services/agents/router';
import type { AgentEvent } from '@/services/agents/types';
import type { RunCostScope } from '@/services/budget/runCost';
import type { AskRequestHold } from '@/services/chat/askRequest';
import type { CollectedDoc } from '@/services/chat/runCollector';
import type { WorkspaceCard } from '@/services/chat/workspaceCards';
import type { WorkspaceAddress } from '@/services/ProjectService';
import process from 'node:process';
import { and, eq, inArray } from 'drizzle-orm';
import { cardRunnableOf } from '@/libs/actions/cardRunnable';
import { getAction } from '@/libs/actions/registry';
import { newCardId } from '@/libs/cards/card';
import { db } from '@/libs/DB';
import { appBaseUrl, workspaceUrl } from '@/libs/links';
import { readModelPrefs } from '@/libs/llm/modelPrefs';
import { loadMcpSources } from '@/libs/outboundMcp/sources';
import { loadRestSources } from '@/libs/rest/sources';
import { workspaceTimeZone } from '@/libs/time/workspaceTimeZone';
import { actionRunSchema } from '@/models/Schema';
import { readInitiative } from '@/services/agents/initiative';
import { routableFromRow, routeFirstTurn } from '@/services/agents/router';
import { listAgents, runAgentDeep } from '@/services/AgentService';
import { askUrlFor } from '@/services/AskService';
import { withRunCost } from '@/services/budget/runCost';
import { preflightCheck } from '@/services/BudgetService';
import { askFingerprintOf, claimAskRequest, failAskRequest, finishAskRequest, MAX_IDEMPOTENCY_KEY_CHARS, recordAskProgress } from '@/services/chat/askRequest';
import { autoProposeRecommendationDetailed } from '@/services/chat/autoPropose';
import { scheduleConversationTitle } from '@/services/chat/conversationTitle';
import { RunCollector } from '@/services/chat/runCollector';
import { judgeCard, workspaceCardsOf } from '@/services/chat/workspaceCards';
import { appendMessage, claimConversationForEndUser, createConversation, getConversation, listMessages, toHistoryTurns } from '@/services/ConversationService';
import { workspaceAddressById } from '@/services/ProjectService';
import { allowedSourceSlugsForUser } from '@/services/SourceAccessService';
import { getWorkspaceLead } from '@/services/TeamService';
import { stoppedShort } from './turnStatus';

/** The most a caller may say in one turn. */
export const MAX_MESSAGE_CHARS = 20_000;

/** The longest `display_text`: a button's label, not a message. */
export const MAX_DISPLAY_TEXT_CHARS = 200;

const DEFAULT_TURN_TIME_LIMIT_MS = 120_000;

/**
 * How long a caller waits on a turn before it gets what has streamed so far.
 * `VOCION_CHAT_TURN_LIMIT_MS` overrides the 120s default; read at call time.
 */
export function turnTimeLimitMs(): number {
  const raw = Number.parseInt(process.env.VOCION_CHAT_TURN_LIMIT_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TURN_TIME_LIMIT_MS;
}

/** A refusal with a code a client can branch on. */
export class WorkspaceTurnError extends Error {
  code: string;
  details: Record<string, unknown> | null;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'WorkspaceTurnError';
    this.code = code;
    this.details = details ?? null;
  }
}

/** One agent as the roster lists it — what a caller needs to address one, or to read a routing decision. */
export type AgentRosterEntry = {
  slug: string;
  name: string;
  eyebrow: string | null;
  description: string | null;
  active: boolean;
  role: string | null;
  teamSlug: string | null;
  handles: string[];
  initiative: 'low' | 'normal' | 'high';
  suggestions: Array<{ label: string; prompt: string }>;
  /** True for the workspace lead — the router's default. */
  lead: boolean;
};

/**
 * Every agent in the workspace, with the fields the router reads and a
 * caller chooses by.
 * @param orgId - Tenant.
 */
export async function listAgentRoster(orgId: string): Promise<AgentRosterEntry[]> {
  const [rows, lead] = await Promise.all([listAgents(orgId), getWorkspaceLead(orgId)]);
  return rows.map(row => ({
    slug: row.slug,
    name: row.name,
    eyebrow: row.eyebrow ?? null,
    description: row.description ?? null,
    active: row.active === 'true',
    role: row.role ?? null,
    teamSlug: row.teamSlug ?? null,
    handles: row.handles ?? [],
    initiative: readInitiative(row.initiative),
    suggestions: row.suggestions ?? [],
    lead: row.slug === lead.leadAgentSlug,
  }));
}

/** What an agent filed during the turn, with where a person decides it. */
export type TurnAction = {
  /** The `action_run` id. */
  id: number;
  /** Registered action id — `hubspot.update`, `ask.file`, `wiki.write_page`. */
  actionId: string;
  /** The run's status once the turn ended: pending, done, rejected… */
  status: string;
  /** Which tool filed it: `propose_action`, `file_ask`, `withdraw_ask`, or `recommend_action` (filed by the conversation's autonomy). */
  tool: string;
  /** How the filing went — `created`, `refreshed`, `already_decided` — when the tool said. */
  outcome: string | null;
  /** The ask this run filed, when it was `ask.file` and it ran. */
  askId: number | null;
  /** The review-queue (or ask) page for this item, workspace-aware. */
  url: string | null;
};

export type AskWorkspaceInput = {
  orgId: string;
  message: string;
  /** Who is asking, as the audit trail names them: `token:<id>` over HTTP, `mcp` on stdio. */
  actorId: string;
  /** Skip the router and talk to this agent. Absent, the router chooses. */
  agentSlug?: string;
  /** Continue this conversation — its agent answers, no routing. Absent, a new one is opened. */
  conversationId?: number;
  /**
   * The calling app's own id for the end user asking (`conversation.end_user_id`).
   * Kept on a new conversation, and claims an existing one no end user holds
   * yet. A conversation held to an end user answers CONVERSATION_NOT_FOUND to
   * any other id, and to an ask that names none.
   */
  endUserId?: string;
  /** Title for a new conversation; absent, the first message names it. */
  title?: string;
  /** Test seam; production reads {@link turnTimeLimitMs}. */
  timeLimitMs?: number;
  /**
   * Who is reaching the workspace, as the conversation records it: `'mcp'`
   * (the default) for a client over MCP, `'assistant'` for a person's own
   * assistant asking on their behalf (`tools/assistant.ts`).
   */
  surface?: 'mcp' | 'assistant';
  /** The conversation this one is asked from, in the asker's own workspace (`conversation.parent_conversation_id`). */
  parentConversationId?: number;
  /**
   * Hand the caller the cards an end user taps (`cards` in the result; run one
   * with `run_workspace_card`). Default false, and then the turn is exactly what
   * it was: every card the agent puts up is filed to Review, the agent is told
   * no cards come back, and the result has no `cards` key. Only a calling app
   * that has end users and will call `run_workspace_card` turns it on, because
   * it takes a card out of Review's hands. Honoured on the `mcp` surface only.
   */
  endUserCards?: boolean;
  /**
   * The end user's own tokens, which the calling app minted for this turn,
   * keyed by source slug (`end_user_tokens`). A REST or MCP source sends only
   * the token under its own slug, in its `endUserHeader`, so each API answers
   * for this end user and no other, and the caller (never the model's choice
   * of tool) decides which API gets which token
   * (`services/agents/tools/restDirect.ts`, `mcpDirect.ts`).
   * Every slug must be a REST or MCP source with an `endUserHeader` the answering
   * agent can read, or the turn is refused before it runs
   * (`END_USER_TOKEN_SOURCE`). Secrets: they ride the turn's runtime context
   * and the signed tool claim and nothing else — not the message, the
   * conversation, a log line or the model's view. Honoured on the `mcp`
   * surface only.
   */
  endUserTokens?: Record<string, string>;
  /**
   * The calling app's id for this one send (`idempotency_key`, 1-200
   * characters), so a send it repeats runs the turn once: a repeat gets the
   * stored result (`replayed: true`), ASK_UNDERWAY while the first still runs,
   * or a rerun on the saved message when it failed
   * (`services/chat/askRequest.ts`). Sent again with a different message,
   * conversation, agent, display text or end user it is refused,
   * IDEMPOTENCY_KEY_REUSED. Absent, every call runs.
   */
  idempotencyKey?: string;
  /**
   * What the end user saw in place of `message` (`display_text`, at most 200
   * characters), such as a draft card's label while `message` is its
   * `draft.prompt`. Stored on the message row (`display_content`) and shown in
   * the end user's history; the model and the dashboard read `message`.
   */
  displayText?: string;
  /**
   * The note under the message telling the agent how it is being reached.
   * Absent, the MCP note: there is no screen beside the reply.
   */
  note?: string;
  /**
   * Every event of the turn, as it happens, after this function has recorded
   * it — for a caller that shows the work live (the assistant's thread).
   */
  onEvent?: (event: AgentEvent) => void;
};

export type AskWorkspaceResult = {
  /** The agent's whole reply — or what it had said by the time limit. */
  reply: string;
  /** True when the time limit cut the reply; the rest lands in the conversation when the turn ends. */
  truncated: boolean;
  /** Who answered. */
  agentSlug: string;
  agentName: string;
  /** How the agent was chosen. Null when the caller named one or continued a conversation. */
  routing: RoutingDecision | null;
  conversationId: number;
  /** The assistant message row this turn wrote. */
  turnId: number;
  /**
   * When that reply row was saved, ISO 8601 in UTC (`2026-12-01T18:04:12.345Z`).
   * The row is written once the agent has answered (or at the cut), so this is
   * the time a chat screen shows beside the reply.
   */
  createdAt: string;
  /** The row this turn wrote for the caller's own message. */
  userMessageId: number;
  /** When the caller's message was saved, ISO 8601 in UTC: the time a chat screen shows beside it. */
  userMessageCreatedAt: string;
  /** The observability trace for the turn; null when it was cut off before one was reported. */
  traceId: string | null;
  actions: TurnAction[];
  /**
   * The cards the turn put up that the caller may tap: only those whose action
   * is registered as card-runnable, on for this workspace, and with input that
   * passes its schema (else a "Draft needed" card). Run one with
   * `run_workspace_card` (`services/chat/workspaceCards.ts`). Present only when
   * the caller asked for them (`endUserCards`); empty then when the turn put up none.
   */
  cards?: WorkspaceCard[];
  /** The conversation in the dashboard, workspace-aware. */
  url: string;
  /**
   * True when this is the stored result of an earlier call with the same
   * `idempotency_key`: nothing ran and nothing was charged this time. Absent
   * on a call that ran the turn.
   */
  replayed?: true;
};

/** Dependency seam so the turn is testable without a model. */
export type WorkspaceTurnDeps = {
  runAgent: typeof runAgentDeep;
  preflight: typeof preflightCheck;
};

const defaultDeps: WorkspaceTurnDeps = { runAgent: runAgentDeep, preflight: preflightCheck };

/** The tools whose `tool_progress` carries a review-queue run id. */
const FILING_TOOLS = new Set(['propose_action', 'file_ask', 'withdraw_ask']);

type ToolProgress = { type: 'tool_progress'; tool: string; meta?: { runId?: unknown; status?: unknown; outcome?: unknown } };
type FiledRun = { runId: number; tool: string; outcome: string | null };

/** Why a tap-only card (`cardRunnable.tapOnly`) on a reply with no cards to tap was not filed. Stored on the card. */
const TAP_ONLY_UNFILED_REASON = 'it runs only when an end user taps it, and this reply has no card to tap';

/**
 * A note under the message telling the model how it is being reached. The
 * mail surface does the same: an agent that knows there is no screen beside
 * its reply writes the whole answer into the reply and does not point at a
 * pane the caller cannot see.
 * @param actorId - Who is asking.
 * @param endUserCards - Whether this turn hands the caller cards to tap (`end_user_cards`).
 */
function surfaceNote(actorId: string, endUserCards: boolean): string {
  const screen = endUserCards
    ? 'There is no screen beside this reply — no pane — so put the whole answer in the text, cite what you read inline, and if you filed a proposal or a question say so in words. A card you put up with recommend_action for an action the person can run themselves comes back to the caller as a button under your reply, and your reply ends at it: say in one line, before you put it up, what it does, and write nothing after it.'
    : 'There is no screen beside this reply — no pane, no cards to tap — so put the whole answer in the text, cite what you read inline, and if you filed a proposal or a question say so in words.';
  return `\n\n--- how I am reaching you ---\nThis message arrived over MCP (caller: ${actorId}). ${screen} The conversation is saved and a person can open it in the dashboard later.`;
}

/**
 * Whether this ask may continue the conversation, as far as its end user goes
 * (`conversation.end_user_id`). An ask that names an end user claims a
 * conversation no one holds yet, or must match the one who does. An ask that
 * names none continues only a conversation no end user holds, so a calling
 * app that forgets the id on one request cannot read an end user's thread.
 * @param orgId - The workspace.
 * @param conversation - The conversation as read.
 * @param conversation.id - Its id.
 * @param conversation.endUserId - Who holds it, or null.
 * @param endUserId - The id this ask names, if any.
 */
async function endUserMayContinue(orgId: string, conversation: { id: number; endUserId: string | null }, endUserId: string | undefined): Promise<boolean> {
  if (endUserId === undefined) {
    return conversation.endUserId === null;
  }
  if (conversation.endUserId !== null) {
    return conversation.endUserId === endUserId;
  }
  return claimConversationForEndUser({ orgId, id: conversation.id, endUserId });
}

/**
 * Refuses a turn whose `end_user_tokens` names a source that would not take
 * its token: one that is not a REST or MCP source with an `endUserHeader` in
 * this workspace, or one the answering agent cannot read (not in its
 * `connectorSources`, or outside the caller's source ACL). The whole call is
 * refused rather than the bad slug dropped, so a typo fails at once and not
 * as a `no_end_user_token` after a full agent turn. The message names slugs,
 * never a token.
 * @param args - What to check.
 * @param args.orgId - The workspace.
 * @param args.agentSlug - The agent answering the turn.
 * @param args.connectorSources - That agent's sources.
 * @param args.allowedSourceSlugs - The sources the caller may read.
 * @param args.slugs - The slugs `end_user_tokens` carries a token for.
 */
async function checkEndUserTokenSources(args: { orgId: string; agentSlug: string; connectorSources: readonly string[]; allowedSourceSlugs: readonly string[]; slugs: string[] }): Promise<void> {
  const readable = args.slugs.filter(slug => args.connectorSources.includes(slug) && args.allowedSourceSlugs.includes(slug));
  const [rest, mcp] = await Promise.all([loadRestSources(args.orgId, readable), loadMcpSources(args.orgId, readable)]);
  const taking = new Set([...rest, ...mcp].filter(source => source.config.endUserHeader).map(source => source.slug));
  const refused = args.slugs.filter(slug => !taking.has(slug));
  if (refused.length > 0) {
    throw new WorkspaceTurnError(
      'END_USER_TOKEN_SOURCE',
      `end_user_tokens names ${refused.map(slug => `"${slug}"`).join(', ')}, which agent "${args.agentSlug}" cannot send an end-user token to: each slug must be a REST or MCP source with an endUserHeader that this agent reads. Nothing was run.`,
      { refused },
    );
  }
}

/**
 * Ask the workspace: route (or address), run one turn, persist it. See the
 * module comment.
 *
 * Refuses, as a {@link WorkspaceTurnError}: an empty or over-long message
 * (`VALIDATION_FAILED`), an unknown slug (`AGENT_NOT_FOUND`, `details.available`
 * lists the active agents), an inactive agent (`AGENT_INACTIVE`), a
 * conversation this org does not own (`CONVERSATION_NOT_FOUND`), a workspace
 * with no active agent (`NO_AGENTS`), an `end_user_tokens` slug the agent
 * cannot send a token to (`END_USER_TOKEN_SOURCE`, `details.refused`), and an
 * agent over budget (`BUDGET_EXCEEDED`). A turn that fails inside the harness throws
 * `AGENT_FAILED` after the message is already in the conversation — the same
 * trail the web route leaves when a stream errors.
 *
 * With an `idempotencyKey`, a repeat of the same send runs nothing and returns
 * the stored result with `replayed: true`; it is refused with `ASK_UNDERWAY`
 * while the first call still runs, and with `IDEMPOTENCY_KEY_REUSED` when the
 * key came with a different ask or end user (`services/chat/askRequest.ts`).
 * @param input - The turn.
 * @param overrides - Test seam; anything omitted uses the real thing.
 */
export async function askWorkspace(input: AskWorkspaceInput, overrides: Partial<WorkspaceTurnDeps> = {}): Promise<AskWorkspaceResult> {
  const deps: WorkspaceTurnDeps = { ...defaultDeps, ...overrides };
  const message = checkedMessage(input);
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) {
    return runWorkspaceTurn(input, message, deps, null);
  }

  const claim = await claimAskRequest({
    orgId: input.orgId,
    actorId: input.actorId,
    idempotencyKey,
    endUserId: input.endUserId,
    fingerprint: askFingerprintOf({ message, conversationId: input.conversationId, agentSlug: input.agentSlug, displayText: input.displayText }),
    staleAfterMs: 2 * (input.timeLimitMs ?? turnTimeLimitMs()),
    now: new Date(),
  });
  if (claim.kind === 'answered') {
    return { ...claim.result, replayed: true };
  }
  if (claim.kind === 'underway') {
    throw new WorkspaceTurnError('ASK_UNDERWAY', 'An ask with this idempotency_key is still running. Nothing new was run. Send it again in a moment to get the answer once it is saved.');
  }
  if (claim.kind === 'reused') {
    throw new WorkspaceTurnError('IDEMPOTENCY_KEY_REUSED', 'This idempotency_key was sent before with a different message, conversation_id, agent_slug, display_text or end_user_id. Nothing was run. Send a new key for a new message.');
  }

  const keyed: KeyedTurn = claim.kind === 'new'
    ? { hold: claim.hold, conversationId: null, userMessageId: null }
    : { hold: claim.hold, conversationId: claim.conversationId, userMessageId: claim.userMessageId };
  let result: AskWorkspaceResult;
  try {
    result = await runWorkspaceTurn(input, message, deps, keyed);
  } catch (error) {
    await failAskRequest(keyed.hold, new Date()).catch((writeError: unknown) => console.warn('ask_workspace: could not mark the keyed ask failed', { orgId: input.orgId, requestId: keyed.hold.requestId }, writeError));
    throw error;
  }
  // A result the row does not keep is still the answer: this caller gets it,
  // and a repeat finds the row running and, past twice the turn limit, runs again.
  await finishAskRequest(keyed.hold, result, new Date()).catch((writeError: unknown) => console.warn('ask_workspace: could not keep the keyed ask\'s result', { orgId: input.orgId, requestId: keyed.hold.requestId }, writeError));
  return result;
}

/**
 * A turn under an `idempotency_key`: the row it holds, and what an earlier
 * attempt saved (both null on the first call). A rerun continues the saved
 * conversation and answers the saved message instead of writing it again.
 */
type KeyedTurn = { hold: AskRequestHold; conversationId: number | null; userMessageId: number | null };

/**
 * Check what the caller sent before anything is claimed or run.
 * @param input - The turn.
 * @returns The message, trimmed.
 */
function checkedMessage(input: AskWorkspaceInput): string {
  const message = input.message.trim();
  if (!message) {
    throw new WorkspaceTurnError('VALIDATION_FAILED', 'message is required');
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    throw new WorkspaceTurnError('VALIDATION_FAILED', `message is longer than ${MAX_MESSAGE_CHARS} characters`);
  }
  if (input.idempotencyKey !== undefined) {
    const key = input.idempotencyKey.trim();
    if (!key || key.length > MAX_IDEMPOTENCY_KEY_CHARS) {
      throw new WorkspaceTurnError('VALIDATION_FAILED', `idempotency_key must be 1 to ${MAX_IDEMPOTENCY_KEY_CHARS} characters`);
    }
  }
  // A repeat replays the stored reply without running, so the key must be
  // held to one end user. The tokens cannot be: the app mints new ones for
  // every send, retries included. So a keyed ask that reads an end user's
  // own APIs must name that end user.
  if (input.idempotencyKey !== undefined && input.endUserTokens && Object.keys(input.endUserTokens).length > 0 && input.endUserId === undefined) {
    throw new WorkspaceTurnError('VALIDATION_FAILED', 'idempotency_key with end_user_tokens needs end_user_id, so a repeat is only ever replayed to the same end user');
  }
  if (input.displayText !== undefined && (!input.displayText.trim() || input.displayText.length > MAX_DISPLAY_TEXT_CHARS)) {
    throw new WorkspaceTurnError('VALIDATION_FAILED', `display_text must be 1 to ${MAX_DISPLAY_TEXT_CHARS} characters`);
  }
  return message;
}

/**
 * The end user's message an earlier attempt saved, when it is still in the
 * conversation.
 * @param messages - The conversation's messages, oldest first.
 * @param userMessageId - The id the keyed row kept, or null.
 */
function savedUserMessageOf<T extends { id: number; role: string }>(messages: T[], userMessageId: number | null): T | null {
  if (userMessageId === null) {
    return null;
  }
  return messages.find(m => m.id === userMessageId && m.role === 'user') ?? null;
}

/**
 * One turn: route (or address), run, persist. {@link askWorkspace} without the key.
 * @param input - The turn.
 * @param message - The message, checked and trimmed.
 * @param deps - The model and the budget check.
 * @param keyed - The `idempotency_key` row this call holds, or null when none was sent.
 */
async function runWorkspaceTurn(input: AskWorkspaceInput, message: string, deps: WorkspaceTurnDeps, keyed: KeyedTurn | null): Promise<AskWorkspaceResult> {
  const { orgId, actorId } = input;
  const [agents, lead] = await Promise.all([listAgents(orgId), getWorkspaceLead(orgId)]);
  const activeSlugs = agents.filter(a => a.active === 'true').map(a => a.slug);

  // The conversation first: continuing one fixes the agent. A rerun of a
  // keyed ask continues the conversation its first attempt opened.
  const continuedId = keyed?.conversationId ?? input.conversationId;
  let conversation: Awaited<ReturnType<typeof getConversation>> | undefined;
  if (continuedId !== undefined) {
    conversation = await getConversation({ orgId, id: continuedId });
    if (!conversation || !(await endUserMayContinue(orgId, conversation, input.endUserId))) {
      if (conversation) {
        // The caller hears the same words as for a missing conversation, so this
        // line is the only place a refused end user shows. `namedEndUser` false
        // means the app sent no end_user_id (likely a bug in the app); true
        // means a different one. Ids only, never the end user's id.
        console.warn('ask_workspace: refused a conversation held to another end user', { orgId, conversationId: conversation.id, namedEndUser: input.endUserId !== undefined });
      }
      throw new WorkspaceTurnError('CONVERSATION_NOT_FOUND', `No conversation ${continuedId} in this workspace.`);
    }
  }

  let routing: RoutingDecision | null = null;
  let agentSlug: string;
  if (conversation) {
    agentSlug = conversation.agentSlug;
  } else if (input.agentSlug?.trim()) {
    agentSlug = input.agentSlug.trim();
  } else {
    routing = await routeFirstTurn({ orgId, agents: agents.map(routableFromRow), message, leadSlug: lead.leadAgentSlug, surface: 'mcp' });
    if (!routing) {
      throw new WorkspaceTurnError('NO_AGENTS', 'This workspace has no active agent to answer. Author one and apply the workspace.');
    }
    agentSlug = routing.chosen;
  }

  const agent = agents.find(a => a.slug === agentSlug);
  if (!agent) {
    throw new WorkspaceTurnError('AGENT_NOT_FOUND', `No agent "${agentSlug}" in this workspace. Available: ${activeSlugs.length ? activeSlugs.join(', ') : 'none'}.`, { available: activeSlugs });
  }
  if (agent.active !== 'true') {
    throw new WorkspaceTurnError('AGENT_INACTIVE', `Agent "${agentSlug}" is inactive; set active: true in its manifest and apply the workspace to talk to it.`, { available: activeSlugs });
  }

  // A token goes only where the caller named it, so a slug that would not take
  // it is refused now, before a conversation is made or the agent runs.
  const endUserTokens = input.endUserTokens && Object.keys(input.endUserTokens).length > 0 && (input.surface ?? 'mcp') === 'mcp'
    ? input.endUserTokens
    : undefined;
  // A token has no membership, so a restricted source drops out for it — the
  // conservative reading of the same ACL a member's chat applies.
  const allowedSourceSlugs = await allowedSourceSlugsForUser(orgId, actorId);
  if (endUserTokens) {
    await checkEndUserTokenSources({ orgId, agentSlug, connectorSources: agent.connectorSources ?? [], allowedSourceSlugs, slugs: Object.keys(endUserTokens) });
  }

  const budget = await deps.preflight({ orgId, agentSlug });
  if (!budget.ok) {
    throw new WorkspaceTurnError('BUDGET_EXCEEDED', `Agent "${agentSlug}" is over its ${budget.reason} budget for the period (${budget.current}/${budget.limit}). Raise the cap on /dashboard/agents/${agentSlug} or wait for the next period.`);
  }

  if (!conversation) {
    // A caller that names the thread chose those words; they are kept.
    const named = input.title?.trim() || undefined;
    conversation = await createConversation({
      orgId,
      agentSlug,
      createdBy: actorId,
      initialTitle: named,
      ...(named ? { titleSource: 'person' as const } : {}),
      surface: input.surface ?? 'mcp',
      ...(input.parentConversationId !== undefined ? { parentConversationId: input.parentConversationId } : {}),
      ...(input.endUserId !== undefined ? { endUserId: input.endUserId } : {}),
    });
    if (keyed) {
      // Kept before the message is written, so a rerun after a crash between
      // the two reuses this conversation rather than opening another.
      await recordAskProgress(keyed.hold, { conversationId: conversation.id }, new Date());
    }
  }
  const conversationId = conversation.id;
  const modelPrefs = readModelPrefs(conversation);

  const [timeZone, workspace] = await Promise.all([
    workspaceTimeZone(orgId),
    workspaceAddressById(orgId),
  ]);

  // History BEFORE the new message, so the model does not see it twice. The
  // log keeps the message as typed, with the routing decision beside it.
  // Each of the agent's replayed turns carries what it ran (services/chat/historyTools.ts).
  // A rerun of a keyed ask answers the message its first attempt saved, so
  // that row is left out of the history (the model gets it as the message)
  // and no second row is written. Anything said after it stays in, so a rerun
  // that comes after a newer exchange is not answered blind to it.
  const messages = await listMessages({ orgId, conversationId });
  const savedUserMessage = savedUserMessageOf(messages, keyed?.userMessageId ?? null);
  const history = toHistoryTurns(savedUserMessage ? messages.filter(m => m.id !== savedUserMessage.id) : messages, { timeZone });
  const userMessage = savedUserMessage ?? await appendMessage({
    orgId,
    conversationId,
    role: 'user',
    content: message,
    userId: actorId,
    ...(routing ? { routing } : {}),
    ...(input.displayText !== undefined ? { displayContent: input.displayText.trim() } : {}),
    // The app's id for this send, so its history can match the copy it drew while sending (`external_id`).
    ...(keyed ? { externalId: input.idempotencyKey?.trim() } : {}),
  });
  if (keyed && !savedUserMessage) {
    await recordAskProgress(keyed.hold, { conversationId, userMessageId: userMessage.id }, new Date());
  }

  const collector = new RunCollector();
  const filed: FiledRun[] = [];
  const pending: Promise<void>[] = [];
  // The cards an end user may tap: their ids, and the checks that decide each one.
  // Only a caller app over MCP that asked for them (`end_user_cards`) has end
  // users to hand a card to; every other turn, a person's own assistant
  // (`surface: 'assistant'`) included, keeps filing every card as before.
  const endUserCardsOn = input.endUserCards === true && (input.surface ?? 'mcp') === 'mcp';
  const cardIds = new Set<string>();
  const cardVerdicts: Promise<void>[] = [];
  // Set the moment the time limit cuts the reply short. The caller has its
  // answer by then and the stored message is written once, so a card the agent
  // recommends after this point has nobody to be handed to: it is filed to
  // Review, as it was before end user cards existed, and the continuation waits
  // on that filing.
  const replyCut = { happened: false };
  let traceId: string | null = null;
  const record = (event: AgentEvent): void => {
    switch (event.type) {
      case 'response_delta':
        collector.onTextDelta(event.delta);
        break;
      case 'passage_end':
        collector.onPassageEnd(event.then);
        break;
      case 'tool_start':
        collector.onToolStart(event.tool, event.input);
        break;
      case 'tool_end':
        collector.onToolEnd(event.tool, event.output);
        break;
      case 'tool_error':
        collector.onToolError(event.tool, event.message);
        break;
      case 'documents':
        collector.onDocuments(event.documents as CollectedDoc[]);
        break;
      case 'trace_node':
        collector.onTraceNode(event as unknown as Record<string, unknown>);
        break;
      case 'artifact':
        if (!event.pending) {
          collector.onArtifact(event.artifact.id);
        }
        break;
      case 'recommended_action': {
        // A CARD AN END USER TAPS (`services/chat/workspaceCards.ts`): written onto
        // the message with an id the caller taps by, and NOT filed — it runs on the
        // tap, as the caller's user, not now as the agent. Whether it is shown is
        // settled below, before the turn is stored. After the time limit has cut
        // the reply (`replyCut`) there is no reply left to attach it to, so it
        // falls through to the Review filing below.
        const offered = event.recommendation;
        if (endUserCardsOn && !replyCut.happened && offered.actionId && cardRunnableOf(getAction(offered.actionId))) {
          const id = newCardId();
          cardIds.add(id);
          collector.onCard({ id, endUser: true, label: offered.label, actionId: offered.actionId, input: offered.input, ...(offered.rationale ? { rationale: offered.rationale } : {}), ...(typeof offered.confidence === 'number' ? { confidence: offered.confidence } : {}), ...(offered.draft ? { draft: offered.draft } : {}) });
          cardVerdicts.push(settleCardVerdict(orgId, collector, offered));
          break;
        }
        // The card goes on the ledger here too (backlog 025): an MCP turn's
        // cards used to live nowhere — the person opening the conversation in
        // the app after asking from Claude saw none of them.
        collector.onCard({ label: event.recommendation.label, actionId: event.recommendation.actionId, input: event.recommendation.input, runId: event.recommendation.runId });
        // A card only an end user's tap can run (`cardRunnable.tapOnly`) is not
        // filed here: `proposeAction` refuses it with no tap behind it, and the
        // filing below swallows a refusal. It stays on the ledger as unfiled,
        // with the reason, so whoever opens the conversation sees why.
        if (event.recommendation.actionId && cardRunnableOf(getAction(event.recommendation.actionId))?.tapOnly) {
          collector.onCardUnfiled(event.recommendation.label, event.recommendation.actionId, TAP_ONLY_UNFILED_REASON);
          break;
        }
        // Under `act-within-bounds` the web route files each card as it
        // arrives; a caller with no card to tap needs the same.
        // Always, not only under `act-within-bounds` (red team, 2026-09-26):
        // over MCP the PM said "the build card is up" and nothing was filed,
        // so the caller had nothing to approve. Filing is not executing — the
        // trust ladder still decides whether each one runs or waits.
        if (event.recommendation.runId === undefined && event.recommendation.actionId) {
          pending.push(autoProposeRecommendationDetailed({ orgId, userId: actorId, rec: event.recommendation }).then((done) => {
            if (done !== null) {
              filed.push({ runId: done.runId, tool: 'recommend_action', outcome: null });
              collector.onCardFiled(event.recommendation.label, event.recommendation.actionId, done.runId, { state: done.status === 'done' ? 'decided' : 'filed', ref: done.ref });
            }
          }));
        }
        break;
      }
      case 'done':
        traceId = event.traceId ?? null;
        break;
      default: {
        const progress = event as unknown as ToolProgress;
        if (progress.type === 'tool_progress' && FILING_TOOLS.has(progress.tool) && typeof progress.meta?.runId === 'number') {
          filed.push({ runId: progress.meta.runId, tool: progress.tool, outcome: typeof progress.meta.outcome === 'string' ? progress.meta.outcome : null });
        }
      }
    }
  };
  const onEvent = (event: AgentEvent): void => {
    record(event);
    input.onEvent?.(event);
  };

  // What this turn spent is the workspace's, counted on its own conversation
  // (`budget/runCost.ts`): a scope of its own, so a caller's turn this runs
  // inside — the assistant's — does not count it as its own as well.
  const spent: { scope: RunCostScope | null } = { scope: null };
  const run = withRunCost({ conversationId }, (scope) => {
    spent.scope = scope;
    return deps.runAgent({
      orgId,
      agentSlug,
      message: `${message}${input.note ?? surfaceNote(actorId, endUserCardsOn)}`,
      userId: actorId,
      allowedSourceSlugs,
      conversationId,
      ...(endUserCardsOn ? { endUserCards: true } : {}),
      ...(endUserTokens ? { endUserTokens } : {}),
      conversationHistory: history,
      timeZone,
      modelPrefs,
      onEvent,
    });
  });

  const limit = input.timeLimitMs ?? turnTimeLimitMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => cutReply(replyCut, resolve), limit);
  });
  let outcome: 'timeout' | Awaited<ReturnType<typeof runAgentDeep>>;
  try {
    outcome = await Promise.race([run, timeout]);
  } catch (error) {
    clearTimeout(timer);
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorkspaceTurnError('AGENT_FAILED', `Agent "${agentSlug}" did not finish the turn: ${reason}`);
  }
  clearTimeout(timer);

  const url = workspace
    ? workspaceUrl(workspace.slug, `/dashboard/chat/${conversationId}`, { absolute: true, accountSlug: workspace.accountSlug })
    : `${appBaseUrl()}/dashboard/chat/${conversationId}`;
  const base = { agentSlug, agentName: agent.name, routing, conversationId, url, userMessageId: userMessage.id, userMessageCreatedAt: userMessage.createdAt.toISOString() };

  if (outcome === 'timeout') {
    await Promise.allSettled(cardVerdicts);
    const partial = collector.finalise();
    const seconds = Math.round(limit / 1000);
    const cutNote = `_(cut off at the ${seconds}-second limit for this surface; the rest of the answer lands in this conversation when the turn finishes.)_`;
    // `truncated`, not failed: the turn is still running and the rest lands in
    // this conversation as a `continued` row. Both halves are replayed to the
    // model, because between them they are one whole answer (#114).
    const turn = await appendMessage({ orgId, conversationId, role: 'assistant', content: partial.text ? `${partial.text}\n\n${cutNote}` : cutNote, runs: partial.runs, documents: partial.documents, trace: partial.trace, status: 'truncated', statusReason: `cut off at the ${seconds}-second limit for this surface`, agentSlug });
    void run
      .then(async (result) => {
        await Promise.allSettled(pending);
        const full = collector.finalise().text || result.response;
        const rest = full.startsWith(partial.text) ? full.slice(partial.text.length).trim() : full.trim();
        if (rest) {
          // Caught here rather than below: a write that fails is not the turn
          // failing, and saying "the turn failed after the cut" about a
          // deleted conversation would send someone looking at the agent.
          await appendMessage({ orgId, conversationId, role: 'assistant', content: rest, status: 'continued', agentSlug }).catch((error: unknown) => {
            console.warn('ask_workspace: the rest of the answer could not be written down', { conversationId }, error);
          });
        }
      })
      .catch(async (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        // The half already shown stays `truncated` and stays in history; this
        // row says the rest never came, and is kept out of history because
        // there is no answer in it to replay.
        await appendMessage({ orgId, conversationId, role: 'assistant', content: `_(the turn failed after the cut: ${reason})_`, status: 'failed', statusReason: reason, agentSlug }).catch((error: unknown) => {
          console.warn('ask_workspace: could not write the turn-failed-after-the-cut row', { conversationId }, error);
        });
      });
    return { ...base, reply: partial.text, truncated: true, turnId: turn.id, createdAt: turn.createdAt.toISOString(), traceId, actions: await actionsFor(orgId, workspace, filed), ...(endUserCardsOn ? { cards: workspaceCardsOf(partial.runs, cardIds) } : {}) };
  }

  await Promise.allSettled([...pending, ...cardVerdicts]);
  const { text, runs, documents, trace } = collector.finalise();
  const reply = text || outcome.response;
  // A TURN THAT DID WORK AND NEVER ANSWERED IS NOT COMPLETE.
  //
  // Nothing threw and nothing was cut off, so this used to be stored as
  // `complete`: an empty answer under a spinner that stopped, with no notice
  // and no reason, and the person's only move is to ask again. It is not
  // rare — a reviewer that had already read the record it was asked to grade
  // ended four turns running on the word "Reading".
  // A turn that handed its end user a card to tap DID answer: the turn ends at
  // that card (`agents/handOff.ts`), so a one-line lead-in above it is the
  // whole reply — the web route's rule for a turn that put a card up. Only a
  // card the caller is handed counts; one judged unfiled shows nobody a button.
  const stalled = workspaceCardsOf(runs, cardIds).length === 0 && stoppedShort({ text: reply, toolCalls: trace.length });
  const turn = await appendMessage({
    orgId,
    conversationId,
    role: 'assistant',
    content: reply,
    runs,
    documents,
    trace,
    status: stalled ? 'stalled' : 'complete',
    ...(stalled ? { statusReason: `the turn ran ${trace.length} step${trace.length === 1 ? '' : 's'} and ended without answering` } : {}),
    agentSlug,
    ...(spent.scope ? { cost: { tokens: spent.scope.tokens, microCents: spent.scope.microCents } } : {}),
  });
  if (!stalled && reply.trim()) {
    scheduleConversationTitle({ orgId, conversationId });
  }
  return { ...base, reply, truncated: false, turnId: turn.id, createdAt: turn.createdAt.toISOString(), traceId: outcome.traceId || traceId, actions: await actionsFor(orgId, workspace, filed), ...(endUserCardsOn ? { cards: workspaceCardsOf(runs, cardIds) } : {}) };
}

/**
 * The time limit has cut the reply short: remember it, so a card the agent puts
 * up after this point is filed to Review (no reply is left to carry it), and
 * let the race resolve as `timeout`.
 * @param replyCut - The turn's flag; `happened` is read when a card arrives.
 * @param replyCut.happened - Set to true here.
 * @param resolve - Resolves the turn's time-limit promise.
 */
function cutReply(replyCut: { happened: boolean }, resolve: (outcome: 'timeout') => void): void {
  replyCut.happened = true;
  resolve('timeout');
}

/**
 * The reason stored on a card whose check threw. Fixed text: a later tap hands
 * the stored reason to the calling app, and the thrown error's own message is
 * internal. The detail stays in the server log.
 */
const CARD_CHECK_FAILED_REASON = 'it could not be checked';

/**
 * Settle one end-user card on the collector: a card the workspace has turned
 * off, or whose input carries the reserved caller key, is marked unfiled (and
 * never returned); one whose input is not whole becomes "Draft needed". A check
 * that cannot be made leaves the card unfiled too: a card nobody could verify is
 * not put in front of a user.
 * @param orgId - The workspace.
 * @param collector - The turn's collector, which holds the card.
 * @param offered - The recommendation the card was written from.
 */
async function settleCardVerdict(orgId: string, collector: RunCollector, offered: Extract<AgentEvent, { type: 'recommended_action' }>['recommendation']): Promise<void> {
  try {
    const verdict = await judgeCard(orgId, { actionId: offered.actionId, label: offered.label, input: offered.input, ...(offered.draft ? { draft: offered.draft } : {}) });
    if (verdict.kind === 'refused') {
      collector.onCardUnfiled(offered.label, offered.actionId, verdict.why);
    } else if (verdict.kind === 'card' && verdict.draft) {
      collector.onCardDraft(offered.label, offered.actionId, verdict.draft);
    }
  } catch (error) {
    console.warn('ask_workspace: a card could not be checked and was not put up', { actionId: offered.actionId }, error);
    collector.onCardUnfiled(offered.label, offered.actionId, CARD_CHECK_FAILED_REASON);
  }
}

/**
 * Read back the runs the turn filed, in the state they are in now — a
 * reversible write above the bar may already be `done`. Org-scoped like
 * every other read.
 * @param orgId - Tenant.
 * @param workspace - For the links; null leaves them null.
 * @param filed - What the events named, in order.
 */
async function actionsFor(orgId: string, workspace: WorkspaceAddress | null, filed: FiledRun[]): Promise<TurnAction[]> {
  const byId = new Map<number, FiledRun>();
  for (const f of filed) {
    if (!byId.has(f.runId)) {
      byId.set(f.runId, f);
    }
  }
  if (byId.size === 0) {
    return [];
  }
  // By now the reply is saved and paid for. A read that fails here is logged
  // and answers no actions, rather than failing a turn that answered: a
  // failure would mark a keyed ask failed, and its retry would run and charge
  // the whole turn again.
  let rows: Array<{ id: number; actionId: string; status: string; result: Record<string, unknown> | null }>;
  try {
    rows = await db
      .select({ id: actionRunSchema.id, actionId: actionRunSchema.actionId, status: actionRunSchema.status, result: actionRunSchema.result })
      .from(actionRunSchema)
      .where(and(eq(actionRunSchema.orgId, orgId), inArray(actionRunSchema.id, [...byId.keys()])));
  } catch (error) {
    console.warn('ask_workspace: could not read back the runs the turn filed; answering without them', { orgId, runIds: [...byId.keys()] }, error);
    return [];
  }
  const rowById = new Map(rows.map(r => [r.id, r]));
  return [...byId.values()].flatMap((f) => {
    const row = rowById.get(f.runId);
    if (!row) {
      return [];
    }
    const askId = typeof row.result?.askId === 'number' ? row.result.askId : null;
    let url: string | null = null;
    if (workspace) {
      url = askId !== null ? askUrlFor(workspace, askId) : workspaceUrl(workspace.slug, `/dashboard/inbox/proposal-${row.id}`, { absolute: true, accountSlug: workspace.accountSlug });
    }
    return [{ id: row.id, actionId: row.actionId, status: row.status, tool: f.tool, outcome: f.outcome, askId, url }];
  });
}
