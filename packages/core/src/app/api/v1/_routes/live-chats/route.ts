import { NextResponse } from 'next/server';
import { z } from 'zod';
import { CardCallerSchema } from '@/libs/actions/cardRunnable';
import { LiveChatError, liveChatHttpStatus, MAX_LIVE_CHAT_MESSAGE_CHARS, startLiveChat } from '@/services/liveChat/liveChat';
import { authApi, isErrorResponse, jsonError, readJsonBody } from '../_shared';

const StartBody = z.object({
  caller: CardCallerSchema,
  idempotencyKey: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(MAX_LIVE_CHAT_MESSAGE_CHARS).optional(),
});

/**
 * POST /api/v1/live-chats  { caller, idempotencyKey, message? }
 *
 * Ask for a human rep for one of the app's end users: opens a live chat that a
 * rep answers from Zendesk Agent Workspace (`services/liveChat/liveChat.ts`).
 * `caller` is `{ id, name, email? }` as the app knows the person. A start
 * repeated with the same `idempotencyKey` returns the chat that key opened,
 * and a start while the person already has a chat waiting or connected
 * returns that chat, so a double tap never opens two tickets. `message`, when
 * given, is posted once a new chat is with Agent Workspace; a start that
 * returns an existing chat posts nothing, so send it with
 * `POST /api/v1/live-chats/:id/messages`. A key keeps its chat even after the
 * start failed: to try again, start with a new `idempotencyKey`.
 *
 * Answers 201 with `{ created: true, chat }` for a new chat and 200 with
 * `{ created: false, chat }` for one that already existed. Poll
 * `GET /api/v1/live-chats/:id` for the rep's replies. Failures: 400
 * `VALIDATION_FAILED` for a bad body; 409 `LIVE_CHAT_OFF` when live chat is not
 * on for the workspace (`liveChat.enabled` on its zendesk source) and 409
 * `LIVE_CHAT_NOT_CONFIGURED` when its source has no usable Conversations API
 * key; 502 `ZENDESK_REFUSED` when Zendesk refused to open the chat and 503
 * `ZENDESK_UNAVAILABLE` when it could not be reached. A 502 or 503 from a
 * start carries the failed chat's id in `details.chatId`.
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 */
export async function POST(req: Request) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const body = await readJsonBody(req);
  if (isErrorResponse(body)) {
    return body;
  }
  const parsed = StartBody.safeParse(body);
  if (!parsed.success) {
    return jsonError('VALIDATION_FAILED', parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '), 400);
  }
  try {
    const started = await startLiveChat({ orgId: caller.orgId, ...parsed.data });
    if (started.created) {
      return NextResponse.json(started, { status: 201 });
    }
    return NextResponse.json(started, { status: 200 });
  } catch (err) {
    if (err instanceof LiveChatError) {
      return jsonError(err.code, err.message, liveChatHttpStatus(err.code), { chatId: err.chatId });
    }
    throw err;
  }
}
