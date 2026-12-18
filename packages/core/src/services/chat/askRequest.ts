/**
 * The retry key on `ask_workspace` (`idempotency_key`): a send the calling
 * app repeats runs the turn once.
 *
 * Why it exists. A calling app retries a send when its own request failed or
 * timed out, and by then the turn may already have run: the end user's
 * message saved, the reply written, the model paid for. Run again, the retry
 * saves the message a second time and pays for a second answer, and on the
 * first message of a chat it opens a second conversation. The app sends its
 * own id for the send, and this module turns it into one `ask_request` row.
 *
 * The shape. The first call inserts the row (`running`) and runs the turn;
 * the unique index on `(org_id, actor_id, idempotency_key)` makes two calls at
 * once insert one row, so the database decides who runs, not a read in the
 * app (`startThirdPartyLiveChat` uses the same insert-then-read-the-winner).
 * Every later call with the key reads the row:
 * - `answered`: the stored result, returned unchanged. Nothing runs and
 *   nothing is charged. A reply cut at the time limit (`truncated`) counts.
 * - `running`, younger than twice the turn limit: refused, ASK_UNDERWAY.
 * - `failed`, or `running` but older than that (the process died): taken over
 *   by raising `attempt`, and the turn runs again on the saved conversation
 *   and the saved message, so no second message row is written.
 * - a different message, conversation, agent, display text or end user:
 *   refused, IDEMPOTENCY_KEY_REUSED, so a reused key never hands one end user
 *   another's reply.
 *
 * What breaks if it is "simplified". Checking for an earlier row with a read
 * before the insert lets two sends at once both run. Dropping `attempt` from
 * the writes lets a slow first attempt that finally finishes overwrite the
 * result of the attempt that took it over.
 *
 * Refusals are returned as kinds, not thrown: the error type lives in
 * `workspaceTurn.ts`, which imports this module.
 */

import type { AskWorkspaceResult } from '@/services/chat/workspaceTurn';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { askRequestSchema } from '@/models/Schema';

/** The longest `idempotency_key` a caller may send. */
export const MAX_IDEMPOTENCY_KEY_CHARS = 200;

/** A claimed row: which one, and which attempt at it this call is. */
export type AskRequestHold = { requestId: number; attempt: number };

/** What a call with a key may do. */
export type AskRequestClaim
  /** First call with this key: run the turn as usual. */
  = | { kind: 'new'; hold: AskRequestHold }
  /** An earlier attempt failed or died: run again, on what it saved. */
    | { kind: 'rerun'; hold: AskRequestHold; conversationId: number | null; userMessageId: number | null }
  /** Already answered: hand back this result. */
    | { kind: 'answered'; result: AskWorkspaceResult }
  /** Another call with this key is running the turn now. */
    | { kind: 'underway' }
  /** The key was sent before with a different ask or end user. */
    | { kind: 'reused' };

/** What a call asked, as far as the key's fingerprint goes. */
export type AskFingerprintInput = {
  message: string;
  conversationId: number | undefined;
  agentSlug: string | undefined;
  displayText: string | undefined;
};

/**
 * A hash of what was asked, so a key sent again with a different ask is told
 * apart from a retry. The message is the trimmed one the turn runs on.
 * @param input - The ask.
 * @returns The sha256, hex.
 */
export function askFingerprintOf(input: AskFingerprintInput): string {
  const parts = [input.message, input.conversationId ?? null, input.agentSlug?.trim() || null, input.displayText ?? null];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

type AskRequestRow = typeof askRequestSchema.$inferSelect;

/**
 * Claim the key for this call, or say what to do instead. See the module
 * comment for each outcome.
 * @param input - The call.
 * @param input.orgId - The workspace.
 * @param input.actorId - The token asking (`token:<id>`).
 * @param input.idempotencyKey - The caller's id for this send.
 * @param input.endUserId - The `end_user_id` the ask names, if any.
 * @param input.fingerprint - {@link askFingerprintOf} of the ask.
 * @param input.staleAfterMs - How old a `running` row must be before it is taken over.
 * @param input.now - The current time.
 */
export async function claimAskRequest(input: {
  orgId: string;
  actorId: string;
  idempotencyKey: string;
  endUserId: string | undefined;
  fingerprint: string;
  staleAfterMs: number;
  now: Date;
}): Promise<AskRequestClaim> {
  const [inserted] = await db.insert(askRequestSchema).values({
    orgId: input.orgId,
    actorId: input.actorId,
    idempotencyKey: input.idempotencyKey,
    endUserId: input.endUserId ?? null,
    fingerprint: input.fingerprint,
    state: 'running',
    createdAt: input.now,
    updatedAt: input.now,
  }).onConflictDoNothing().returning({ id: askRequestSchema.id, attempt: askRequestSchema.attempt });
  if (inserted) {
    return { kind: 'new', hold: { requestId: inserted.id, attempt: inserted.attempt } };
  }

  const [earlier] = await db.select().from(askRequestSchema).where(and(
    eq(askRequestSchema.orgId, input.orgId),
    eq(askRequestSchema.actorId, input.actorId),
    eq(askRequestSchema.idempotencyKey, input.idempotencyKey),
  ));
  if (!earlier) {
    // The conflicting row was there for the insert and gone for the read (its
    // conversation was deleted in between). A repeat a moment later claims afresh.
    return { kind: 'underway' };
  }
  return claimEarlierRequest(earlier, input);
}

/**
 * Decide a call whose key already has a row.
 * @param earlier - The row as read.
 * @param input - The call.
 * @param input.endUserId - The `end_user_id` the ask names, if any.
 * @param input.fingerprint - {@link askFingerprintOf} of the ask.
 * @param input.staleAfterMs - How old a `running` row must be before it is taken over.
 * @param input.now - The current time.
 */
async function claimEarlierRequest(
  earlier: AskRequestRow,
  input: { endUserId: string | undefined; fingerprint: string; staleAfterMs: number; now: Date },
): Promise<AskRequestClaim> {
  if (earlier.fingerprint !== input.fingerprint || earlier.endUserId !== (input.endUserId ?? null)) {
    return { kind: 'reused' };
  }
  if (earlier.state === 'answered' && earlier.resultJson) {
    return { kind: 'answered', result: earlier.resultJson };
  }
  const stillRunning = earlier.state === 'running' && input.now.getTime() - earlier.updatedAt.getTime() < input.staleAfterMs;
  if (stillRunning) {
    return { kind: 'underway' };
  }
  // Failed, or running past any turn's limit: take it over. Only one caller
  // raises the attempt it read, and only from the state it read: an attempt
  // that answered between the read and this write keeps its answer, and the
  // caller is told the ask is underway (its next repeat replays the answer).
  const [taken] = await db.update(askRequestSchema)
    .set({ state: 'running', attempt: earlier.attempt + 1, updatedAt: input.now })
    .where(and(eq(askRequestSchema.id, earlier.id), eq(askRequestSchema.attempt, earlier.attempt), eq(askRequestSchema.state, earlier.state)))
    .returning({ attempt: askRequestSchema.attempt });
  if (!taken) {
    return { kind: 'underway' };
  }
  return {
    kind: 'rerun',
    hold: { requestId: earlier.id, attempt: taken.attempt },
    conversationId: earlier.conversationId,
    userMessageId: earlier.userMessageId,
  };
}

/**
 * Write down what the turn has saved so far, so a rerun answers it rather than
 * saving it again. Ignored when a later attempt has taken the row over.
 * @param hold - This call's claim.
 * @param progress - The conversation and, once saved, the end user's message.
 * @param progress.conversationId - The conversation the turn runs in.
 * @param progress.userMessageId - The end user's message row.
 * @param now - The current time.
 */
export async function recordAskProgress(hold: AskRequestHold, progress: { conversationId: number; userMessageId?: number }, now: Date): Promise<void> {
  await db.update(askRequestSchema)
    .set({
      conversationId: progress.conversationId,
      ...(progress.userMessageId !== undefined ? { userMessageId: progress.userMessageId } : {}),
      updatedAt: now,
    })
    .where(and(eq(askRequestSchema.id, hold.requestId), eq(askRequestSchema.attempt, hold.attempt)));
}

/**
 * The turn answered: keep the result for any repeat. Ignored when a later
 * attempt has taken the row over.
 * @param hold - This call's claim.
 * @param result - What the call returned.
 * @param now - The current time.
 */
export async function finishAskRequest(hold: AskRequestHold, result: AskWorkspaceResult, now: Date): Promise<void> {
  await db.update(askRequestSchema)
    .set({ state: 'answered', resultJson: result, updatedAt: now })
    .where(and(eq(askRequestSchema.id, hold.requestId), eq(askRequestSchema.attempt, hold.attempt)));
}

/**
 * The turn was refused or failed: a repeat may take the row over and run it
 * again. Ignored when a later attempt has taken the row over.
 * @param hold - This call's claim.
 * @param now - The current time.
 */
export async function failAskRequest(hold: AskRequestHold, now: Date): Promise<void> {
  await db.update(askRequestSchema)
    .set({ state: 'failed', updatedAt: now })
    .where(and(eq(askRequestSchema.id, hold.requestId), eq(askRequestSchema.attempt, hold.attempt)));
}
