/**
 * Asking the server for a stored credential's values, and the sentence each
 * failure puts on screen. Shared by the API credentials table and the source
 * credential dialog (`CredentialReveal.tsx` holds the components), so both say
 * the same thing for the same failure.
 */

import { ORPCError } from '@orpc/client';
import { client } from '@/libs/Orpc';
import { API_ERROR_CODE, UNREADABLE_CREDENTIAL_MESSAGE } from '@/types/ApiError';

/**
 * The message a failed call is allowed to put on screen, or null when it has
 * none worth showing.
 *
 * The reveal route sends back exactly one kind of readable failure: a bad
 * request whose message it authored — the vault explaining that a credential
 * cannot be decrypted with the key this deployment holds. Every other refusal
 * it makes carries a flat sentence instead, and everything that never reached
 * the handler (a session that expired, a role check, a transport failure)
 * carries wording written for a log rather than for this row.
 *
 * Trusting the code rather than the presence of a message is what keeps the
 * second group off the page.
 * @param error - Whatever the call rejected with.
 */
export function messageTheRouteVouchedFor(error: unknown): string | null {
  // No empty-message case to guard: an ORPCError given none falls back to its
  // own code as the message, so there is nothing here that can render blank.
  if (error instanceof ORPCError && error.code === API_ERROR_CODE.BAD_REQUEST) {
    return error.message;
  }
  return null;
}

/**
 * The sentence to show when the server declines to reveal a credential.
 *
 * None of these is an error the admin caused, so each one says what is true of
 * that credential rather than apologising for a failure.
 * @param status - The refusal the reveal route returned.
 */
export function revealRefusalMessage(status: 'not-found' | 'minted'): string {
  // `minted` is a defensive case rather than one a click normally reaches: the
  // show button only renders for a row the list already said is revealable. It
  // is still worth a real sentence, because a tab left open while the token was
  // revoked and re-created elsewhere can get here.
  if (status === 'minted') {
    return 'Issued before tokens were stored encrypted — only a hash exists. Revoke it and create a new one to get a token you can read back.';
  }
  return 'This credential no longer exists. Reload the page.';
}

/** What one reveal ended in: the values, or the sentence to show instead. */
export type RevealOutcome
  = | { status: 'ok'; values: Record<string, string> }
    /**
     * `retryable` is true only for a failure a second try might not meet
     * (see {@link isWorthRetrying}). Every other refusal carries its own next
     * step (reload the page, revoke and re-create, fix the vault key) or is
     * one a retry would meet again (a session that ended, a role taken away).
     */
    | { status: 'refused'; message: string; retryable: boolean };

/**
 * Ask the server for one credential's values.
 *
 * Every failure comes back as a sentence fit for the screen, chosen the same
 * way on every surface: a refusal by its status, a vault failure in the route's
 * own words, anything else as a flat "Could not read that key."
 * ({@link UNREADABLE_CREDENTIAL_MESSAGE}).
 * @param tokenId - The credential row.
 */
export async function revealStoredCredentialValues(tokenId: string): Promise<RevealOutcome> {
  try {
    const result = await client.apiTokens.revealPlatformKey({ tokenId });
    if (result.status === 'ok') {
      return { status: 'ok', values: result.values };
    }
    return { status: 'refused', message: revealRefusalMessage(result.status), retryable: false };
  } catch (err) {
    console.error('[CredentialReveal] could not reveal key', err);
    const vouched = messageTheRouteVouchedFor(err);
    return { status: 'refused', message: vouched ?? UNREADABLE_CREDENTIAL_MESSAGE, retryable: isWorthRetrying(err) };
  }
}

/** The codes a second try meets again: who is asking, and for what, are unchanged. */
const REFUSALS_A_RETRY_MEETS_AGAIN: ReadonlySet<string> = new Set([
  API_ERROR_CODE.UNAUTHORIZED,
  API_ERROR_CODE.FORBIDDEN,
  API_ERROR_CODE.NOT_FOUND,
]);

/**
 * Whether a failed reveal might succeed if asked again.
 *
 * Yes for a call that never got an answer (a dropped connection), for a server
 * failure, and for the route's own "could not read" sentence, which it gives
 * for a database or vault error it could not explain. No for a reason the
 * vault gave (a key this server does not hold stays not held), and for a
 * session that ended, a role taken away or a row that is gone.
 * @param error - Whatever the reveal call rejected with.
 */
function isWorthRetrying(error: unknown): boolean {
  if (!(error instanceof ORPCError)) {
    return true;
  }
  if (error.code === API_ERROR_CODE.BAD_REQUEST) {
    return error.message === UNREADABLE_CREDENTIAL_MESSAGE;
  }
  return !REFUSALS_A_RETRY_MEETS_AGAIN.has(error.code);
}
