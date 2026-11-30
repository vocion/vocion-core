/**
 * A Google service account's access token: the JWT-bearer grant (RFC 7523)
 * Google's server-to-server APIs take, signed with the account's own private
 * key. No person signs in, so the connection does not end when someone leaves
 * the company.
 *
 * Tokens are kept in this server's memory per service account, private key and
 * set of scopes, so a replaced key gets a new token and two workspaces never
 * share one.
 */

import type { FetchLike } from '@/libs/connectors/vendorHttp';
import { Buffer } from 'node:buffer';
import { createHash, createSign } from 'node:crypto';
import { pemKey } from '@/libs/connectors/pem';
import { VendorRequestError } from '@/libs/connectors/vendorHttp';
import { logger } from '@/libs/Logger';

export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/** One hour, the longest Google grants a service-account token. */
const TOKEN_LIFETIME_SECONDS = 3600;
/** A cached token is replaced this long before it expires. */
const REFRESH_MARGIN_MS = 5 * 60_000;

export type GoogleServiceAccount = { clientEmail: string; privateKey: string };

const SERVICE_ACCOUNT_EMAIL = /^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/;

/**
 * The service account in a credential's values, or what is wrong with it in
 * words a person acts on. A private key pasted straight out of the JSON key
 * file carries literal `\n` sequences; they are turned back into newlines.
 * @param bag - The decrypted credential values (`clientEmail`, `privateKey`).
 * @param vendor - The connector's name, for the message: "Google Play".
 */
export function serviceAccountFrom(bag: Record<string, unknown> | null | undefined, vendor: string): { ok: true; account: GoogleServiceAccount } | { ok: false; message: string } {
  const read = (key: string) => (typeof bag?.[key] === 'string' ? (bag[key] as string).trim() : '');
  const clientEmail = read('clientEmail');
  const raw = read('privateKey');
  const missing = [!clientEmail && 'service account email', !raw && 'private key'].filter(Boolean);
  if (missing.length > 0) {
    return { ok: false, message: `The ${vendor} credential is missing its ${missing.join(' and ')}. Paste the client_email and private_key values from the service account's JSON key.` };
  }
  if (!SERVICE_ACCOUNT_EMAIL.test(clientEmail)) {
    return { ok: false, message: `The ${vendor} service account email should end in .gserviceaccount.com. Paste the client_email value from the service account's JSON key.` };
  }
  // However it was pasted: literal \n from the JSON, or a line with its breaks dropped.
  const privateKey = pemKey(raw);
  if (!privateKey || !privateKey.startsWith('-----BEGIN PRIVATE KEY-----')) {
    return { ok: false, message: `The ${vendor} private key is not a PEM key. Paste the private_key value from the service account's JSON key, beginning -----BEGIN PRIVATE KEY-----.` };
  }
  return { ok: true, account: { clientEmail, privateKey } };
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function cacheKey(account: GoogleServiceAccount, scope: string): string {
  return createHash('sha256').update(account.clientEmail).update('\0').update(account.privateKey).update('\0').update(scope).digest('hex');
}

/** Drop every cached token. Test seam. */
export function resetServiceAccountTokens(): void {
  tokenCache.clear();
}

/**
 * The signed assertion for one token request.
 * @param account - The service account.
 * @param scope - The scopes, space-separated.
 * @param now - The clock, in ms.
 * @param vendor - For the message when the key cannot sign.
 */
function signAssertion(account: GoogleServiceAccount, scope: string, now: number, vendor: string): string {
  const issuedAt = Math.floor(now / 1000);
  const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64url');
  const header = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64(JSON.stringify({ iss: account.clientEmail, scope, aud: GOOGLE_TOKEN_ENDPOINT, iat: issuedAt, exp: issuedAt + TOKEN_LIFETIME_SECONDS }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  try {
    return `${header}.${claims}.${b64(signer.sign(account.privateKey))}`;
  } catch (cause) {
    // The crypto error can quote key material, so it is logged without it and replaced.
    logger.error('google service account: the stored private key could not sign', { vendor, reason: cause instanceof Error ? cause.name : 'unknown' });
    throw new VendorRequestError(`The stored ${vendor} private key could not sign a request. Paste the private_key value from the service account's JSON key again.`, null, true);
  }
}

/**
 * An access token for the service account at a set of scopes, reused from
 * memory until 5 minutes before it expires.
 * @param account - The service account.
 * @param scopes - The OAuth scopes the calls need.
 * @param opts - Who is asking, and the injected network and clock.
 * @param opts.vendor - The connector's name, for messages: "Google Play".
 * @param opts.fetch - The network; the global one when left out.
 * @param opts.now - The clock, in ms.
 * @throws {VendorRequestError} When the key cannot sign, Google cannot be reached, or Google refuses the account.
 */
export async function serviceAccountToken(account: GoogleServiceAccount, scopes: readonly string[], opts: { vendor: string; fetch?: FetchLike; now?: number }): Promise<string> {
  const now = opts.now ?? Date.now();
  const scope = [...new Set(scopes)].sort().join(' ');
  const key = cacheKey(account, scope);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > now + REFRESH_MARGIN_MS) {
    return cached.token;
  }
  const doFetch = opts.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  let res: Response;
  try {
    res = await doFetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signAssertion(account, scope, now, opts.vendor) }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    if (err instanceof VendorRequestError) {
      throw err;
    }
    throw new VendorRequestError(`Google could not be reached for a ${opts.vendor} token. Try again later.`, null, true);
  }
  const body = await res.json().catch(() => null) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } | null;
  if (!res.ok) {
    const said = typeof body?.error_description === 'string' ? ` Google said: ${body.error_description.slice(0, 200)}` : typeof body?.error === 'string' ? ` Google said: ${body.error}` : '';
    throw new VendorRequestError(res.status === 400 || res.status === 401
      ? `Google refused the ${opts.vendor} service account. Check that the email and private key come from the same key, and that the key and the service account are still active.${said}`
      : `Google would not issue a ${opts.vendor} token (${res.status}). Try again later.${said}`, res.status, true);
  }
  if (typeof body?.access_token !== 'string' || !body.access_token) {
    throw new VendorRequestError(`Google returned no access token for the ${opts.vendor} service account.`, res.status, true);
  }
  const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : TOKEN_LIFETIME_SECONDS;
  tokenCache.set(key, { token: body.access_token, expiresAt: now + expiresIn * 1000 });
  return body.access_token;
}
