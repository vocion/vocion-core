/**
 * An end user's chat history, as the calling app reads it (AG-3784): their
 * conversations, newest first, and one conversation's messages, oldest first.
 * Served by `GET /api/v1/conversations?endUserId=` and
 * `GET /api/v1/conversations/:id/messages?endUserId=`.
 *
 * WHY. An app with end users (Northwind's mobile app, say) talks to Vocion with
 * one API token for all of them, and holds each conversation to one of them
 * with `ask_workspace`'s `end_user_id` (`conversation.end_user_id`,
 * `claimConversationForEndUser`). To show a person their past chats, the app
 * needs to list that person's conversations and read one back.
 *
 * WHO SEES WHAT. A listing is the caller's workspace and the end user's id,
 * and nothing else: never the token that opened each conversation
 * (`created_by`). The app's token will be replaced (rotated or reissued), and a
 * listing keyed on the token would hide every end user's history from the new
 * one. So any token of the workspace reads any end user's conversations, just
 * as any of them can already continue one by naming its end user. The app is
 * trusted to name only the person signed in to it, as on every end-user call.
 * The cost: an id is the app's own, so two apps in one workspace that give the
 * same id to different people would read each other's history.
 *
 * ONLY WHAT WAS SAID TO THE END USER. A read returns the end user's messages,
 * the agent's, the end user's taps, and support people's replies on a ticket
 * the chat opened (`user`, `assistant`, `tap`, `rep`). A `rep` row is a
 * person's words, not the agent's (`services/handoff/ticketReplies.ts`), and
 * names them in `authorName` for the app to show. A `tap`
 * row is a button they tapped (`services/chat/tapMessage.ts`): its `content`
 * is the button's label and `tap` says what the tap did, for the app to word.
 * A `user` row shows what the end user saw (`display_content`, from
 * `ask_workspace` `display_text`) when the app sent the model other words,
 * such as a draft card's prompt. A `decision` row is left out: it is a
 * workspace person's answer to a Decision the agent filed, appended by the
 * hand-back (`services/inbox/handBack.ts`), and it is written for the agent,
 * with the person's own note when they left one. `ask_workspace` never handed
 * it to the app, and the history must not either.
 *
 * A `failed` agent row comes back with its `content` empty. Every writer of
 * one keeps the reason out of `content` (in `status_reason`, which a read never
 * returns) except one: the row `ask_workspace` writes when a turn cut off at
 * its time limit then fails (`workspaceTurn.ts`), whose content is
 * `_(the turn failed after the cut: <reason>)_`, and the reason is a thrown error's
 * own message ("connect ECONNREFUSED …"). The end user never saw it, so it is
 * not theirs to read; the row itself stays, so the app can say the rest of the
 * answer did not arrive. Every other ending keeps its content, because it is
 * what the agent said to the end user (`complete`, `stalled`, `continued`; a
 * `truncated` row adds a fixed note about the time limit), or the agent's text
 * up to where a turn stopped (`incomplete`, `stopped`, `interrupted`,
 * `running`, and `refused`, whose reason the writer keeps out of `content`).
 *
 * Known gap, accepted by Drew on 18 Dec 2026: a workspace member can post into
 * an end-user-held conversation from the dashboard. `/dashboard/chat/{id}`
 * draws the composer for any conversation in the workspace
 * (`ConversationArtifactView.tsx`), and neither the stream route
 * (`app/[locale]/rpc/agent/stream/route.ts`) nor the Conversations `append`
 * (`routers/Conversations.ts`) checks `end_user_id`, so those turns come back
 * here as `user` and `assistant`, as if the end user had said them. Accepted
 * because the calling app's own staff have no Vocion access; only the Vocion
 * team does.
 *
 * Known gap, accepted by Drew on 18 Dec 2026: the agent's reply to a Review
 * decision (`handBack.ts`, the `assistant` row after the `decision` row) is
 * returned, and it can paraphrase the workspace person's note, though the
 * verbatim `decision` row stays out. `ask_workspace` never delivered that reply
 * to the app. Accepted for the same reason: only Vocion workspace members
 * decide Review items.
 *
 * NOT FOUND MEANS NOT YOURS. Reading a conversation that is missing, in another
 * workspace, held by no end user, or held by a different one answers the same
 * not found, word for word what `ask_workspace` says, so the app cannot tell
 * which. A conversation no end user holds is a member's chat, or an app's that
 * named nobody; a read never claims it (only an ask does).
 *
 * PAGING. Conversations page by a keyset on (`updated_at`, `id`), most
 * recently changed first, never by offset. `updated_at` moves on any change to
 * the conversation (a message, a title, an end user claiming it, being marked
 * ended; `$onUpdate` in `models/Schema.ts`), so a conversation that changes
 * while the app pages moves to the top instead of shifting every later page by
 * one. The
 * cursor carries `updated_at` as Postgres stores it, to the microsecond: a row
 * inserted by `defaultNow()` has microseconds, a JS `Date` keeps only
 * milliseconds, and a cursor rounded to the millisecond would skip the rows
 * that share the boundary row's millisecond. Messages page by id after a
 * message id, the cursor convention of the third-party live chat read
 * (`services/thirdPartyLiveChat/thirdPartyLiveChat.ts`): the cursor never moves
 * past a turn still `running`, so the next read returns it again with its final
 * text.
 *
 * CARDS. A message's `cards` are the cards its turn put up for the end user,
 * in exactly the shape `ask_workspace` returned them (`workspaceCardsOf`), so
 * the app draws a reloaded thread with the code that drew it live.
 */

import type { WorkspaceCard } from '@/services/chat/workspaceCards';
import type { ConversationRun } from '@/services/ConversationService';
import { Buffer } from 'node:buffer';
import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { conversationMessageSchema, conversationSchema } from '@/models/Schema';
import { workspaceCardsOf } from '@/services/chat/workspaceCards';

/** The roles a history read returns; see "ONLY WHAT WAS SAID TO THE END USER" above. */
const END_USER_VISIBLE_ROLES = ['user', 'assistant', 'tap', 'rep'];
/** A conversation list with no `limit` returns this many. */
export const DEFAULT_CONVERSATIONS_PAGE = 20;
/** The most conversations one list returns; a larger `limit` gets this many. */
export const MAX_CONVERSATIONS_PAGE = 50;
/** A message read with no `limit` returns this many, as a third-party live chat read does. */
export const DEFAULT_MESSAGES_PAGE = 100;
/** The most messages one read returns; a larger `limit` gets this many. */
export const MAX_MESSAGES_PAGE = 200;
/**
 * The largest id a conversation or a message can have: both are 32-bit
 * serials. A larger one names nothing, and Postgres refuses it as out of range,
 * so it is answered before it reaches a query.
 */
export const MAX_SERIAL_ID = 2_147_483_647;

/**
 * `updated_at` as the cursor carries it: ISO 8601 with all six fractional
 * digits Postgres keeps, e.g. `2026-12-18T09:30:00.123456`. `to_char` writes
 * it the same way whatever the session's DateStyle is.
 */
const CURSOR_TIME_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US';
/** What a decoded cursor must look like: that time, an underscore, a conversation id. */
const CURSOR_SHAPE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d{6})_(\d{1,10})$/;
/** An encoded cursor: base64url, and short. Anything else is not one this module wrote. */
const ENCODED_CURSOR_SHAPE = /^[\w-]{1,80}$/;

/** One conversation in an end user's list. Times are ISO 8601 in UTC. */
export type EndUserConversation = {
  id: number;
  title: string;
  /** Every message stored in it, including any a history read leaves out (a `decision` row). */
  messageCount: number;
  createdAt: string;
  /**
   * When it last changed: any change to the conversation (a message, a title,
   * an end user claiming it, being marked ended) moves it. The list's order.
   */
  updatedAt: string;
};

/** One message of an end user's conversation. */
export type EndUserMessage = {
  id: number;
  /**
   * `user` (the end user), `assistant` (the agent), `tap` (a button the end
   * user tapped) or `rep` (a support person's reply on the ticket this chat
   * opened, shown under `authorName`).
   */
  role: string;
  /**
   * The text. On a `user` row, what the end user saw when the app sent
   * `display_text`; on a `tap` row, the button's label. Empty on a `failed`
   * agent row, whose stored text is internal.
   */
  content: string;
  /**
   * How an agent turn ended (`services/chat/turnStatus.ts`): `complete`,
   * `truncated` (the rest arrives as a later `continued` message), `running`
   * (still being answered), and so on. Null on the end user's own messages
   * and on agent turns older than the vocabulary, which read as `complete`.
   */
  status: string | null;
  /** ISO 8601 in UTC. */
  createdAt: string;
  /** The cards this turn put up for the end user, as `ask_workspace` returned them; empty for most messages. */
  cards: WorkspaceCard[];
  /**
   * The calling app's own id for a `user` or `tap` message: the
   * `ask_workspace` `idempotency_key` that saved it, or the tap's
   * `external_id`. The app matches the copy it drew while sending by it. Null
   * when the app sent none, and on the agent's messages. On a `rep` row, the
   * help desk's id for the reply (`zendesk-comment-<id>`), never one the app made.
   */
  externalId: string | null;
  /** On a `rep` row, the support person's name as the help desk shows it to end users; null on every other row, or when the desk gave none. */
  authorName: string | null;
  /**
   * On a `tap` row only: what the tap did, as `run_workspace_card` or
   * `talk_to_a_person` answered it. `cardId` is absent for Talk to a person.
   * The app words it; Vocion writes no text for it.
   */
  tap?: EndUserTap;
};

/** What one end-user tap did (`services/chat/tapMessage.ts`). */
export type EndUserTap = { actionId: string; cardId?: string; runId: number; status: string; outcome: string; retryable?: boolean };

/** Where the next page of conversations starts: the last one already returned. */
type ConversationCursor = { updatedAt: string; id: number };

/**
 * Whether a string is a conversation cursor this module could have written.
 * The route checks it before it calls {@link listEndUserConversations}, so a
 * tampered cursor is a 400, never a cast error from Postgres.
 * @param raw - The `before` the caller sent.
 */
export function isConversationCursor(raw: string): boolean {
  return decodeConversationCursor(raw) !== null;
}

/**
 * The cursor for the page after this conversation.
 * @param cursor - The last conversation returned: its `updated_at` as Postgres stores it, and its id.
 */
function encodeConversationCursor(cursor: ConversationCursor): string {
  return Buffer.from(`${cursor.updatedAt}_${cursor.id}`, 'utf8').toString('base64url');
}

/**
 * Read a cursor back, or null when it is not one {@link encodeConversationCursor}
 * could have written. The date is checked to exist (no 30 February), because
 * Postgres refuses an impossible date (or year 0) with an error, not a false
 * comparison.
 * @param raw - The `before` the caller sent.
 */
function decodeConversationCursor(raw: string): ConversationCursor | null {
  if (!ENCODED_CURSOR_SHAPE.test(raw)) {
    return null;
  }
  const match = CURSOR_SHAPE.exec(Buffer.from(raw, 'base64url').toString('utf8'));
  if (!match) {
    return null;
  }
  const secondsPart = match[1];
  const microseconds = match[2];
  const idPart = match[3];
  if (secondsPart === undefined || microseconds === undefined || idPart === undefined) {
    return null;
  }
  const parsed = new Date(`${secondsPart}Z`);
  // Postgres has no year 0 in this notation and refuses it as out of range.
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== secondsPart || parsed.getUTCFullYear() < 1) {
    return null;
  }
  const id = Number(idPart);
  if (id < 1 || id > MAX_SERIAL_ID) {
    return null;
  }
  return { updatedAt: `${secondsPart}.${microseconds}`, id };
}

/**
 * A page size: the default when none was asked for, never above the maximum.
 * The route has already refused anything that is not a whole number from 1.
 * @param limit - What the caller asked for.
 * @param fallback - The page size when it asked for none.
 * @param max - The most one page holds.
 */
function pageSizeOf(limit: number | undefined, fallback: number, max: number): number {
  return Math.min(Math.max(1, Math.floor(limit ?? fallback)), max);
}

/**
 * One end user's conversations in the workspace, most recently changed first
 * (`updated_at`, then `id`, both descending), a page at a time. Filtered on the
 * workspace and the end user's id only, never the token; see the module
 * comment. Served by the index
 * `conversation_org_end_user_updated_idx` (`migrations/concurrent/0242`).
 * @param input - Whose conversations, and which page.
 * @param input.orgId - The caller's workspace.
 * @param input.endUserId - The calling app's id for the end user, already trimmed.
 * @param input.before - The `nextCursor` of the previous page; omitted for the first.
 * @param input.limit - At most this many, capped at {@link MAX_CONVERSATIONS_PAGE}.
 * @returns The page, and the cursor for the next one, or null when this page is the last.
 * @throws {RangeError} When `before` is not a cursor this module wrote; the route checks it first with {@link isConversationCursor}.
 */
export async function listEndUserConversations(input: { orgId: string; endUserId: string; before?: string; limit?: number }): Promise<{ conversations: EndUserConversation[]; nextCursor: string | null }> {
  const before = input.before === undefined ? null : decodeConversationCursor(input.before);
  if (input.before !== undefined && before === null) {
    throw new RangeError('before is not a cursor this API returned');
  }
  const pageSize = pageSizeOf(input.limit, DEFAULT_CONVERSATIONS_PAGE, MAX_CONVERSATIONS_PAGE);
  // One row past the page says whether there is a next one, without a count.
  const rows = await db
    .select({
      id: conversationSchema.id,
      title: conversationSchema.title,
      messageCount: conversationSchema.messageCount,
      createdAt: conversationSchema.createdAt,
      updatedAt: conversationSchema.updatedAt,
      cursorTime: sql<string>`to_char(${conversationSchema.updatedAt}, ${CURSOR_TIME_FORMAT})`,
    })
    .from(conversationSchema)
    .where(and(
      eq(conversationSchema.orgId, input.orgId),
      eq(conversationSchema.endUserId, input.endUserId),
      before ? sql`(${conversationSchema.updatedAt}, ${conversationSchema.id}) < (${before.updatedAt}::timestamp, ${before.id})` : undefined,
    ))
    .orderBy(desc(conversationSchema.updatedAt), desc(conversationSchema.id))
    .limit(pageSize + 1);
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  const nextCursor = rows.length > pageSize && last ? encodeConversationCursor({ updatedAt: last.cursorTime, id: last.id }) : null;
  return { conversations: page.map(conversationViewOf), nextCursor };
}

/**
 * A conversation row as the end user's list shows it.
 * @param row - The selected columns.
 * @param row.id - Its id.
 * @param row.title - Its title.
 * @param row.messageCount - How many messages it holds.
 * @param row.createdAt - When it was opened.
 * @param row.updatedAt - When it last changed.
 */
function conversationViewOf(row: { id: number; title: string; messageCount: number; createdAt: Date; updatedAt: Date }): EndUserConversation {
  return { id: row.id, title: row.title, messageCount: row.messageCount, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
}

/**
 * One end user's conversation's messages after `after`, oldest first by id,
 * the end user's and the agent's only (never a `decision` row), or null when
 * the conversation is not theirs: missing, in another workspace,
 * held by no end user or by another. All four are one answer; see the module
 * comment. A refusal of a conversation that exists is logged with ids only,
 * never the end user's id, since the caller sees only not found.
 * @param input - Which conversation, for whom, and which page.
 * @param input.orgId - The caller's workspace.
 * @param input.endUserId - The calling app's id for the end user, already trimmed.
 * @param input.conversationId - The conversation.
 * @param input.after - The `cursor` of the previous read; omitted reads from the start.
 * @param input.limit - At most this many, capped at {@link MAX_MESSAGES_PAGE}.
 * @returns The messages and the cursor to pass as `after` next time (null while there are none), or null for not found.
 */
export async function readEndUserMessages(input: { orgId: string; endUserId: string; conversationId: number; after?: number; limit?: number }): Promise<{ messages: EndUserMessage[]; cursor: number | null } | null> {
  if (input.conversationId > MAX_SERIAL_ID) {
    return null;
  }
  const [conversation] = await db
    .select({ endUserId: conversationSchema.endUserId })
    .from(conversationSchema)
    .where(and(eq(conversationSchema.orgId, input.orgId), eq(conversationSchema.id, input.conversationId)));
  if (!conversation) {
    return null;
  }
  if (conversation.endUserId !== input.endUserId) {
    console.warn('end-user history: refused the messages of a conversation held to another end user or to none', { orgId: input.orgId, conversationId: input.conversationId, held: conversation.endUserId !== null });
    return null;
  }
  const pageSize = pageSizeOf(input.limit, DEFAULT_MESSAGES_PAGE, MAX_MESSAGES_PAGE);
  const rows = await db
    .select({
      id: conversationMessageSchema.id,
      role: conversationMessageSchema.role,
      content: conversationMessageSchema.content,
      displayContent: conversationMessageSchema.displayContent,
      externalId: conversationMessageSchema.externalId,
      authorName: conversationMessageSchema.authorName,
      status: conversationMessageSchema.status,
      createdAt: conversationMessageSchema.createdAt,
      runs: conversationMessageSchema.runsJson,
    })
    .from(conversationMessageSchema)
    .where(and(
      eq(conversationMessageSchema.conversationId, input.conversationId),
      inArray(conversationMessageSchema.role, END_USER_VISIBLE_ROLES),
      input.after !== undefined ? gt(conversationMessageSchema.id, input.after) : undefined,
    ))
    .orderBy(asc(conversationMessageSchema.id))
    .limit(pageSize);
  const messages = rows.map(messageViewOf);
  const firstRunning = messages.find(isRunning);
  const last = messages.at(-1);
  // Held just before a turn still being answered, so its final text reaches the next read.
  const cursor = firstRunning ? firstRunning.id - 1 : (last?.id ?? input.after ?? null);
  return { messages, cursor };
}

/**
 * A message row as the end user's thread shows it.
 * @param row - The selected columns.
 * @param row.id - Its id.
 * @param row.role - Who wrote it.
 * @param row.content - Its text.
 * @param row.displayContent - What the end user saw instead, when the app said so.
 * @param row.externalId - The app's own id for the end user's message, or null.
 * @param row.authorName - A support person's name on a `rep` row, or null.
 * @param row.status - How an agent turn ended.
 * @param row.createdAt - When it was saved.
 * @param row.runs - Its stored runs, where its cards and its tap are.
 */
function messageViewOf(row: { id: number; role: string; content: string; displayContent: string | null; externalId: string | null; authorName: string | null; status: string | null; createdAt: Date; runs: ConversationRun[] | null }): EndUserMessage {
  const tap = row.role === 'tap' ? tapOf(row.runs ?? []) : null;
  return {
    id: row.id,
    role: row.role,
    content: contentForEndUser(row),
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    cards: endUserCardsOf(row.runs ?? []),
    externalId: row.externalId,
    authorName: row.role === 'rep' ? row.authorName : null,
    ...(tap ? { tap } : {}),
  };
}

/**
 * A row's text as the end user may read it: what they saw when the app sent
 * `display_text`, and empty on a `failed` row, whose content is either empty
 * already or the internal reason the turn failed; see the module docstring.
 * @param row - The stored message.
 * @param row.content - Its stored text.
 * @param row.displayContent - What the end user saw instead, or null.
 * @param row.status - How its turn ended.
 */
function contentForEndUser(row: { content: string; displayContent: string | null; status: string | null }): string {
  if (row.status === 'failed') {
    return '';
  }
  return row.displayContent ?? row.content;
}

/**
 * The tap entry a `tap` row stores, as the history returns it.
 * @param runs - The row's stored runs.
 */
function tapOf(runs: readonly ConversationRun[]): EndUserTap | null {
  for (const run of runs) {
    if (run.type === 'tap') {
      return {
        actionId: run.actionId,
        ...(run.cardId !== undefined ? { cardId: run.cardId } : {}),
        runId: run.runId,
        status: run.status,
        outcome: run.outcome,
        ...(run.retryable ? { retryable: true } : {}),
      };
    }
  }
  return null;
}

/**
 * The cards a stored turn put up for the end user, through the mapper
 * `ask_workspace` used when it returned them. That mapper takes the ids the
 * turn minted for the end user; on a stored turn those are the cards marked
 * `endUser` (the mark `ask_workspace` writes on exactly them). A card the turn
 * filed to Review, or drew for a workspace person, has no mark and is left out,
 * as it was left out of the live reply.
 * @param runs - The message's stored runs.
 */
function endUserCardsOf(runs: readonly ConversationRun[]): WorkspaceCard[] {
  const endUserCardIds = new Set<string>();
  for (const run of runs) {
    if (run.type === 'card' && run.endUser === true && run.id) {
      endUserCardIds.add(run.id);
    }
  }
  return workspaceCardsOf(runs, endUserCardIds);
}

/**
 * Whether an agent turn is still being answered (`services/chat/turnLedger.ts`).
 * @param message - The message as returned.
 */
function isRunning(message: EndUserMessage): boolean {
  return message.status === 'running';
}
