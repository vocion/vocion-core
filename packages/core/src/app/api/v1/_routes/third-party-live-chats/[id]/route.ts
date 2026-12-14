import { NextResponse } from 'next/server';
import { ThirdPartyLiveChatError, thirdPartyLiveChatHttpStatus } from '@/services/thirdPartyLiveChat/chats';
import { getThirdPartyLiveChat, MAX_THIRD_PARTY_LIVE_CHAT_ID, MAX_THIRD_PARTY_LIVE_CHAT_PAGE } from '@/services/thirdPartyLiveChat/thirdPartyLiveChat';
import { authApi, isErrorResponse, jsonError, readIdParam } from '../../_shared';

/**
 * GET /api/v1/third-party-live-chats/[id]?callerId=…&after=…
 *
 * A third-party live chat's state and its messages, in the order they were stored (by
 * `id`; a rep reply keeps the support desk's own time in `createdAt`, so sort
 * by `id`, not by time): what the app polls while the person waits for, then
 * talks to, a rep. Polling is the only way the app learns a rep replied or the
 * chat ended; nothing calls it back. `state` is `waiting` (no rep has answered
 * yet), `connected` (a rep has), `ended` or `failed` (with `error`).
 * `endedReason` says why a chat ended: `user` (the person ended it), `idle`
 * (connected, and no message either way for the source's `thirdPartyLiveChat.idleMinutes`,
 * 15 by default), `no_rep` (no rep answered within `thirdPartyLiveChat.waitingMinutes`,
 * 60 by default) or `rep` (the rep closed it). Pass the `cursor` from one read as `after`
 * on the next to get only newer messages. The cursor never moves past a message
 * still `pending`, so a read can repeat a message already seen, with its final
 * status: replace it by `id`. A chat belongs to the person who
 * started it: another `callerId`, like an id that names no chat, answers 404
 * `CHAT_NOT_FOUND`. A bad query parameter answers 400 `VALIDATION_FAILED`.
 *
 * Query parameters:
 * - `callerId` — required. The app's id for the person, as sent in `caller.id` on start.
 * - `after` — only messages after this cursor.
 * - `limit` — at most this many messages, at least 1 (default 100, at most 200).
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 * @param ctx - Route params.
 * @param ctx.params - `{ id }`.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const id = readIdParam((await ctx.params).id, 'third-party live chat');
  if (isErrorResponse(id)) {
    return id;
  }
  const url = new URL(req.url);
  const callerId = url.searchParams.get('callerId')?.trim() ?? '';
  if (!callerId) {
    return jsonError('VALIDATION_FAILED', 'callerId is required', 400);
  }
  const after = readNonNegativeInteger(url.searchParams.get('after'));
  const limit = readNonNegativeInteger(url.searchParams.get('limit'));
  if (after === null || limit === null) {
    return jsonError('VALIDATION_FAILED', 'after and limit must be whole numbers', 400);
  }
  if (limit === 0) {
    return jsonError('VALIDATION_FAILED', 'limit must be at least 1', 400);
  }
  if (after !== undefined && after > MAX_THIRD_PARTY_LIVE_CHAT_ID) {
    return jsonError('VALIDATION_FAILED', `after must be at most ${MAX_THIRD_PARTY_LIVE_CHAT_ID}`, 400);
  }
  try {
    return NextResponse.json({ chat: await getThirdPartyLiveChat({ orgId: caller.orgId, callerId, chatId: id, after, limit: limit === undefined ? undefined : Math.min(limit, MAX_THIRD_PARTY_LIVE_CHAT_PAGE) }) });
  } catch (err) {
    if (err instanceof ThirdPartyLiveChatError) {
      return jsonError(err.code, err.message, thirdPartyLiveChatHttpStatus(err.code));
    }
    throw err;
  }
}

/**
 * A query value as a whole number: undefined when absent, null when not a number.
 * @param raw - The query value.
 */
function readNonNegativeInteger(raw: string | null): number | undefined | null {
  if (raw === null || raw === '') {
    return undefined;
  }
  return /^\d{1,15}$/.test(raw) ? Number.parseInt(raw, 10) : null;
}
