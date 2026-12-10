import { NextResponse } from 'next/server';
import { readTurn } from '@/services/chat/turnReadback';
import { authApi, isErrorResponse, jsonError, readSerialIdParam } from '../../../../_shared';

/**
 * GET /api/v1/conversations/[id]/turns/[turnId]
 *
 * One agent turn of a conversation: whether it is still running and the
 * agent's whole text so far. Read it after `ask_workspace` came back
 * `truncated`, with the `conversationId` and `turnId` it returned, until the
 * turn is done.
 *
 * Answers `{ conversationId, turnId, status, reply }`. `status` is
 * `answering` (still running, including after a time limit cut the first
 * reply), `complete` or `failed`. `reply` joins the text before the cut and
 * the rest, without the cut-off notice; on `failed` it is the text written
 * before the failure. A cut turn with no recorded end, older than the
 * longest a turn may run in this process, reads `failed`; that `failed` is
 * provisional, because a turn on the agent container has no such deadline
 * and reads `complete` if its end arrives later. 404 when the conversation
 * is not the caller's workspace's or the turn is not one of its agent turns;
 * 400 when either id is not a whole number from 0 to 2147483647.
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 * @param ctx - Route params.
 * @param ctx.params - `{ id, turnId }`.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string; turnId: string }> }) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const params = await ctx.params;
  const conversationId = readSerialIdParam(params.id, 'conversation');
  if (isErrorResponse(conversationId)) {
    return conversationId;
  }
  const turnId = readSerialIdParam(params.turnId, 'turn');
  if (isErrorResponse(turnId)) {
    return turnId;
  }
  const turn = await readTurn({
    orgId: caller.orgId,
    conversationId,
    turnId,
    ...(caller.source === 'session' ? { viewerId: caller.actorId } : {}),
  });
  if (!turn) {
    return jsonError('NOT_FOUND', 'turn not found', 404);
  }
  return NextResponse.json(turn);
}
