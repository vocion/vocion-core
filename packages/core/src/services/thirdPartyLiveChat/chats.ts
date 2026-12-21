/**
 * What every part of third-party live chat shares: the chat row and its states, the errors
 * callers see, ending a chat, and what a log line may say about a failure.
 * The parts are `thirdPartyLiveChat.ts` (start, send, end, read), `webhook.ts` (rep
 * replies and the rep closing a chat), `sweep.ts` (timeouts and closes still to
 * make) and `close.ts` (closing a conversation on its provider). The design is
 * in `docs/design/third-party-live-chat.md`.
 */
import type { ThirdPartyLiveChatFailure, ThirdPartyLiveChatHttpDeps } from '@/libs/thirdPartyLiveChat/types';
import type { ZendeskDeps } from '@/libs/zendesk/client';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { thirdPartyLiveChatSchema } from '@/models/Schema';

export type ThirdPartyLiveChatState = 'waiting' | 'connected' | 'ended' | 'failed';
/** Why a chat ended: the user ended it, it went quiet (`idle`), no rep answered in time (`no_rep`), or the rep's side closed it. */
export type ThirdPartyLiveChatEndedReason = 'user' | 'idle' | 'no_rep' | 'rep';
/** How a close on the provider settled (`third_party_live_chat.provider_close_outcome`). */
export type ProviderCloseOutcome = 'closed' | 'already_gone' | 'refused' | 'gave_up';

/** The states a chat is still open in. */
export const OPEN_STATES = ['waiting', 'connected'] as const;
/** The states a chat may still need its conversation closed in. */
export const CLOSED_STATES = ['ended', 'failed'] as const;

export type ChatRow = typeof thirdPartyLiveChatSchema.$inferSelect;

/** The network and clocks, injected in tests. */
export type ThirdPartyLiveChatDeps = {
  /** The network a provider's calls use. */
  http?: ThirdPartyLiveChatHttpDeps;
  /** The network the Zendesk Support API calls use, for a ticket reply delivery (`services/handoff/ticketReplies.ts`). */
  zendesk?: ZendeskDeps;
  /** The time stamped on rows and measured against windows. */
  now?: () => Date;
  /** Milliseconds for the sweep's time budget and its close timings; `Date.now` by default. */
  wallClock?: () => number;
};

export type ThirdPartyLiveChatErrorCode
  /** The workspace has no third-party live chat source with `thirdPartyLiveChat.enabled`. */
  = | 'THIRD_PARTY_LIVE_CHAT_OFF'
  /** Third-party live chat is on but the source's credential lacks what its provider needs. */
    | 'THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED'
  /** No chat with this id for this caller in this workspace. */
    | 'CHAT_NOT_FOUND'
  /** The chat has ended or failed. */
    | 'CHAT_CLOSED'
  /** Another start for the same person was being made at the same moment; the provider was not called. Try again. */
    | 'START_IN_PROGRESS'
  /** The chat is still being opened on the provider. */
    | 'CHAT_NOT_READY'
  /** The support desk could not be reached, timed out, failed or rate limited. */
    | 'PROVIDER_UNAVAILABLE'
  /** The support desk refused the call. */
    | 'PROVIDER_REFUSED';

/** A third-party live chat failure, with a sentence a person can read and the chat it concerns, when there is one. */
export class ThirdPartyLiveChatError extends Error {
  readonly code: ThirdPartyLiveChatErrorCode;
  readonly chatId: number | null;
  constructor(code: ThirdPartyLiveChatErrorCode, message: string, chatId: number | null = null) {
    super(message);
    this.name = 'ThirdPartyLiveChatError';
    this.code = code;
    this.chatId = chatId;
  }
}

/** The HTTP status each failure answers with on `/api/v1/third-party-live-chats`. */
const HTTP_STATUS_BY_CODE: Record<ThirdPartyLiveChatErrorCode, number> = {
  THIRD_PARTY_LIVE_CHAT_OFF: 409,
  THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED: 409,
  CHAT_NOT_FOUND: 404,
  CHAT_CLOSED: 409,
  CHAT_NOT_READY: 409,
  START_IN_PROGRESS: 409,
  PROVIDER_UNAVAILABLE: 503,
  PROVIDER_REFUSED: 502,
};

/**
 * The HTTP status for a third-party live chat failure.
 * @param code - The failure.
 */
export function thirdPartyLiveChatHttpStatus(code: ThirdPartyLiveChatErrorCode): number {
  return HTTP_STATUS_BY_CODE[code];
}

/**
 * End an open chat, or do nothing if it is not open. Returns the ended row, or
 * null when another path ended it first.
 * @param chatId - The chat.
 * @param reason - Why.
 * @param now - The time to stamp.
 * @param closedOnProvider - Set when the provider's side is already closed, so the sweep has nothing left to close.
 */
export async function endChat(chatId: number, reason: ThirdPartyLiveChatEndedReason, now: Date, closedOnProvider?: ProviderCloseOutcome): Promise<ChatRow | null> {
  const [ended] = await db.update(thirdPartyLiveChatSchema)
    .set({
      state: 'ended',
      endedReason: reason,
      endedAt: now,
      updatedAt: now,
      ...(closedOnProvider ? { providerClosedAt: now, providerCloseOutcome: closedOnProvider } : {}),
    })
    .where(and(eq(thirdPartyLiveChatSchema.id, chatId), inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES])))
    .returning();
  return ended ?? null;
}

/**
 * `updated_at` for a write that may land on a chat already ended or failed:
 * `now` while the chat is open, and left as it was once it closed. The sweep
 * reads a closed chat whose `updated_at` still equals its `ended_at` as owing a
 * close never tried, and spaces later tries by `updated_at`, so only a close
 * try may move it on a closed chat. Two writes need this: a start that
 * finishes after the sweep failed its chat (`thirdPartyLiveChat.ts`), and a rep reply
 * stored in the late-reply window after the chat ended (`webhook.ts`), which
 * would otherwise make a close a solved ticket left owed wait out the ten
 * minute retry spacing instead of going on the next sweep.
 * @param now - The time to stamp while open.
 */
export function updatedAtWhileOpen(now: Date) {
  return sql`case when ${inArray(thirdPartyLiveChatSchema.state, [...OPEN_STATES])} then ${now.toISOString()}::timestamp else ${thirdPartyLiveChatSchema.updatedAt} end`;
}

/**
 * A chat by id, unscoped: only for rows this module already holds.
 * @param chatId - Our chat id.
 */
export async function chatById(chatId: number): Promise<ChatRow | null> {
  const [chat] = await db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.id, chatId)).limit(1);
  return chat ?? null;
}

/**
 * Whether a state is open.
 * @param state - The stored state.
 */
export function isOpen(state: string): boolean {
  return (OPEN_STATES as readonly string[]).includes(state);
}

/**
 * Now, from the injected clock when there is one.
 * @param deps - Injected for tests.
 */
export function nowOf(deps: ThirdPartyLiveChatDeps): Date {
  return deps.now ? deps.now() : new Date();
}

/**
 * What a log line says about a failure. A provider's own words come from its
 * `failureOf` (with secrets blanked out); this module's errors are written for
 * a person. Anything else, a database error above all, can carry a query's
 * parameters, which hold people's messages and ids, so only its name and code
 * are kept.
 * @param err - What was thrown.
 * @param failure - The provider's reading of it, when a provider call threw it.
 */
export function thirdPartyLiveChatLogDetail(err: unknown, failure?: ThirdPartyLiveChatFailure): string {
  if (failure?.logDetail) {
    return failure.logDetail;
  }
  if (err instanceof ThirdPartyLiveChatError) {
    return err.message;
  }
  if (!(err instanceof Error)) {
    return 'a non-Error value was thrown';
  }
  const code = codeFieldOf(err) ?? codeFieldOf(err.cause);
  return code ? `${err.name} (${code})` : err.name;
}

/**
 * An error's `code`, like a Postgres SQLSTATE or a Node errno name.
 * @param value - An error, or its cause.
 */
function codeFieldOf(value: unknown): string | null {
  const code = (value as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : null;
}
