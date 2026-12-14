import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ThirdPartyLiveChatError, thirdPartyLiveChatHttpStatus } from '@/services/thirdPartyLiveChat/chats';
import { MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS, NOT_SENT_SENTENCE, sendThirdPartyLiveChatMessage } from '@/services/thirdPartyLiveChat/thirdPartyLiveChat';
import { authApi, isErrorResponse, jsonError, readIdParam, readJsonBody } from '../../../_shared';

const SendBody = z.object({
  callerId: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS),
});

/**
 * POST /api/v1/third-party-live-chats/[id]/messages  { callerId, text }
 *
 * Send the person's message to the rep. The message is stored before it is
 * sent, so it is in the next read either way. Answers 201 with `{ message }`
 * when the support desk took it. When it did not, answers 502 `MESSAGE_NOT_SENT`
 * with the stored message (`status: failed` and its `error`) in
 * `details.message`; a send that timed out is not retried, because the rep
 * would see it twice, so its error says it may still have arrived. Before it
 * is sent, the support desk is asked whether a rep still holds the
 * conversation; when the desk cannot say, the message is not sent (502
 * `MESSAGE_NOT_SENT`, safe to send again). A chat that has ended answers 409
 * `CHAT_CLOSED`, and so does one the rep had just ended on the desk: that
 * message is kept, failed, and the chat ends with `endedReason: rep`. One
 * still being opened for reps answers 409 `CHAT_NOT_READY` (try again in a
 * moment); one whose source's
 * credential no longer has what third-party live chat needs answers 409
 * `THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED`. A chat this caller did not start, or an id that
 * names no chat, answers 404 `CHAT_NOT_FOUND`; a bad body, 400
 * `VALIDATION_FAILED`.
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 * @param ctx - Route params.
 * @param ctx.params - `{ id }`.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const id = readIdParam((await ctx.params).id, 'third-party live chat');
  if (isErrorResponse(id)) {
    return id;
  }
  const body = await readJsonBody(req);
  if (isErrorResponse(body)) {
    return body;
  }
  const parsed = SendBody.safeParse(body);
  if (!parsed.success) {
    return jsonError('VALIDATION_FAILED', parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '), 400);
  }
  try {
    const message = await sendThirdPartyLiveChatMessage({ orgId: caller.orgId, callerId: parsed.data.callerId, chatId: id, text: parsed.data.text });
    if (message.status === 'failed') {
      return jsonError('MESSAGE_NOT_SENT', message.error ?? NOT_SENT_SENTENCE, 502, { message });
    }
    return NextResponse.json({ message }, { status: 201 });
  } catch (err) {
    if (err instanceof ThirdPartyLiveChatError) {
      return jsonError(err.code, err.message, thirdPartyLiveChatHttpStatus(err.code));
    }
    throw err;
  }
}
