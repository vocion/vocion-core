/**
 * One agent turn of a conversation, read back from the rows it wrote — for a
 * caller that started a turn it could not wait for (`ask_workspace` past its
 * time limit) and wants the whole answer once it exists.
 *
 * A turn cut at a surface's limit is stored as two rows (`workspaceTurn.ts`):
 * the `truncated` row (the text so far plus core's cut-off notice; its id is
 * the `turnId` the caller holds), then — when the run ends — a `continued`
 * row with the rest, or a `failed` row saying the rest never came. The second
 * row is the first `continued` or `failed` assistant row after the first, so
 * two cut turns running at once in ONE conversation could be paired the wrong
 * way round; `ask_workspace` callers wait for a turn before asking the next.
 *
 * When the run ends without adding text after the cut, no second row is
 * written, so such a turn reads as `answering` for good.
 */

import type { TurnStatus } from './turnStatus';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { conversationMessageSchema } from '@/models/Schema';
import { getConversation } from '@/services/ConversationService';
import { withoutCutNotice } from './cutNotice';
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
  const [after] = await db
    .select({ content: conversationMessageSchema.content, status: conversationMessageSchema.status })
    .from(conversationMessageSchema)
    .where(and(
      eq(conversationMessageSchema.conversationId, conversation.id),
      eq(conversationMessageSchema.role, 'assistant'),
      gt(conversationMessageSchema.id, opts.turnId),
      inArray(conversationMessageSchema.status, ['continued', 'failed']),
    ))
    .orderBy(asc(conversationMessageSchema.id))
    .limit(1);
  if (!after) {
    return { ...turn, status: 'answering', reply: before };
  }
  if (after.status === 'failed') {
    return { ...turn, status: 'failed', reply: before };
  }
  return { ...turn, status: 'complete', reply: joinHalves(before, after.content) };
}
