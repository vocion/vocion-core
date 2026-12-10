/**
 * One agent turn of a conversation, read back from the rows it wrote — for a
 * caller that started a turn it could not wait for (`ask_workspace` past its
 * time limit) and wants the whole answer once it exists.
 *
 * A turn cut at a surface's limit is stored as two rows (`workspaceTurn.ts`):
 * the `truncated` row (the text so far plus core's cut-off notice; its id is
 * the `turnId` the caller holds), then — when the run ends — a `continued`
 * row with the rest, or a `failed` row saying the rest never came. That row
 * names the cut row it ends (`continues_message_id`), and a run that ends with
 * no more text writes no second row and marks the cut row settled instead
 * (`settled_at`). A cut turn is therefore:
 *
 *   - `complete` or `failed` from the row that names it;
 *   - `complete` with its own text when it is settled;
 *   - for rows written before the link existed, paired by order, and only
 *     when no other cut turn could own the row (see {@link legacyRestOfCut});
 *   - `failed` once it is older than the longest a turn may run
 *     (`maxTurnDurationMs`) with none of the above — the process that ran it
 *     stopped (a restart) or could not write its end;
 *   - otherwise `answering`.
 *
 * Two limits, both deliberate:
 *
 *   - `failed` from age is provisional. The deadline it uses is the one the
 *     in-process loop stops turns by (`seatTurnDeadlineMs`); a turn running
 *     on the agent container or AWS's managed harness has no core-side
 *     deadline, and which loop ran a turn is not stored (it is decided per
 *     run from the agent's harness, the environment and the person's model
 *     choice). Such a turn can run past the age and read `failed`, then read
 *     `complete` once its linked end arrives: the link is read first. An
 *     `external-worker` agent never reaches this: its turn returns a queued
 *     receipt, which is never cut.
 *   - Two cut turns written before the link, whose runs overlapped in one
 *     conversation, are never paired: their runs ended in either order, so
 *     the first unlinked end can be either turn's. Both read `answering`,
 *     then `failed` by age.
 *
 * The order rule costs two queries, so it runs only when the turn has
 * neither a linked end nor a settle mark.
 */

import type { TurnStatus } from './turnStatus';
import { and, asc, eq, exists, gt, isNull, like, lt, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '@/libs/DB';
import { conversationMessageSchema } from '@/models/Schema';
import { maxTurnDurationMs } from '@/services/agents/turnDeadline';
import { getConversation } from '@/services/ConversationService';
import { FAILED_AFTER_CUT_HEAD, withoutCutNotice } from './cutNotice';
import { isTurnStatus } from './turnStatus';

/** Where a turn is: still running, finished with an answer, or ended without one. */
export type TurnProgress = 'answering' | 'complete' | 'failed';

export type TurnReadback = {
  conversationId: number;
  turnId: number;
  status: TurnProgress;
  /** The agent's text for the turn so far — both halves of a cut turn, without the notice. */
  reply: string;
};

/**
 * What a single stored row's status says about its turn.
 *
 * `stopped` is finished: the person chose to end it. A status no reader knows,
 * and NULL, are legacy rows, read as finished like everywhere else.
 * @param status - The row's stored status.
 */
function progressOf(status: string | null): TurnProgress {
  if (!isTurnStatus(status)) {
    return 'complete';
  }
  const progress: Record<TurnStatus, TurnProgress> = {
    complete: 'complete',
    stopped: 'complete',
    continued: 'complete',
    truncated: 'answering',
    running: 'answering',
    incomplete: 'failed',
    failed: 'failed',
    refused: 'failed',
    stalled: 'failed',
    interrupted: 'failed',
  };
  return progress[status];
}

/**
 * The two halves of a cut turn as one text. The rest row was stored trimmed,
 * so the whitespace at the cut is not known; the halves are joined as the
 * paragraphs the conversation shows them as. When the run's final text did
 * not continue the streamed one, the writer stored that whole text as the
 * rest, and it already holds the first half.
 * @param before - The text before the cut, notice removed.
 * @param rest - The `continued` row's text.
 */
function joinHalves(before: string, rest: string): string {
  const head = before.trim();
  if (!head || rest.startsWith(head)) {
    return rest;
  }
  return `${before}\n\n${rest}`;
}

/**
 * A `LIKE` pattern matching text that starts with `prefix`, its wildcards taken literally.
 * @param prefix - The text the match must start with.
 */
function startsWithPattern(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, char => `\\${char}`)}%`;
}

type SecondRow = { status: string | null; content: string };

const message = conversationMessageSchema;

/** The rows that end a cut turn: its rest, or the writer's own `failed` row. */
const isSecondRow = or(
  eq(message.status, 'continued'),
  // Only the writer's own `failed` row: a web-chat turn that failed in the
  // same conversation is not the end of this one.
  and(eq(message.status, 'failed'), like(message.content, startsWithPattern(FAILED_AFTER_CUT_HEAD))),
);

/**
 * The query for the row that names the cut turn `turnId` as the one it ends.
 * Its `continues_message_id = <id>` is what lets Postgres use the partial
 * index on that column (`migrations/concurrent/0210`) instead of scanning
 * every message on every poll; `turnReadback.test.ts` checks the plan.
 * @param conversationId - The turn's conversation.
 * @param turnId - The cut turn's `truncated` row.
 */
export function linkedRestOfCutQuery(conversationId: number, turnId: number) {
  return db
    .select({ status: message.status, content: message.content })
    .from(message)
    .where(and(eq(message.continuesMessageId, turnId), eq(message.conversationId, conversationId), eq(message.role, 'assistant'), isSecondRow))
    .orderBy(asc(message.id))
    .limit(1);
}

/**
 * The row that names the cut turn `turnId` as the one it ends.
 * @param conversationId - The turn's conversation.
 * @param turnId - The cut turn's `truncated` row.
 */
async function linkedRestOfCut(conversationId: number, turnId: number): Promise<SecondRow | null> {
  const [row] = await linkedRestOfCutQuery(conversationId, turnId);
  return row ?? null;
}

/**
 * The second row of a cut turn written before rows were linked: the order
 * rule. Only unlinked rows take part — a linked second row is another turn's,
 * and a cut row that is settled or already named by a second row needs none.
 * A row is paired only when no other cut turn could own it: it is the first
 * unlinked second row after the turn, no open cut turn sits between them, and
 * every earlier open cut turn already has its own unlinked second row before
 * this turn. Null otherwise.
 * @param conversationId - The turn's conversation.
 * @param turnId - The cut turn's `truncated` row.
 */
async function legacyRestOfCut(conversationId: number, turnId: number): Promise<SecondRow | null> {
  const ender = alias(conversationMessageSchema, 'ender');
  const isOpenCut = and(
    eq(message.status, 'truncated'),
    isNull(message.settledAt),
    // Within the conversation, as every second row is: unscoped, each read
    // scanned the whole table, and a row elsewhere naming this id is no end.
    sql`not ${exists(db.select({ one: sql`1` }).from(ender).where(and(eq(ender.conversationId, message.conversationId), eq(ender.continuesMessageId, message.id))))}`,
  );
  const isUnlinkedSecondRow = and(isSecondRow, isNull(message.continuesMessageId));
  const ofThisConversation = and(eq(message.conversationId, conversationId), eq(message.role, 'assistant'));

  const [earlier] = await db
    .select({
      cuts: sql<number>`count(*) filter (where ${isOpenCut})`.mapWith(Number),
      secondRows: sql<number>`count(*) filter (where ${isUnlinkedSecondRow})`.mapWith(Number),
    })
    .from(message)
    .where(and(ofThisConversation, lt(message.id, turnId)));
  // An earlier cut turn with no second row yet could own the next one.
  if (!earlier || earlier.cuts !== earlier.secondRows) {
    return null;
  }

  const [next] = await db
    .select({ status: message.status, content: message.content, cut: sql<boolean>`${isOpenCut}`.mapWith(Boolean) })
    .from(message)
    .where(and(ofThisConversation, gt(message.id, turnId), or(isOpenCut, isUnlinkedSecondRow)))
    .orderBy(asc(message.id))
    .limit(1);
  // Another cut turn came first: the row after it could be either one's.
  if (!next || next.cut) {
    return null;
  }
  return { status: next.status, content: next.content };
}

/**
 * Read one turn, scoped to the caller's workspace.
 * @param opts - Which turn, and who is asking.
 * @param opts.orgId - The caller's workspace.
 * @param opts.conversationId - The conversation the turn belongs to.
 * @param opts.turnId - The turn's assistant row, as `ask_workspace` returned it.
 * @param opts.viewerId - The person reading, when it is a person (keeps a personal workspace's threads with its owner).
 * @returns The turn, or null when the conversation is not this workspace's or the id names no turn of it.
 */
export async function readTurn(opts: { orgId: string; conversationId: number; turnId: number; viewerId?: string }): Promise<TurnReadback | null> {
  const conversation = await getConversation({ orgId: opts.orgId, id: opts.conversationId, viewerId: opts.viewerId });
  if (!conversation) {
    return null;
  }
  const [row] = await db
    .select({
      role: message.role,
      content: message.content,
      status: message.status,
      settled: sql<boolean>`${message.settledAt} is not null`.mapWith(Boolean),
      // On the database's clock, the one `created_at` was written by.
      lost: sql<boolean>`${message.createdAt} < now() - make_interval(secs => ${maxTurnDurationMs() / 1000})`.mapWith(Boolean),
    })
    .from(message)
    .where(and(eq(message.conversationId, conversation.id), eq(message.id, opts.turnId)));
  // A `continued` row is the back half of a turn, not a turn of its own.
  if (!row || row.role !== 'assistant' || row.status === 'continued') {
    return null;
  }
  const turn = { conversationId: conversation.id, turnId: opts.turnId };
  if (row.status !== 'truncated') {
    return { ...turn, status: progressOf(row.status), reply: row.content };
  }

  const before = withoutCutNotice(row.content);
  const rest = await linkedRestOfCut(conversation.id, opts.turnId)
    ?? (row.settled ? null : await legacyRestOfCut(conversation.id, opts.turnId));
  if (rest?.status === 'failed') {
    return { ...turn, status: 'failed', reply: before };
  }
  if (rest) {
    return { ...turn, status: 'complete', reply: joinHalves(before, rest.content) };
  }
  if (row.settled) {
    return { ...turn, status: 'complete', reply: before };
  }
  return { ...turn, status: row.lost ? 'failed' : 'answering', reply: before };
}
