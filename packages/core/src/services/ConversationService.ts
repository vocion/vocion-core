/**
 * ConversationService — persistent chat threads (Phase 5).
 *
 * 1:1 port of rev-ai's server/conversations.py:
 *   - Auto-titled from the first user message.
 *   - Per-agent scoping for the chat sidebar.
 *   - `runs_json` stores `[{type:'text'|'tool', ...}]` breadcrumbs.
 *   - `toHistoryTurns` drops tool entries before replaying to the agent.
 */

import type { CardState } from '@/libs/cards/card';
import type { ConversationTitleSource } from '@/libs/chat/threadTitle';
import type { DbTransaction } from '@/libs/DbTransaction';
import type { HistoryTurn } from '@/services/chat/historyTools';
import type { PageContext } from '@/services/chat/pageContext';
import type { TurnStatus } from '@/services/chat/turnStatus';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { DEFAULT_THREAD_TITLE, firstMessageTitle } from '@/libs/chat/threadTitle';
import { db } from '@/libs/DB';
import { formatDateTime } from '@/libs/time/zone';
import { conversationMessageSchema, conversationSchema } from '@/models/Schema';
import { track } from '@/services/adoption/track';
import { isDroppedFromHistory, isTurnStatus } from '@/services/chat/turnStatus';
import { enqueue } from '@/services/FeedbackWorkerService';

const DEFAULT_TITLE = DEFAULT_THREAD_TITLE;

/**
 * How recommended actions behave in a thread (0094). Neither rung executes
 * anything — the review queue and trust rules still gate every outward step.
 */
export const CONVERSATION_AUTONOMY = ['ask', 'act-within-bounds'] as const;
export type ConversationAutonomy = typeof CONVERSATION_AUTONOMY[number];

export type MessageFeedbackRating = 'up' | 'down';

export type ConversationRun
  = | { type: 'text'; text: string; narration?: true }
    /**
     * One tool step. `state` is persisted so a RELOADED transcript can still
     * tell a step that worked from one that failed — a hydrate that assumed
     * `done` for every stored step turned every failure into a success the
     * moment the page refreshed.
     */
    | { type: 'tool'; name: string; input?: Record<string, unknown>; output?: string; state?: 'pending' | 'done' | 'error' }
    /**
     * A card the turn put up (a `recommended_action`): what it offered and
     * the payload it carried. Persisted so the NEXT turn can be told which
     * card it is being asked to approve — "approve filing it" bound to a
     * lookup result three times on 2026-09-24 because the card lived only
     * in the browser.
     *
     * `endUser` marks a card minted for the end user of a calling app on an
     * `ask_workspace` turn that asked for them (`end_user_cards`); only such a
     * card can be run by `run_workspace_card`. Additive and optional: it lives
     * in `runs_json`, so older rows simply lack it.
     *
     * `confidence` is the agent's own 0-1 confidence in an end-user card, kept so a
     * later tap proposes it with the confidence the agent wrote (the autonomy
     * ladder reads it); absent when the agent gave none.
     *
     * `tappedBy` is the calling app's id for the end user whose tap first reached
     * the card (`run_workspace_card`). A later tap by a different id is refused, so
     * one end user's card can never be re-proposed under another's identity.
     */
    | { type: 'card'; id?: string; kind?: string; label: string; actionId: string; actionLabel?: string; input?: Record<string, unknown>; runId?: number; state?: string; reason?: string; rationale?: string; ref?: { type: string; id: number }; body?: string; fields?: Array<{ label: string; value: string; href?: string }>; href?: string; hrefLabel?: string; secondaryHref?: string; secondaryHrefLabel?: string; lastAttempt?: { at: string; reason: string; summary: string }; brand?: string; decision?: { action: string; at: string; by?: string; option?: string }; draft?: { prompt: string; missing: string }; endUser?: true; confidence?: number; tappedBy?: string }
    | { type: 'data_card'; id: string; card: string; data: Record<string, unknown> }
    | { type: 'card_decision'; cardId: string; action: string; runId?: number; label?: string }
    /**
     * What an end user's tap did, on a `tap` row (`services/chat/tapMessage.ts`):
     * the action, the card when there was one, the run it made or ran, the
     * run's status, and how the tap went (`created` or `refreshed`).
     * `retryable` is the run's own word on whether a failed one may be tapped again.
     */
    | { type: 'tap'; actionId: string; cardId?: string; runId: number; status: string; outcome: string; retryable?: boolean }
    /** A Decision this turn put in front of the person (`libs/decisions/decision.ts`), by id. */
    | { type: 'decision'; id: number; question: string; state?: string }
    /**
     * The person's answer to a Decision — on the row that carries it: a
     * `decision` row for a card's keys or click (nothing was typed), or the
     * `user` row whose words the composer's model read as the answer.
     */
    | { type: 'decision_answer'; id: number; question: string; answer: import('@/libs/decisions/decision').DecisionAnswer; line: string; via?: string }
    /** Something done inside the trust bar, said once, with Undo only where the kind has one. */
    | { type: 'receipt'; receipt: import('@/libs/decisions/receipt').DoneReceipt }
    /** Up to three follow-ups under the answer (`libs/chat/suggestions.ts`): pills that send the next message. */
    | { type: 'suggestions'; items: import('@/libs/chat/suggestions').Suggestion[] }
    /** A brief read aloud, played under the message (docs/guides/listen-to-your-brief.md). */
    | { type: 'audio'; ref: { type: 'briefing'; id: number } };

/** One persisted node of the turn's activity trace (the UI's TraceNode shape). */
export type ConversationTraceNode = {
  id: string;
  parentId?: string;
  actor: { id: string; kind: string; name: string };
  kind: string;
  status: string;
  label: string;
  detail?: string;
  tool?: string;
  args?: string;
  resultDetail?: string;
  text?: string;
  result?: string;
  /** Both tenses of the step's name, when a labeler supplied them. */
  labels?: { running: string; done: string };
  confidence?: number;
  citations?: Array<{ sourceType: string; title: string; link?: string; snippet?: string; actorId: string }>;
  /** How many text runs had started when this step began — its place between the passages. */
  anchor?: number;
};

/* ------------------------------------------------------------------ */
/* CRUD                                                                */
/* ------------------------------------------------------------------ */

export async function createConversation(opts: {
  orgId: string;
  agentSlug: string;
  initialTitle?: string;
  createdBy?: string;
  /** The record this conversation is scoped to (CRM mirror ref), when opened from a dock. */
  scopeRef?: string;
  /** Where the first turn was asked from — persisted once (R4). */
  context?: PageContext | null;
  /**
   * Who wrote `initialTitle`. Default `auto`: the generator may replace it
   * after the first reply. Pass `person` when somebody chose the words (an
   * email subject, a caller naming the thread) so it is kept.
   */
  titleSource?: ConversationTitleSource;
  /** Where it started (`'app'` when omitted): `'slack'`, `'email'`, `'mcp'`, `'assistant'`. */
  surface?: string;
  /** The conversation a person's assistant asked this one from (`ask_workspace`). */
  parentConversationId?: number;
  /** The calling app's id for the end user it belongs to (`ask_workspace`'s `end_user_id`). */
  endUserId?: string;
}) {
  const title = (opts.initialTitle ?? DEFAULT_TITLE).trim() || DEFAULT_TITLE;
  const [row] = await db
    .insert(conversationSchema)
    .values({
      orgId: opts.orgId,
      agentSlug: opts.agentSlug,
      title,
      titleSource: opts.titleSource ?? 'auto',
      createdBy: opts.createdBy ?? null,
      scopeRef: opts.scopeRef ?? null,
      contextJson: opts.context ?? null,
      ...(opts.surface ? { surface: opts.surface } : {}),
      ...(opts.parentConversationId !== undefined ? { parentConversationId: opts.parentConversationId } : {}),
      ...(opts.endUserId !== undefined ? { endUserId: opts.endUserId } : {}),
    })
    .returning();
  if (opts.createdBy) {
    void track({ orgId: opts.orgId, userId: opts.createdBy }, 'chat.conversation_created', {
      agentSlug: opts.agentSlug,
      resource: ['conversation', row!.id],
    });
  }
  return row!;
}

/**
 * Record where a conversation started, once: the first turn's page context.
 * A no-op when the row already has one, so a later turn from another page
 * never overwrites the origin.
 * @param opts
 * @param opts.orgId
 * @param opts.id
 * @param opts.context
 */
export async function setConversationContextIfEmpty(opts: { orgId: string; id: number; context: PageContext }): Promise<void> {
  await db
    .update(conversationSchema)
    .set({ contextJson: opts.context })
    .where(and(eq(conversationSchema.orgId, opts.orgId), eq(conversationSchema.id, opts.id), isNull(conversationSchema.contextJson)));
}

/**
 * The condition that keeps a personal workspace's conversations with its
 * owner: true unless the conversation's workspace is personal and `viewerId`
 * is not the person it belongs to.
 *
 * The request's `orgId` already comes from a resolver that refuses another
 * person's personal workspace, so this is the second wall, not the first: it
 * holds when an `orgId` arrives some other way (a link, a header, a
 * cross-workspace read) without trusting how it got there. One `NOT EXISTS`
 * in the same query, so a refused conversation is simply not found.
 * @param viewerId - The person reading.
 */
function visibleToViewer(viewerId: string) {
  return sql`not exists (
    select 1 from "project" p
     where p."id" = ${conversationSchema.orgId}
       and p."kind" = 'personal'
       and p."owner_user_id" is distinct from ${viewerId}
  )`;
}

/**
 * Conversations in a workspace, most recently active first.
 * @param opts - What to list.
 * @param opts.orgId - The workspace.
 * @param opts.agentSlug - Only threads with this agent.
 * @param opts.limit - At most this many (default 50).
 * @param opts.viewerId - The person listing. When given, a personal
 *  workspace's conversations list for its owner only. Pass it from every path
 *  a person reads through; system callers (jobs, the worker) omit it.
 */
export async function listConversations(opts: {
  orgId: string;
  agentSlug?: string;
  limit?: number;
  viewerId?: string;
}) {
  const limit = opts.limit ?? 50;
  return db
    .select()
    .from(conversationSchema)
    .where(and(
      eq(conversationSchema.orgId, opts.orgId),
      opts.agentSlug ? eq(conversationSchema.agentSlug, opts.agentSlug) : undefined,
      opts.viewerId ? visibleToViewer(opts.viewerId) : undefined,
    ))
    .orderBy(desc(conversationSchema.updatedAt))
    .limit(limit);
}

/**
 * The current user's most recent conversation for a record — what the dock
 * resumes on reopen. Scoped conversations are per user and never visible
 * between users (agent-chat-surface.md §8.6), so `createdBy` is part of the
 * key, not a display detail.
 * @param opts - Lookup key.
 * @param opts.orgId - Tenant.
 * @param opts.scopeRef - The record's CRM mirror ref.
 * @param opts.createdBy - The requesting user; scoped threads are theirs alone.
 */
export async function latestConversationForScope(opts: {
  orgId: string;
  scopeRef: string;
  createdBy: string;
}) {
  const [row] = await db
    .select()
    .from(conversationSchema)
    .where(and(
      eq(conversationSchema.orgId, opts.orgId),
      eq(conversationSchema.scopeRef, opts.scopeRef),
      eq(conversationSchema.createdBy, opts.createdBy),
    ))
    .orderBy(desc(conversationSchema.updatedAt))
    .limit(1);
  return row ?? null;
}

/**
 * One conversation, or null — for a conversation in another workspace, and,
 * when `viewerId` is given, for one in a personal workspace that is not the
 * viewer's. Callers turn null into a 404, so "not yours" and "no such thread"
 * are one answer.
 * @param opts - What to read.
 * @param opts.orgId - The workspace the conversation must be in.
 * @param opts.id - The conversation.
 * @param opts.viewerId - The person reading. Pass it from every path a person
 *  reads through; system callers (jobs, the worker) omit it.
 */
export async function getConversation(opts: { orgId: string; id: number; viewerId?: string }) {
  const [row] = await db
    .select()
    .from(conversationSchema)
    .where(and(
      eq(conversationSchema.orgId, opts.orgId),
      eq(conversationSchema.id, opts.id),
      opts.viewerId ? visibleToViewer(opts.viewerId) : undefined,
    ));
  return row ?? null;
}

/**
 * The longest end user id a calling app may send, the same 200 characters a
 * tap's `caller.id` may have (`CardCallerSchema`), since the app sends one id
 * as both. `ask_workspace`'s `end_user_id` and the end-user history routes
 * (`GET /api/v1/conversations?endUserId=`) read it, so those two cannot drift;
 * `CardCallerSchema` writes its own 200, so change it with this.
 */
export const MAX_END_USER_ID_CHARS = 200;

/**
 * Hold a conversation to one end user of the calling app, the person
 * `ask_workspace`'s `end_user_id` names (`conversation.end_user_id`). The first
 * id named on a conversation is kept, and every later one must match it. Taps
 * read the same column through {@link conversationAllowsCaller}.
 *
 * The claim is one conditional update (`end_user_id IS NULL`), never a read
 * followed by a write: two first asks with different ids racing on the same
 * unclaimed conversation cannot both win, and the one that loses reads the
 * winner's id back and is refused.
 * @param opts - The claim.
 * @param opts.orgId - The workspace the conversation must be in.
 * @param opts.id - The conversation.
 * @param opts.endUserId - The calling app's id for the end user asking now.
 * @returns True when the conversation belongs to this end user (now, or
 *   already). False when it belongs to another end user or is not in this
 *   workspace; callers answer that as not found.
 */
export async function claimConversationForEndUser(opts: { orgId: string; id: number; endUserId: string }): Promise<boolean> {
  const claimed = await db
    .update(conversationSchema)
    .set({ endUserId: opts.endUserId })
    .where(and(
      eq(conversationSchema.orgId, opts.orgId),
      eq(conversationSchema.id, opts.id),
      isNull(conversationSchema.endUserId),
    ))
    .returning({ id: conversationSchema.id });
  if (claimed.length > 0) {
    return true;
  }
  const [held] = await db
    .select({ endUserId: conversationSchema.endUserId })
    .from(conversationSchema)
    .where(and(eq(conversationSchema.orgId, opts.orgId), eq(conversationSchema.id, opts.id)));
  return held?.endUserId === opts.endUserId;
}

/**
 * Whether a tap by this caller may act on the conversation. A conversation
 * held to an end user (`end_user_id`) answers only to that end user's id; one
 * no end user holds is left as it always was, open to any caller of the token
 * that may reach it. A tap never claims a conversation: only an ask does
 * ({@link claimConversationForEndUser}).
 *
 * The caller arrives unchecked (its own rules run later, as CALLER_INVALID),
 * so its id is read here the way `CardCallerSchema` reads it, trimmed. A held
 * conversation refuses a caller with no readable id: it cannot be the holder.
 * @param conversation - The conversation as read.
 * @param conversation.endUserId - Who holds it, or null.
 * @param caller - The tapping caller, `{ id, name, email? }` from the calling app.
 */
export function conversationAllowsCaller(conversation: { endUserId: string | null }, caller: unknown): boolean {
  if (conversation.endUserId === null) {
    return true;
  }
  const id = caller !== null && typeof caller === 'object' && 'id' in caller ? caller.id : undefined;
  return typeof id === 'string' && id.trim() === conversation.endUserId;
}

/**
 * The agent a thread is with: whoever wrote its last reply (so a turn another
 * agent answered — a hand-off — moves the thread), else the agent the thread
 * was opened with. Null while the thread has no reply yet: its first turn is
 * the router's to route (`followUpDecision`).
 * @param opts - The org and the conversation.
 * @param opts.orgId - The workspace.
 * @param opts.id - The conversation.
 */
export async function threadAgentOf(opts: { orgId: string; id: number }): Promise<string | null> {
  const conv = await getConversation(opts);
  if (!conv) {
    return null;
  }
  const [last] = await db
    .select({ agentSlug: conversationMessageSchema.agentSlug })
    .from(conversationMessageSchema)
    .where(and(eq(conversationMessageSchema.conversationId, conv.id), eq(conversationMessageSchema.role, 'assistant')))
    .orderBy(desc(conversationMessageSchema.id))
    .limit(1);
  if (!last) {
    return null;
  }
  return last.agentSlug ?? conv.agentSlug ?? null;
}

export async function deleteConversation(opts: { orgId: string; id: number }) {
  await db
    .delete(conversationSchema)
    .where(and(eq(conversationSchema.orgId, opts.orgId), eq(conversationSchema.id, opts.id)));
}

/** The longest title a person can give a thread; longer is cut, not refused. */
export const MAX_TITLE_LENGTH = 120;

/**
 * A person names a thread. Marks the title `person`, so the generator never
 * replaces it afterwards. Org-scoped: another workspace's id updates nothing
 * and returns null.
 * @param opts
 * @param opts.orgId - Tenant; the row must belong to it.
 * @param opts.id - The conversation.
 * @param opts.title - The new name; whitespace collapsed, cut to `MAX_TITLE_LENGTH`.
 */
export async function renameConversation(opts: { orgId: string; id: number; title: string }) {
  const title = opts.title.split(/\s+/).filter(Boolean).join(' ').slice(0, MAX_TITLE_LENGTH).trim();
  if (!title) {
    throw new Error('title must not be empty');
  }
  const [row] = await db
    .update(conversationSchema)
    .set({ title, titleSource: 'person' })
    .where(and(eq(conversationSchema.orgId, opts.orgId), eq(conversationSchema.id, opts.id)))
    .returning();
  return row ?? null;
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

export async function listMessages(opts: { orgId: string; conversationId: number }) {
  const conv = await getConversation({ orgId: opts.orgId, id: opts.conversationId });
  if (!conv) {
    return [];
  }
  return db
    .select()
    .from(conversationMessageSchema)
    .where(eq(conversationMessageSchema.conversationId, opts.conversationId))
    .orderBy(asc(conversationMessageSchema.id));
}

/**
 * The status to actually store, guarding the column against a word no reader knows.
 *
 * Every agent turn written from here on carries a status, so that reading one
 * is the same question every time instead of "is this NULL because the turn
 * finished, or because whoever wrote it forgot?". A caller that says nothing
 * means the ordinary case, `complete` — the statuses that matter are the ones
 * somebody chose deliberately.
 *
 * A person's own message gets NULL, because status describes how an agent's
 * turn ended and a person's message does not end: they pressed enter and it
 * was said. NULL also remains on every row written before this vocabulary
 * existed, and every reader treats it as an ordinary finished turn, which is
 * what those rows almost always were.
 *
 * A word outside the vocabulary is stored as `complete` with a warning naming
 * it, because a typo would otherwise be wrong quietly and forever — and the
 * row is still written either way, since the person's answer matters more than
 * the label on it.
 * @param status - What the caller asked for.
 * @param role - Who the message is from; only an assistant turn takes a status.
 * @returns The status to write into the column.
 */
function storableStatus(status: TurnStatus | null | undefined, role: 'user' | 'assistant' | 'decision' | 'tap'): TurnStatus | null {
  if (role !== 'assistant') {
    return null;
  }
  if (status === null || status === undefined) {
    return 'complete';
  }
  if (!isTurnStatus(status)) {
    console.warn('appendMessage: unknown turn status, storing it as complete', { status });
    return 'complete';
  }
  return status;
}

export async function appendMessage(opts: {
  orgId: string;
  conversationId: number;
  role: 'user' | 'assistant' | 'decision' | 'tap';
  content: string;
  /**
   * What the end user saw in place of `content` (`conversation_message.display_content`),
   * when the calling app sent the model other words than it showed: `ask_workspace` `display_text`.
   */
  displayContent?: string | null;
  /**
   * The calling app's own id for an end-user message (`conversation_message.external_id`):
   * the `ask_workspace` `idempotency_key` on a `user` row, a tap's `external_id` on a `tap` row.
   */
  externalId?: string | null;
  runs?: ConversationRun[] | null;
  /** Cited source documents for an assistant turn — persisted so citations survive reload. */
  documents?: Array<{ document_id: string; semantic_identifier: string; link: string; source_type: string; blurb: string; citationIndex?: number; foundBy?: string }> | null;
  /** The person sending a `user` turn — feeds the adoption stream. */
  userId?: string;
  /** The turn's activity trace, persisted so levels 2 and 3 survive reload. */
  trace?: ConversationTraceNode[] | null;
  /** How the workspace chose this message's agent, when nobody named one (`services/agents/router.ts`). */
  routing?: import('@/services/agents/router').RoutingDecision | null;
  /**
   * How an assistant turn ended (`services/chat/turnStatus.ts`). Omitted means
   * `complete`; a `user` message is stored without one whatever is passed.
   * What it changes: the notice under the turn, and whether the text is
   * replayed to the model on the next turn.
   */
  status?: TurnStatus | null;
  /** Why it ended that way, in the runtime's own words. Only meaningful beside a `status` that owes an explanation. */
  statusReason?: string | null;
  /** Which agent spoke an assistant turn — the slug the runtime ran, so a reloaded transcript attributes the turn truthfully (backlog 009). */
  agentSlug?: string | null;
  /**
   * What an assistant turn's model calls cost (`services/budget/runCost.ts`).
   * Written on the message and added to the conversation's sum in the same
   * pass. Absent means not recorded, which is not zero.
   */
  cost?: { tokens: number; microCents: number } | null;
}) {
  const conv = await getConversation({ orgId: opts.orgId, id: opts.conversationId });
  if (!conv) {
    throw new Error(`conversation ${opts.conversationId} not found`);
  }
  // Auto-title from the first user message if the title is still the default.
  const isFirstUser = conv.messageCount === 0
    && opts.role === 'user'
    && conv.titleSource === 'auto'
    && (conv.title === DEFAULT_TITLE || conv.title === '');
  // Named from what the person saw: a calling app's end user never saw a hidden prompt (`displayContent`).
  const derivedTitle = isFirstUser ? firstMessageTitle(opts.displayContent ?? opts.content) : conv.title;
  const cost = opts.role === 'assistant' && opts.cost ? opts.cost : null;

  const [msg] = await db
    .insert(conversationMessageSchema)
    .values({
      conversationId: opts.conversationId,
      role: opts.role,
      content: opts.content,
      displayContent: opts.displayContent ?? null,
      externalId: opts.externalId ?? null,
      runsJson: opts.runs ?? null,
      documentsJson: opts.documents && opts.documents.length > 0 ? opts.documents : null,
      traceJson: opts.trace && opts.trace.length > 0 ? opts.trace : null,
      routingJson: opts.routing ?? null,
      status: storableStatus(opts.status, opts.role),
      statusReason: opts.statusReason ?? null,
      agentSlug: opts.role === 'assistant' ? opts.agentSlug ?? null : null,
      ...(cost ? { tokens: cost.tokens, microCents: cost.microCents } : {}),
    })
    .returning();

  await db
    .update(conversationSchema)
    .set({
      title: derivedTitle,
      messageCount: sql`${conversationSchema.messageCount} + 1`,
      // The thread's spend is the sum of its turns', counted with the turn.
      ...(cost
        ? {
            tokens: sql`coalesce(${conversationSchema.tokens}, 0) + ${cost.tokens}`,
            microCents: sql`coalesce(${conversationSchema.microCents}, 0) + ${cost.microCents}`,
          }
        : {}),
      // A thread picked up again is open again; the idle sweep ends it anew.
      endedAt: null,
    })
    .where(eq(conversationSchema.id, opts.conversationId));

  if (opts.role === 'user' && opts.userId) {
    void track({ orgId: opts.orgId, userId: opts.userId }, 'chat.message_sent', {
      agentSlug: conv.agentSlug,
      resource: ['conversation_message', msg!.id],
    });
  }

  return msg!;
}

/** One support person's reply on a help desk ticket, as `appendRepReplies` stores it. */
export type TicketRepReply = {
  /** The desk's own id for the reply, like `zendesk-comment-123`; a reply already stored under it is skipped. */
  externalId: string;
  /** What they wrote. */
  text: string;
  /** Their name as the desk shows it to end users, or null when it gave none. */
  authorName: string | null;
  /**
   * When they wrote it, as the desk recorded it; stored as the row's
   * `createdAt`. Left out when the desk gave no time, and the row takes the
   * time it is stored. The row's id still says when it was stored, and the end
   * user's history is listed by id, so a reply stored late shows after newer
   * messages, carrying its own older time. Readers that window messages by
   * `createdAt`, such as the daily usage review (`usageReview/reader.ts`),
   * count it on the day it was written; a day already reviewed does not see it.
   */
  createdAt?: Date;
};

/**
 * Store support people's replies in a conversation as `rep` rows, each once,
 * and say how many were new. The help desk sends the same reply again when a
 * delivery is retried, and a later delivery resends every reply on the ticket,
 * so a reply already stored under its `externalId` is skipped. The
 * conversation row is locked first (`FOR UPDATE`), so two deliveries racing
 * on one ticket cannot both find a reply missing and both store it; the
 * lookup, the inserts and the message count are one transaction.
 *
 * Not `appendMessage`: a `rep` row is never a turn of the agent's, carries no
 * cost or status, never titles the thread, and must be safe to send twice.
 * @param input
 * @param input.orgId - The workspace that owns the conversation.
 * @param input.conversationId - The conversation the ticket was opened from.
 * @param input.replies - The replies, oldest first, as the desk lists them.
 * @returns How many replies were stored by this call; 0 when the conversation is gone.
 */
export async function appendRepReplies(input: { orgId: string; conversationId: number; replies: TicketRepReply[] }): Promise<number> {
  if (input.replies.length === 0) {
    return 0;
  }
  return db.transaction(tx => storeNewRepReplies(tx, input));
}

/**
 * The body of `appendRepReplies`, inside its transaction.
 * @param tx - The transaction.
 * @param input - What `appendRepReplies` took.
 * @param input.orgId
 * @param input.conversationId
 * @param input.replies
 */
async function storeNewRepReplies(tx: DbTransaction, input: { orgId: string; conversationId: number; replies: TicketRepReply[] }): Promise<number> {
  const [conversation] = await tx
    .select({ id: conversationSchema.id })
    .from(conversationSchema)
    .where(and(eq(conversationSchema.id, input.conversationId), eq(conversationSchema.orgId, input.orgId)))
    .for('update');
  if (!conversation) {
    return 0;
  }
  const stored = await tx
    .select({ externalId: conversationMessageSchema.externalId })
    .from(conversationMessageSchema)
    .where(and(
      eq(conversationMessageSchema.conversationId, input.conversationId),
      eq(conversationMessageSchema.role, 'rep'),
      inArray(conversationMessageSchema.externalId, input.replies.map(reply => reply.externalId)),
    ));
  const storedIds = new Set(stored.map(row => row.externalId));
  const fresh = newRepReplies(input.replies, storedIds);
  if (fresh.length === 0) {
    return 0;
  }
  // The insert is the last write before commit: row ids are assigned at INSERT but only become visible at COMMIT,
  // and the end user's history pages with `id > after`, so a later write would hold the commit open after ids exist.
  await tx
    .update(conversationSchema)
    .set({
      messageCount: sql`${conversationSchema.messageCount} + ${fresh.length}`,
      // A thread picked up again is open again, as in `appendMessage`; the idle sweep ends it anew.
      endedAt: null,
    })
    .where(eq(conversationSchema.id, input.conversationId));
  await tx.insert(conversationMessageSchema).values(fresh.map(reply => ({
    conversationId: input.conversationId,
    role: 'rep',
    content: reply.text,
    externalId: reply.externalId,
    authorName: reply.authorName,
    // Undefined leaves the column's default, the time of the insert.
    createdAt: reply.createdAt,
  })));
  return fresh.length;
}

/**
 * The replies not stored yet, each once, in the order given.
 * @param replies - The replies the desk listed.
 * @param storedIds - The `externalId`s already in the conversation.
 */
function newRepReplies(replies: TicketRepReply[], storedIds: Set<string | null>): TicketRepReply[] {
  const fresh: TicketRepReply[] = [];
  const seen = new Set<string>();
  for (const reply of replies) {
    if (storedIds.has(reply.externalId) || seen.has(reply.externalId)) {
      continue;
    }
    seen.add(reply.externalId);
    fresh.push(reply);
  }
  return fresh;
}

/** A person's turn is re-stamped with its time after this long a silence. */
const HISTORY_STAMP_GAP_MS = 6 * 60 * 60 * 1000;

/**
 * Render persisted messages as the turns the agent replays. An agent turn
 * carries its `runs_json` so the loop can replay the tool calls and cards it
 * made as calls, not as prose (`services/chat/historyTools.ts`).
 * Turns that ended badly are dropped too — see `isDroppedFromHistory`.
 * @param messages - Persisted rows, oldest first; `createdAt` enables the sent-time stamp.
 * @param opts - Options.
 * @param opts.timeZone - The person's zone for the stamps; absent, no stamps.
 */
export function toHistoryTurns(messages: Array<{
  id?: string | number;
  role: string;
  content: string;
  createdAt?: Date | string | null;
  status?: string | null;
  /** The agent turn's ledger (`runs_json`): replayed as the tool calls it was, see `historyTools.ts`. */
  runsJson?: unknown;
}>, opts: { timeZone?: string } = {}): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  // When a zone is given, a person's turn is stamped with when it was sent —
  // the first one always, later ones after a gap of six hours or more — so
  // the model can tell yesterday's question from one asked a minute ago.
  // History used to reach the model as bare role and content (2026-09-18).
  let previous: Date | null = null;
  for (const m of messages) {
    if (!m.content.trim()) {
      continue;
    }
    // Some endings are not replayed. A turn that died part-way stops
    // mid-thought — sometimes mid-word — and handing that back as something
    // the agent said lets a half-formed statement harden into fact over the
    // rest of the thread (issue #114); a turn that was refused or never ran
    // has nothing to hand back. A turn the PERSON stopped is replayed: they
    // read it and decided that was enough. The person still sees every one of
    // these rows; the model starts the next turn without some of them.
    if (isDroppedFromHistory(m.status)) {
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'decision') {
      continue;
    }
    // A Decision answered on its card is the person's turn to the model —
    // the typed record of what they chose, stored as the row's content
    // (`decisionForModel`) — and never drawn as words they typed.
    const role = m.role === 'decision' ? 'user' : m.role;
    let content = m.content;
    const at = m.createdAt ? new Date(m.createdAt) : null;
    const dated = at !== null && !Number.isNaN(at.getTime());
    if (role === 'user' && dated && opts.timeZone) {
      const gapMs = previous ? at.getTime() - previous.getTime() : Number.POSITIVE_INFINITY;
      if (gapMs >= HISTORY_STAMP_GAP_MS) {
        content = `[sent ${formatDateTime(at, opts.timeZone)}] ${content}`;
      }
    }
    if (dated) {
      previous = at;
    }
    out.push({ role, content, ...(m.id ? { id: m.id } : {}), ...(role === 'assistant' && m.runsJson ? { runs: m.runsJson } : {}) });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Autonomy (0094)                                                     */
/* ------------------------------------------------------------------ */

/**
 * Set how recommended actions behave in one thread. The per-conversation
 * setting is the unit because a person's appetite for autonomy differs by
 * task, not by day (Manifesto §8: earned one rung at a time).
 * @param opts
 * @param opts.orgId
 * @param opts.id
 * @param opts.autonomy
 */
export async function setConversationAutonomy(opts: { orgId: string; id: number; autonomy: ConversationAutonomy }) {
  const [row] = await db
    .update(conversationSchema)
    .set({ autonomy: opts.autonomy })
    .where(and(eq(conversationSchema.orgId, opts.orgId), eq(conversationSchema.id, opts.id)))
    .returning();
  return row ?? null;
}

/**
 * Set how strong a model answers this thread and how much it thinks
 * (`libs/llm/modelPrefs.ts`). Per conversation, like autonomy: appetite
 * differs by task, not by day.
 * @param opts
 * @param opts.orgId
 * @param opts.id
 * @param opts.strength
 * @param opts.effort
 */
export async function setConversationModel(opts: { orgId: string; id: number; strength: 'fast' | 'balanced' | 'deep'; effort: 'off' | 'low' | 'medium' | 'high' }) {
  const [row] = await db
    .update(conversationSchema)
    .set({ modelStrength: opts.strength, thinkingEffort: opts.effort })
    .where(and(eq(conversationSchema.orgId, opts.orgId), eq(conversationSchema.id, opts.id)))
    .returning();
  return row ?? null;
}

/* ------------------------------------------------------------------ */
/* Feedback (0094)                                                     */
/* ------------------------------------------------------------------ */

/**
 * Record a thumb (and an optional note) on one assistant turn.
 *
 * The rating is a metric — it lands on the row and in the adoption stream as
 * `chat.feedback`. The note is what teaches: with text present and a rating
 * beside it, the pair is queued for the feedback classifier under source
 * `chat`, keyed on the message id so a re-submit updates rather than
 * duplicates. A cleared rating (null) wipes both columns. Never throws past
 * the row write: the queue ride-along is best-effort, like every other
 * feedback entry point.
 * @param opts
 * @param opts.orgId
 * @param opts.messageId
 * @param opts.rating - Up, down, or null to clear.
 * @param opts.note - What the person wrote, if anything.
 * @param opts.userId
 */
export async function setMessageFeedback(opts: {
  orgId: string;
  messageId: number;
  rating: MessageFeedbackRating | null;
  note?: string | null;
  userId?: string;
}) {
  const [found] = await db
    .select({
      id: conversationMessageSchema.id,
      role: conversationMessageSchema.role,
      conversationId: conversationMessageSchema.conversationId,
      agentSlug: conversationSchema.agentSlug,
    })
    .from(conversationMessageSchema)
    .innerJoin(conversationSchema, eq(conversationSchema.id, conversationMessageSchema.conversationId))
    .where(and(eq(conversationMessageSchema.id, opts.messageId), eq(conversationSchema.orgId, opts.orgId)));
  if (!found) {
    return null;
  }
  if (found.role !== 'assistant') {
    throw new Error('feedback is recorded on assistant turns only');
  }
  const note = opts.rating ? (opts.note?.trim() || null) : null;
  const [row] = await db
    .update(conversationMessageSchema)
    .set({
      feedbackRating: opts.rating,
      feedbackNote: note,
      feedbackAt: opts.rating ? new Date() : null,
      feedbackBy: opts.rating ? (opts.userId ?? null) : null,
    })
    .where(eq(conversationMessageSchema.id, opts.messageId))
    .returning();

  if (opts.userId) {
    void track({ orgId: opts.orgId, userId: opts.userId }, 'chat.feedback', {
      agentSlug: found.agentSlug,
      resource: ['conversation_message', found.id],
      meta: { rating: opts.rating, hasNote: Boolean(note) },
    });
  }
  if (note && opts.rating) {
    try {
      await enqueue({
        orgId: opts.orgId,
        source: 'chat',
        externalId: `conversation_message:${found.id}:feedback`,
        payload: {
          text: note,
          agentSlug: found.agentSlug,
          submittedBy: opts.userId,
          polarityHint: opts.rating === 'up' ? 'reinforce' : 'correct',
        },
      });
    } catch (error) {
      console.error(`[ConversationService] could not queue feedback on message ${found.id} for learning`, error);
    }
  }
  return row ?? null;
}

/* ------------------------------------------------------------------ */
/* Search (0094)                                                       */
/* ------------------------------------------------------------------ */

export type ConversationSearchHit = {
  id: number;
  title: string;
  agentSlug: string;
  updatedAt: Date;
  /** Where the thread began: 'app' | 'slack' | 'email'. */
  surface: string;
  /** Turns so far — how a list says "a question" apart from "a working session". */
  messageCount: number;
  /** What its turns cost, in millionths of a cent; null when none recorded a cost. */
  microCents: number | null;
  /** The record this thread is about, when it was opened from one. */
  scopeRef: string | null;
  /** The matched message's content around the hit, when the match was in a message. */
  snippet: string | null;
};

/**
 * Find threads by title or message content — the rail's history search and
 * the command palette's conversation rows.
 *
 * Full-text (`simple` dictionary, no stemming surprises across languages)
 * plus a case-insensitive substring match so a two-letter fragment still
 * finds something. Everything-scoped threads by default: a record-scoped
 * thread is one person's and belongs to its record page
 * (agent-chat-surface.md §8.6). `includeScopedFor` widens that to the
 * caller's OWN scoped threads — what /dashboard/conversations shows, because
 * a person looking for "all my conversations" means the one about the deal
 * too, and it is still only ever their own. Never pass another user's id.
 * Indexed by the GIN builds in migrations/concurrent/0094 in production.
 * @param opts
 * @param opts.orgId
 * @param opts.q - The query; blank returns the most recent threads.
 * @param opts.limit
 * @param opts.agentSlug - Restrict to one agent's threads.
 * @param opts.includeScopedFor - Also include record-scoped threads this user created.
 */
export async function searchConversations(opts: {
  orgId: string;
  q: string;
  limit?: number;
  agentSlug?: string;
  includeScopedFor?: string;
}): Promise<ConversationSearchHit[]> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const q = opts.q.trim();
  const visible = opts.includeScopedFor
    ? or(sql`${conversationSchema.scopeRef} IS NULL`, eq(conversationSchema.createdBy, opts.includeScopedFor))
    : sql`${conversationSchema.scopeRef} IS NULL`;
  const base = [eq(conversationSchema.orgId, opts.orgId), visible];
  if (opts.agentSlug) {
    base.push(eq(conversationSchema.agentSlug, opts.agentSlug));
  }
  if (!q) {
    const rows = await db
      .select({
        id: conversationSchema.id,
        title: conversationSchema.title,
        agentSlug: conversationSchema.agentSlug,
        updatedAt: conversationSchema.updatedAt,
        surface: conversationSchema.surface,
        messageCount: conversationSchema.messageCount,
        microCents: conversationSchema.microCents,
        scopeRef: conversationSchema.scopeRef,
      })
      .from(conversationSchema)
      .where(and(...base))
      .orderBy(desc(conversationSchema.updatedAt))
      .limit(limit);
    return rows.map(r => ({ ...r, snippet: null }));
  }
  const like = `%${q.replaceAll(/[%_\\]/g, ch => `\\${ch}`)}%`;
  const tsMatch = (col: unknown) => sql`to_tsvector('simple', ${col}) @@ plainto_tsquery('simple', ${q})`;
  // Messages whose content matches — one snippet per conversation (the newest).
  const matchedMessages = await db
    .select({
      conversationId: conversationMessageSchema.conversationId,
      content: conversationMessageSchema.content,
      id: conversationMessageSchema.id,
    })
    .from(conversationMessageSchema)
    .innerJoin(conversationSchema, eq(conversationSchema.id, conversationMessageSchema.conversationId))
    .where(and(...base, or(tsMatch(conversationMessageSchema.content), sql`${conversationMessageSchema.content} ILIKE ${like}`)))
    .orderBy(desc(conversationMessageSchema.id))
    .limit(limit * 4);
  const snippetByConv = new Map<number, string>();
  for (const m of matchedMessages) {
    if (!snippetByConv.has(m.conversationId)) {
      snippetByConv.set(m.conversationId, snippetAround(m.content, q));
    }
  }
  const convIds = [...snippetByConv.keys()];
  const rows = await db
    .select({
      id: conversationSchema.id,
      title: conversationSchema.title,
      agentSlug: conversationSchema.agentSlug,
      updatedAt: conversationSchema.updatedAt,
      surface: conversationSchema.surface,
      messageCount: conversationSchema.messageCount,
      microCents: conversationSchema.microCents,
      scopeRef: conversationSchema.scopeRef,
    })
    .from(conversationSchema)
    .where(and(
      ...base,
      or(
        tsMatch(conversationSchema.title),
        sql`${conversationSchema.title} ILIKE ${like}`,
        convIds.length > 0 ? inArray(conversationSchema.id, convIds) : sql`false`,
      ),
    ))
    .orderBy(desc(conversationSchema.updatedAt))
    .limit(limit);
  return rows.map(r => ({ ...r, snippet: snippetByConv.get(r.id) ?? null }));
}

/**
 * A short window of text around the first occurrence of the query.
 * @param content
 * @param q
 * @param radius
 */
function snippetAround(content: string, q: string, radius = 70): string {
  const flat = content.replaceAll(/\s+/g, ' ').trim();
  const at = flat.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) {
    return flat.length > radius * 2 ? `${flat.slice(0, radius * 2)}…` : flat;
  }
  const start = Math.max(0, at - radius);
  const end = Math.min(flat.length, at + q.length + radius);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

/**
 * The last N message rows of a thread, newest last — how the client learns
 * the persisted id of the turn it just streamed, so the feedback control
 * has a row to write to.
 * @param opts
 * @param opts.orgId
 * @param opts.conversationId
 * @param opts.limit
 */
export async function tailMessages(opts: { orgId: string; conversationId: number; limit?: number }) {
  const conv = await getConversation({ orgId: opts.orgId, id: opts.conversationId });
  if (!conv) {
    return [];
  }
  const rows = await db
    .select({ id: conversationMessageSchema.id, role: conversationMessageSchema.role, createdAt: conversationMessageSchema.createdAt })
    .from(conversationMessageSchema)
    .where(eq(conversationMessageSchema.conversationId, opts.conversationId))
    .orderBy(desc(conversationMessageSchema.id))
    .limit(Math.min(Math.max(opts.limit ?? 2, 1), 20));
  return rows.reverse();
}

/** What a later step may write onto a card that was already drawn. */
export type CardRunPatch = {
  state: CardState;
  /** The proposal the card became when a person pressed it, so a reload shows the run, not the button. */
  runId: number;
  /** How a person decided it — and, on a card whose options are typed (A/B/C/D), WHICH option. */
  decision: { action: string; at: string; by?: string; option?: string };
  lastAttempt: { at: string; reason: string; summary: string };
  /** The end user (the calling app's id) the card is bound to: whoever tapped it first. */
  tappedBy: string;
  /** The line under the title, rewritten when a card's own walk-through finishes ("Connect your systems" writes its summary here). */
  body: string;
};

type CardRunEntry = Extract<ConversationRun, { type: 'card' }>;

/**
 * The state a stored card run is in. A run written before states existed has
 * none: it is `filed` once it has a proposal and `proposed` before (the same
 * reading the transcript uses on reload).
 * @param run - The stored card run.
 */
function cardRunState(run: CardRunEntry): string {
  return run.state ?? (run.runId !== undefined ? 'filed' : 'proposed');
}

/**
 * One card a conversation's turn put up, read back by its id.
 *
 * The same lookup `markCardRun` makes (the newest assistant message whose
 * `runs` hold that card id), scoped to the org AND the conversation: a card id
 * from another conversation or another workspace is not found, however well
 * the id was guessed. Read-only; the caller that runs the card patches it
 * afterwards with `markCardRun`.
 * @param input
 * @param input.orgId - The workspace that owns the conversation.
 * @param input.conversationId - The conversation the card is in.
 * @param input.cardId - The card's id.
 * @returns The stored card, or null when this conversation has no card by that id.
 */
export async function readCardRun(input: { orgId: string; conversationId: number; cardId: string }): Promise<Extract<ConversationRun, { type: 'card' }> | null> {
  const holdsCard = JSON.stringify([{ type: 'card', id: input.cardId }]);
  const [message] = await db
    .select({ runs: conversationMessageSchema.runsJson })
    .from(conversationMessageSchema)
    .innerJoin(conversationSchema, eq(conversationSchema.id, conversationMessageSchema.conversationId))
    .where(and(
      eq(conversationSchema.orgId, input.orgId),
      eq(conversationMessageSchema.conversationId, input.conversationId),
      eq(conversationMessageSchema.role, 'assistant'),
      sql`${conversationMessageSchema.runsJson} @> ${holdsCard}::jsonb`,
    ))
    .orderBy(desc(conversationMessageSchema.id))
    .limit(1);
  const run = message?.runs?.find(entry => entry.type === 'card' && entry.id === input.cardId);
  return run?.type === 'card' ? run : null;
}

/**
 * Patch one persisted card, in place, inside one transaction.
 *
 * A login marks its card approved, or a failed one writes its last attempt on
 * it, long after the turn that drew the card. The message row is locked
 * (`FOR UPDATE`) before `expectState` is read, so two patches racing on the
 * same card cannot both see `proposed` and both win. Only the named card's
 * run changes; every other run on the message is written back untouched.
 *
 * Pass `tx` to run inside a larger all-or-nothing transaction; without it the
 * patch opens its own.
 * @param input
 * @param input.orgId - The org that owns the conversation.
 * @param input.conversationId - The conversation the card is in; a card id from another one is not found.
 * @param input.cardId - The card's id.
 * @param input.expectState - Patch only if the card is in this state.
 * @param input.patch - The keys to write onto the card run.
 * @param input.tx - An open transaction to run inside, if the caller has one.
 * @returns True when the card was found (and in `expectState`) and patched.
 */
export async function markCardRun(input: { orgId: string; conversationId: number; cardId: string; expectState?: CardState; patch: Partial<CardRunPatch>; tx?: DbTransaction }): Promise<boolean> {
  if (input.tx) {
    return patchCardRun(input.tx, input);
  }
  return db.transaction(tx => patchCardRun(tx, input));
}

/**
 * The body of `markCardRun`: find the message holding the card, lock it,
 * re-check the expected state and write the patched runs back.
 * @param tx - The transaction to work in.
 * @param input - The same input `markCardRun` took.
 * @param input.orgId
 * @param input.conversationId
 * @param input.cardId
 * @param input.expectState
 * @param input.patch
 */
async function patchCardRun(tx: DbTransaction, input: { orgId: string; conversationId: number; cardId: string; expectState?: CardState; patch: Partial<CardRunPatch> }): Promise<boolean> {
  const holdsCard = JSON.stringify([{ type: 'card', id: input.cardId }]);
  const [message] = await tx
    .select({ id: conversationMessageSchema.id, runs: conversationMessageSchema.runsJson })
    .from(conversationMessageSchema)
    .innerJoin(conversationSchema, eq(conversationSchema.id, conversationMessageSchema.conversationId))
    .where(and(
      eq(conversationSchema.orgId, input.orgId),
      eq(conversationMessageSchema.conversationId, input.conversationId),
      eq(conversationMessageSchema.role, 'assistant'),
      sql`${conversationMessageSchema.runsJson} @> ${holdsCard}::jsonb`,
    ))
    .orderBy(desc(conversationMessageSchema.id))
    .limit(1)
    .for('update', { of: conversationMessageSchema });
  if (!message?.runs) {
    return false;
  }
  // One statement finds and locks the row, so the runs read here are the
  // locked row's: the `expectState` check below cannot be raced.
  const index = message.runs.findIndex(run => run.type === 'card' && run.id === input.cardId);
  const run = message.runs[index];
  if (!run || run.type !== 'card') {
    return false;
  }
  if (input.expectState !== undefined && cardRunState(run) !== input.expectState) {
    return false;
  }
  const runs = message.runs.map((entry, at) => (at === index ? { ...run, ...input.patch } : entry));
  await tx.update(conversationMessageSchema).set({ runsJson: runs }).where(eq(conversationMessageSchema.id, message.id));
  return true;
}
