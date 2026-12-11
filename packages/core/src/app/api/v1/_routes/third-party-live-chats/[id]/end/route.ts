import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ThirdPartyLiveChatError, thirdPartyLiveChatHttpStatus } from '@/services/thirdPartyLiveChat/chats';
import { endThirdPartyLiveChat } from '@/services/thirdPartyLiveChat/thirdPartyLiveChat';
import { authApi, isErrorResponse, jsonError, readIdParam, readJsonBody } from '../../../_shared';

const EndBody = z.object({ callerId: z.string().trim().min(1).max(200) });

/**
 * POST /api/v1/third-party-live-chats/[id]/end  { callerId }
 *
 * The person ends the chat, whether a rep has answered yet or not. The chat
 * ends at once (`endedReason: user`). Vocion first posts a note in the
 * conversation telling the rep the customer left, then asks the support desk
 * to close its conversation (Zendesk: `releaseControl`, which leaves the rep's
 * ticket open, so the note is how the rep knows); if the desk cannot be
 * reached for that, the third-party live chat sweep retries the close.
 * Ending a chat that has already ended changes nothing. Answers `{ chat }`.
 * A chat this caller did not start, or an id that names no chat, answers 404
 * `CHAT_NOT_FOUND`; a missing `callerId`, 400 `VALIDATION_FAILED`.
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
  const parsed = EndBody.safeParse(body);
  if (!parsed.success) {
    return jsonError('VALIDATION_FAILED', 'callerId is required', 400);
  }
  try {
    return NextResponse.json({ chat: await endThirdPartyLiveChat({ orgId: caller.orgId, callerId: parsed.data.callerId, chatId: id }) });
  } catch (err) {
    if (err instanceof ThirdPartyLiveChatError) {
      return jsonError(err.code, err.message, thirdPartyLiveChatHttpStatus(err.code));
    }
    throw err;
  }
}
