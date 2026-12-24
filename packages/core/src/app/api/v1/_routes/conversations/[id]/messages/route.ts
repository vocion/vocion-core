import { NextResponse } from 'next/server';
import { z } from 'zod';
import { MAX_SERIAL_ID, readEndUserMessages } from '@/services/chat/endUserHistory';
import { authApi, isErrorResponse, jsonError, readIdParam, requireCapability } from '../../../_shared';
import { describeQueryProblems, EndUserIdQueryField, optionalQueryValue, PageLimitQueryField } from '../../endUserQuery';

const MessagesQuery = z.object({
  endUserId: EndUserIdQueryField,
  after: z.string().regex(/^\d{1,15}$/, 'after must be a whole number').transform(Number).pipe(z.number().int().max(MAX_SERIAL_ID, `after must be at most ${MAX_SERIAL_ID}`)).optional(),
  limit: PageLimitQueryField.optional(),
});

/**
 * GET /api/v1/conversations/[id]/messages?endUserId=…&after=…&limit=…
 *
 * The messages of one end user's conversation, oldest first by `id`, so an app
 * can show the person a past chat. The conversation must be held to this end
 * user (`ask_workspace`'s `end_user_id`): one that does not exist, is in
 * another workspace, is held by no end user, or is held by a different one all
 * answer 404 `CONVERSATION_NOT_FOUND` with the same words, the answer
 * `ask_workspace` gives, so the app cannot tell which. Reading never claims a
 * conversation; only an ask does. `endUserId` travels in the URL, where
 * request logs keep it, so make it your app's opaque id for the person, never
 * an email, phone number or name.
 *
 * Answers 200 with `{ messages, cursor }`. Each message is
 * `{ id, role, content, status, createdAt, cards, externalId, authorName, tap? }`: `role` is `user` (the
 * person), `assistant` (the agent), `tap` (a button the person tapped that
 * made or ran a run: `content` is its label, `tap` is `{ actionId, cardId?,
 * runId, status, outcome, retryable? }`) or `rep` (a support person's public
 * reply on the help desk ticket this chat opened: `content` is their words,
 * `authorName` their name as the desk shows it to end users, never the
 * agent's words); a workspace person's answer to a
 * Decision the agent filed is left out, since it is written for the agent and
 * can carry that person's note. A `user` message's `content` is what the
 * person saw (`ask_workspace` `display_text`) when the app sent one. `status` is how an agent turn ended
 * (`complete`, `truncated` when the rest arrives as a later `continued`
 * message, `running` while it is being answered, `failed` when it never
 * finished, with empty `content`), and null on the person's own messages;
 * `createdAt` is ISO 8601 in UTC; `cards` are the cards that turn put up for the end user, in the
 * shape `ask_workspace` returned them (a button is `{ id, kind: "action", label,
 * actionId, actionLabel?, input, rationale?, draft? }`, a data card
 * `{ id, kind: "data", card, data }`), empty for most messages. `externalId` is
 * your app's own id for a `user` or `tap` message (the `ask_workspace`
 * `idempotency_key`, or the tap's `external_id`), so you can match the copy
 * you drew while sending; null when you sent none and on every other message
 * except a `rep` one, where it is the desk's id for the reply. `authorName`
 * is null on every message but a `rep` one.
 * Pass `cursor` as
 * `after` on the next read to get only newer messages. The cursor never moves
 * past a message still `running`, so a read can repeat a message already seen,
 * with its final text: replace messages by `id`. A bad query parameter answers
 * 400 `VALIDATION_FAILED`.
 *
 * Query parameters:
 * - `endUserId` — required. Your app's id for the person, the `end_user_id` it sends to `ask_workspace`. Trimmed, at most 200 characters.
 * - `after` — only messages after this cursor.
 * - `limit` — at most this many messages, at least 1 (default 100, at most 200).
 *
 * Requires the `read_conversations` capability.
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
  const denied = requireCapability(caller, 'read_conversations');
  if (denied) {
    return denied;
  }
  const id = readIdParam((await ctx.params).id, 'conversation');
  if (isErrorResponse(id)) {
    return id;
  }
  const url = new URL(req.url);
  const parsed = MessagesQuery.safeParse({
    endUserId: url.searchParams.get('endUserId') ?? '',
    after: optionalQueryValue(url.searchParams.get('after')),
    limit: optionalQueryValue(url.searchParams.get('limit')),
  });
  if (!parsed.success) {
    return jsonError('VALIDATION_FAILED', describeQueryProblems(parsed.error), 400);
  }
  const page = await readEndUserMessages({ orgId: caller.orgId, conversationId: id, ...parsed.data });
  if (!page) {
    return jsonError('CONVERSATION_NOT_FOUND', `No conversation ${id} in this workspace.`, 404);
  }
  return NextResponse.json(page);
}
