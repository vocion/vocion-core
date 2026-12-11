import { NextResponse } from 'next/server';
import { z } from 'zod';
import { CardCallerSchema } from '@/libs/actions/cardRunnable';
import { ThirdPartyLiveChatError, thirdPartyLiveChatHttpStatus } from '@/services/thirdPartyLiveChat/chats';
import { MAX_THIRD_PARTY_LIVE_CHAT_ID, MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS, startThirdPartyLiveChat, thirdPartyLiveChatsInConversation } from '@/services/thirdPartyLiveChat/thirdPartyLiveChat';
import { authApi, isErrorResponse, jsonError, readJsonBody } from '../_shared';

const ListQuery = z.object({
  callerId: z.string().trim().min(1, 'callerId is required'),
  conversationId: z.string().regex(/^\d{1,10}$/, 'conversationId must be a whole number').transform(Number).pipe(z.number().int().min(1).max(MAX_THIRD_PARTY_LIVE_CHAT_ID)),
});

const StartBody = z.object({
  caller: CardCallerSchema,
  idempotencyKey: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS),
});

/**
 * POST /api/v1/third-party-live-chats  { caller, idempotencyKey, message }
 *
 * Ask for a human rep for one of the app's end users: opens a third-party live chat that a
 * rep answers from the workspace's support desk, Zendesk Agent Workspace for a
 * zendesk source (`services/thirdPartyLiveChat/thirdPartyLiveChat.ts`).
 * `caller` is `{ id, name, email? }` as the app knows the person. A start
 * repeated with the same `idempotencyKey` returns the chat that key opened,
 * and a start while the person already has a chat started here (one with no
 * Vocion conversation) waiting or connected returns that chat, so a double
 * tap never opens two tickets. A chat opened from a conversation, by a card
 * tap, never blocks or answers a start here. `message` is
 * the person's first message, and is required: it goes into the conversation
 * before the desk's reps get it, because Zendesk's Agent Workspace lets go of
 * a conversation with no messages at once. It is the chat's first message,
 * with its status, in the answer. A start that returns an existing chat posts
 * nothing, so send it with `POST /api/v1/third-party-live-chats/:id/messages`. A key keeps
 * its chat even after the start failed: to try again, start with a new
 * `idempotencyKey`.
 *
 * Answers 201 with `{ created: true, chat }` for a new chat and 200 with
 * `{ created: false, chat }` for one that already existed. Poll
 * `GET /api/v1/third-party-live-chats/:id` for the rep's replies and for the chat ending:
 * nothing calls the app back. Failures: 400
 * `VALIDATION_FAILED` for a bad body; 409 `THIRD_PARTY_LIVE_CHAT_OFF` when third-party live chat is not
 * on for the workspace (`thirdPartyLiveChat.enabled` on its third-party live chat source) and 409
 * `THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED` when that source's credential lacks what third-party live chat
 * needs; 409 `START_IN_PROGRESS` when another start for the same person was
 * being made at the same moment (try again); 502 `PROVIDER_REFUSED` when the
 * support desk refused to open the chat and 503 `PROVIDER_UNAVAILABLE` when it
 * could not be reached. A 502 or 503 from a start carries the failed chat's id
 * in `details.chatId`.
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
    const started = await startThirdPartyLiveChat({ orgId: caller.orgId, ...parsed.data });
    if (started.created) {
      return NextResponse.json(started, { status: 201 });
    }
    return NextResponse.json(started, { status: 200 });
  } catch (err) {
    if (err instanceof ThirdPartyLiveChatError) {
      return jsonError(err.code, err.message, thirdPartyLiveChatHttpStatus(err.code), { chatId: err.chatId });
    }
    throw err;
  }
}

/**
 * GET /api/v1/third-party-live-chats?callerId=…&conversationId=…
 *
 * Find one end user's third-party live chats from one conversation, so an app that keeps
 * no chat id can show the chat in the thread it was asked for from. A chat
 * records its conversation when the person opens it by tapping Chat with a
 * rep (`third_party_live_chat.start`) there; one started with `POST /api/v1/third-party-live-chats`
 * has none, so it is never listed here and is read by its id.
 *
 * Answers 200 with `{ chats }`, oldest first, newest 50 at most, each with
 * `chatId`, `state`, `endedReason`, `error`, `createdAt` and `endedAt` but no
 * messages: read one with `GET /api/v1/third-party-live-chats/:id` for those. The open
 * chat, when there is one, is the last. No chat from that person there is an
 * empty list, never a 404, and so is another person's chat or another
 * workspace's conversation. A missing `callerId`, or a `conversationId` that
 * is not a whole number from 1 to 2147483647, answers 400 `VALIDATION_FAILED`.
 *
 * Query parameters:
 * - `callerId` — required. The app's id for the person, as sent in `caller.id` on the tap.
 * - `conversationId` — required. The conversation the person tapped in.
 *
 * `callerId` is the app's word for who is asking, as on every third-party live chat call:
 * the token is the workspace's, so Vocion cannot tell one end user from
 * another, and the app must send only the id of the person signed in to it.
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 */
export async function GET(req: Request) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const url = new URL(req.url);
  const parsed = ListQuery.safeParse({ callerId: url.searchParams.get('callerId') ?? '', conversationId: url.searchParams.get('conversationId') ?? '' });
  if (!parsed.success) {
    return jsonError('VALIDATION_FAILED', parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '), 400);
  }
  return NextResponse.json({ chats: await thirdPartyLiveChatsInConversation({ orgId: caller.orgId, ...parsed.data }) });
}
