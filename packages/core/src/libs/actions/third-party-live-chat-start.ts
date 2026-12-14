/**
 * `third_party_live_chat.start`: the "Chat with a rep" card. An end user taps it and a
 * third-party live chat with a person on the workspace's support desk opens, starting
 * with what they last said in this conversation (AG-3726).
 *
 * WHY A CARD AND NOT THE APP CALLING `/api/v1/third-party-live-chats` ITSELF. The card
 * path already holds what a hand-off needs: the agent offers it with
 * `recommend_action`, the app taps it with `run_workspace_card`, and that tap
 * gets card dedupe, the caller check, the workspace's off switch (its autonomy
 * ladder) and a recorded run, like `zendesk.create_ticket`. Once it has opened,
 * the app reads, sends and ends the chat through `/api/v1/third-party-live-chats` with the
 * `chatId` this returns (`docs/guides/zendesk.md`, "Third-party live chat with a rep").
 *
 * WHAT COMES FROM WHERE. Nothing here is the model's: the input is empty, so an
 * agent can only put the card up, never shape what it does.
 *   - the person is the end user who tapped (`ctx.caller`); a run with no tap
 *     behind it is refused, because a chat is always somebody's;
 *   - the first message is that person's latest message in the conversation the
 *     tap came from (`ctx.origin.conversationId`), cut to the longest message a
 *     chat takes;
 *   - which support desk, and its timeouts, come from the workspace's third-party live chat
 *     source (`services/thirdPartyLiveChat/sources.ts`). No provider is named here.
 *
 * WHY EACH RUN STARTS UNDER A FRESH KEY. `startThirdPartyLiveChat` returns the chat a
 * repeated idempotency key made, whatever its state. A key built from the run
 * alone would hand Try again (a failed run executed once more) the failed chat
 * it is trying to replace. Two starts racing for one person in one
 * conversation still open one chat: the one-open-chat-per-conversation index
 * decides that, not this key. A tap while the person's chat from this
 * conversation is still open gets that chat back (`created: false`).
 *
 * WHAT LEAVES THE WORKSPACE. The result reaches the calling app word for word
 * (`Action.cardRunnable`), so it holds only `chatId`, `state`, `created` and
 * the receipt line. The `chatId` alone reads nothing: every third-party live chat call is
 * scoped by the caller's id too. A precheck refusal reaches the app as well,
 * so it is one plain sentence.
 *
 * WHERE IT OPENED. A chat belongs to the Vocion conversation the tap came
 * from and never spans two, so an app that keeps no chat id finds it again with
 * `GET /api/v1/third-party-live-chats?callerId=&conversationId=`. A tap in a
 * second conversation, while the first one's chat is still open, opens a
 * second chat: each conversation keeps its own messages with the rep.
 */
import type { Action, ActionContext, ActionFailureKind } from './types';
import type { ThirdPartyLiveChatDeps, ThirdPartyLiveChatErrorCode } from '@/services/thirdPartyLiveChat/chats';
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/libs/DB';
import { conversationMessageSchema, conversationSchema } from '@/models/Schema';
import { ThirdPartyLiveChatError } from '@/services/thirdPartyLiveChat/chats';
import { enabledThirdPartyLiveChatSource } from '@/services/thirdPartyLiveChat/sources';
import { MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS, startThirdPartyLiveChat } from '@/services/thirdPartyLiveChat/thirdPartyLiveChat';
import { CardCallerSchema } from './cardRunnable';

export const THIRD_PARTY_LIVE_CHAT_START_ACTION_ID = 'third_party_live_chat.start';

/** No fields: the card carries nothing the model wrote. */
export const thirdPartyLiveChatStartInput = z.object({}).strict();

/** What a tap answers, through `precheck`, when the workspace has no third-party live chat on. The end user may read it. */
export const THIRD_PARTY_LIVE_CHAT_UNAVAILABLE_SENTENCE = 'Live chat with a rep is not available right now.';

/**
 * In front of the code in the error a failed run stores, so `retryableFailure`
 * and `failureKind` read the code back instead of matching the sentence.
 * Example: `third_party_live_chat.start [PROVIDER_UNAVAILABLE] The support desk could not be reached...`.
 */
const STORED_ERROR_PREFIX = `${THIRD_PARTY_LIVE_CHAT_START_ACTION_ID} [`;

/**
 * The failures a repeat can fix with nothing to undo first: the desk was busy
 * or unreachable (the failed chat was marked failed and its conversation
 * closed, so a repeat opens a new one), or another start for the same person
 * was being made at that moment.
 */
const RETRYABLE_CODES: ReadonlySet<ThirdPartyLiveChatErrorCode> = new Set(['PROVIDER_UNAVAILABLE', 'START_IN_PROGRESS']);

/** What the chat the tap opened (or found) is, as the calling app reads it. */
export type ThirdPartyLiveChatStartResult = {
  chatId: number;
  state: string;
  /** False when the person already had a chat open, which is the one returned. */
  created: boolean;
  receipt: { text: string };
};

/**
 * The person's latest message in a conversation, or null when they have said
 * nothing there. Scoped to the workspace, so another workspace's conversation
 * id reads nothing.
 * @param orgId - The workspace.
 * @param conversationId - The conversation the tap came from.
 */
export async function latestPersonMessage(orgId: string, conversationId: number): Promise<string | null> {
  const [latest] = await db
    .select({ content: conversationMessageSchema.content })
    .from(conversationMessageSchema)
    .innerJoin(conversationSchema, eq(conversationSchema.id, conversationMessageSchema.conversationId))
    .where(and(
      eq(conversationSchema.orgId, orgId),
      eq(conversationMessageSchema.conversationId, conversationId),
      eq(conversationMessageSchema.role, 'user'),
    ))
    .orderBy(desc(conversationMessageSchema.id))
    .limit(1);
  const text = latest?.content.trim() ?? '';
  return text.length > 0 ? cutToChatLength(text) : null;
}

/**
 * Text no longer than a chat message may be, never split inside a surrogate pair.
 * @param text - The person's message.
 */
function cutToChatLength(text: string): string {
  const cut = text.slice(0, MAX_THIRD_PARTY_LIVE_CHAT_MESSAGE_CHARS);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * The third-party live chat code a failed run's stored error carries, or null for an
 * error this action did not write that way.
 * @param error - `action_run.error`.
 */
export function thirdPartyLiveChatCodeOf(error: string): ThirdPartyLiveChatErrorCode | null {
  if (!error.startsWith(STORED_ERROR_PREFIX)) {
    return null;
  }
  const end = error.indexOf(']', STORED_ERROR_PREFIX.length);
  return end === -1 ? null : error.slice(STORED_ERROR_PREFIX.length, end) as ThirdPartyLiveChatErrorCode;
}

/**
 * Whether a failed run may run again at once on the next tap.
 * @param error - `action_run.error`.
 */
export function isRetryableThirdPartyLiveChatStartFailure(error: string): boolean {
  const code = thirdPartyLiveChatCodeOf(error);
  return code !== null && RETRYABLE_CODES.has(code);
}

/**
 * The kind of failure an agent is told about, when an admin or a wait can fix it.
 * @param error - `action_run.error`.
 */
export function thirdPartyLiveChatStartFailureKind(error: string): ActionFailureKind | null {
  const code = thirdPartyLiveChatCodeOf(error);
  if (code === 'THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED') {
    return 'not_authorized';
  }
  if (code === 'PROVIDER_UNAVAILABLE') {
    return 'unavailable';
  }
  return null;
}

/**
 * Open the tapping person's third-party live chat. The action's `execute`, with the
 * network injectable for tests.
 * @param ctx - The run's context: the tap's caller, its conversation and run.
 * @param deps - The third-party live chat network and clock; the real ones by default.
 */
export async function startThirdPartyLiveChatForTap(ctx: ActionContext, deps: ThirdPartyLiveChatDeps = {}): Promise<ThirdPartyLiveChatStartResult> {
  if (!ctx.caller) {
    throw new Error(`${THIRD_PARTY_LIVE_CHAT_START_ACTION_ID} runs only from an end user's tap (run_workspace_card), because the chat is that person's. This run has no tap behind it.`);
  }
  const conversationId = ctx.origin?.conversationId;
  if (typeof conversationId !== 'number') {
    throw new TypeError(`${THIRD_PARTY_LIVE_CHAT_START_ACTION_ID} needs the conversation the tap came from, and this run has none.`);
  }
  const message = await latestPersonMessage(ctx.orgId, conversationId);
  if (!message) {
    throw new Error(`${THIRD_PARTY_LIVE_CHAT_START_ACTION_ID} opens the chat with the person's latest message, and conversation ${conversationId} has none from them.`);
  }
  const idempotencyKey = `action-run:${ctx.runId ?? 'none'}:${randomUUID()}`;
  try {
    const { created, chat } = await startThirdPartyLiveChat({ orgId: ctx.orgId, caller: ctx.caller, idempotencyKey, message, conversationId }, deps);
    return {
      chatId: chat.chatId,
      state: chat.state,
      created,
      receipt: { text: created ? 'Live chat opened' : 'Live chat already open' },
    };
  } catch (error) {
    if (error instanceof ThirdPartyLiveChatError) {
      // The sentence is already written for the person; the code in front is for this action's failure readers.
      throw new Error(`${STORED_ERROR_PREFIX}${error.code}] ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export const thirdPartyLiveChatStartAction: Action<typeof thirdPartyLiveChatStartInput> = {
  id: THIRD_PARTY_LIVE_CHAT_START_ACTION_ID,
  name: 'Chat with a rep',
  // Short: the agent's ACTIONS block carries it on every surface, because that
  // block is cached per agent (`services/agents/harness.ts`), not per turn.
  description: 'Hand the conversation to a person in a third-party live chat: open a chat with a rep on the workspace\'s support desk for the end user who taps the card, starting with their latest message here. action_input is always {}. Only in a chat an app started for its end user (ask_workspace) and while third-party live chat is on: recommend_action refuses it anywhere else. A person has one open chat per conversation.',
  inputSchema: thirdPartyLiveChatStartInput,
  // The person tapping "Chat with a rep" is the request: the chat opens at once, not after someone in Review says yes.
  cardRunnable: { callerSchema: CardCallerSchema, tapIsApproval: true, tapOnly: true },
  retryableFailure: isRetryableThirdPartyLiveChatStartFailure,
  failureKind: thirdPartyLiveChatStartFailureKind,
  grant: 'start_third_party_live_chat',
  external: true,
  async precheck(ctx) {
    const source = await enabledThirdPartyLiveChatSource(ctx.orgId);
    return source ? undefined : THIRD_PARTY_LIVE_CHAT_UNAVAILABLE_SENTENCE;
  },
  async execute(ctx) {
    return startThirdPartyLiveChatForTap(ctx);
  },
};
