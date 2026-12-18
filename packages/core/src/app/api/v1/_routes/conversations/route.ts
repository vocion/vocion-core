import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isConversationCursor, listEndUserConversations } from '@/services/chat/endUserHistory';
import { authApi, isErrorResponse, jsonError, requireCapability } from '../_shared';
import { describeQueryProblems, EndUserIdQueryField, optionalQueryValue, PageLimitQueryField } from './endUserQuery';

const ListQuery = z.object({
  endUserId: EndUserIdQueryField,
  before: z.string().refine(isConversationCursor, 'before must be the nextCursor of an earlier page').optional(),
  limit: PageLimitQueryField.optional(),
});

/**
 * GET /api/v1/conversations?endUserId=…&before=…&limit=…
 *
 * One end user's conversations in this workspace, most recently changed first,
 * so an app can show the person their past chats. A conversation is theirs
 * when an `ask_workspace` that named them as `end_user_id` opened or claimed it
 * (`conversation.end_user_id`). The list is the workspace's and the end
 * user's, never the token's: any token of the workspace lists the same
 * conversations, so the history outlives the token that started it. Send only
 * the id of the person signed in to your app, from your backend's session.
 * `endUserId` travels in the URL, where request logs keep it, so make it your
 * app's opaque id for the person, never an email, phone number or name.
 *
 * Answers 200 with `{ conversations, nextCursor }`. Each conversation is
 * `{ id, title, messageCount, createdAt, updatedAt }` (times ISO 8601 in UTC),
 * ordered by `updatedAt`, then `id`, both newest first. `updatedAt` moves on
 * any change to the conversation (a message, a title, an end user claiming it,
 * being marked ended). `nextCursor` is null on the last page; otherwise pass
 * it as `before` for the next. A conversation that changes while you page
 * moves to the top, so it is not on a later page. No conversations is
 * `{ conversations: [], nextCursor: null }`, never a 404. Read one with
 * `GET /api/v1/conversations/:id/messages`.
 * A missing or blank `endUserId` (or one holding a NUL character), a `limit`
 * that is not a whole number from 1, or a `before` this API did not return
 * answers 400 `VALIDATION_FAILED`.
 *
 * Query parameters:
 * - `endUserId` — required. Your app's id for the person, the `end_user_id` it sends to `ask_workspace`. Trimmed, at most 200 characters.
 * - `before` — the `nextCursor` of the previous page. Leave it out for the first.
 * - `limit` — at most this many conversations, at least 1 (default 20, at most 50).
 *
 * Requires the `read_conversations` capability.
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 */
export async function GET(req: Request) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const denied = requireCapability(caller, 'read_conversations');
  if (denied) {
    return denied;
  }
  const url = new URL(req.url);
  const parsed = ListQuery.safeParse({
    endUserId: url.searchParams.get('endUserId') ?? '',
    before: optionalQueryValue(url.searchParams.get('before')),
    limit: optionalQueryValue(url.searchParams.get('limit')),
  });
  if (!parsed.success) {
    return jsonError('VALIDATION_FAILED', describeQueryProblems(parsed.error), 400);
  }
  return NextResponse.json(await listEndUserConversations({ orgId: caller.orgId, ...parsed.data }));
}
