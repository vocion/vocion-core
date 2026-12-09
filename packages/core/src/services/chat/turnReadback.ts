/**
 * One agent turn of a conversation, read back from the rows it wrote — for a
 * caller that started a turn it could not wait for (`ask_workspace` past its
 * time limit) and wants the whole answer once it exists.
 *
 * A turn cut at a surface's limit is stored as two rows (`workspaceTurn.ts`):
 * the `truncated` row (the text so far plus core's cut-off notice; its id is
 * the `turnId` the caller holds), then — when the run ends — a `continued`
 * row with the rest, or a `failed` row saying the rest never came. Nothing
 * links the second row to the first, and a run that adds no text after the
 * cut (or whose write fails) writes no second row at all. So a second row is
 * paired with a cut turn only when no other cut turn could own it: it is the
 * first second row after the turn, no other cut turn sits between them, and
 * every earlier cut turn of the conversation already has its own second row
 * before this turn. Anything else reads as `answering`: not knowing is said
 * as not finished, never as another turn's text.
 */

import type { TurnStatus } from './turnStatus';
import { and, asc, eq, gt, like, lt, or, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { conversationMessageSchema } from '@/models/Schema';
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

/**
 * The second row of the cut turn `turnId`: its rest, or the row saying the
 * rest never came. Null while it has none, and when the row that could be its
 * rest could as well belong to another cut turn (see the module comment).
 * @param conversationId - The turn's conversation.
 * @param turnId - The cut turn's `truncated` row.
 */
async function restOfCut(conversationId: number, turnId: number): Promise<{ status: string | null; content: string } | null> {
  const message = conversationMessageSchema;
  const isCut = eq(message.status, 'truncated');
  // Only the writer's own `failed` row: a web-chat turn that failed in the
  // same conversation is not the end of this one.
  const isSecondRow = or(
    eq(message.status, 'continued'),
    and(eq(message.status, 'failed'), like(message.content, startsWithPattern(FAILED_AFTER_CUT_HEAD))),
  );
  const ofThisConversation = and(eq(message.conversationId, conversationId), eq(message.role, 'assistant'));

  const [earlier] = await db
    .select({
      cuts: sql<number>`count(*) filter (where ${isCut})`.mapWith(Number),
      secondRows: sql<number>`count(*) filter (where ${isSecondRow})`.mapWith(Number),
    })
    .from(message)
    .where(and(ofThisConversation, lt(message.id, turnId)));
  // An earlier cut turn with no second row yet could own the next one.
  if (!earlier || earlier.cuts !== earlier.secondRows) {
    return null;
  }

  const [next] = await db
    .select({ status: message.status, content: message.content })
    .from(message)
    .where(and(ofThisConversation, gt(message.id, turnId), or(isCut, isSecondRow)))
    .orderBy(asc(message.id))
    .limit(1);
  // Another cut turn came first: the row after it could be either one's.
  if (!next || next.status === 'truncated') {
    return null;
  }
  return next;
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
    .select({ role: conversationMessageSchema.role, content: conversationMessageSchema.content, status: conversationMessageSchema.status })
    .from(conversationMessageSchema)
    .where(and(eq(conversationMessageSchema.conversationId, conversation.id), eq(conversationMessageSchema.id, opts.turnId)));
  // A `continued` row is the back half of a turn, not a turn of its own.
  if (!row || row.role !== 'assistant' || row.status === 'continued') {
    return null;
  }
  const turn = { conversationId: conversation.id, turnId: opts.turnId };
  if (row.status !== 'truncated') {
    return { ...turn, status: progressOf(row.status), reply: row.content };
  }

  const before = withoutCutNotice(row.content);
  const rest = await restOfCut(conversation.id, opts.turnId);
  if (!rest) {
    return { ...turn, status: 'answering', reply: before };
  }
  if (rest.status === 'failed') {
    return { ...turn, status: 'failed', reply: before };
  }
  return { ...turn, status: 'complete', reply: joinHalves(before, rest.content) };
}
