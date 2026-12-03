/**
 * Reads of a Zendesk Help Center's articles, in two modes chosen by the
 * source's `helpCenter.access` setting (`helpCenterSettings.ts`).
 *
 * `public` (the default): anonymous GETs. Public articles answer without a
 * login (developer.zendesk.com/api-reference/help_center/help-center-api/articles/).
 * This path sends no credential: the only request header is `Accept`. It goes
 * to whatever host `helpCenter.host` names (custom domains are allowed), which
 * is exactly why a token must never ride on it.
 *
 * `all`: signed-in GETs through `client.ts`, with the `hc:read` OAuth scope
 * (developer.zendesk.com/api-reference/ticketing/oauth/grant_type_tokens/). The
 * Help Center filters its answers by who is asking, so a token sees articles
 * restricted to a user segment that an anonymous call never does. This path
 * goes only to `{subdomain}.zendesk.com` from the credential itself (the
 * `client.ts` rule), never to `helpCenter.host`. It reads at most the same
 * `MAX_RESPONSE_BYTES` of an answer (`ZendeskRequest.maxResponseBytes`), because
 * article text is written by whoever edits the Help Center. Two rules are enforced here,
 * in code, so a model never decides them:
 *   - Drafts are dropped. An article counts as published only when Zendesk
 *     says `draft: false`; a missing or odd value is treated as a draft.
 *   - An article counts as public only when Zendesk says `user_segment_id` is
 *     null (visible to everyone) and names no `user_segment_ids`. Anything
 *     else, including a missing field, is restricted, and a restricted
 *     article's `html_url` is removed here, at parse time, so no later step
 *     can hand a golfer a link to something they cannot open.
 * Do not "simplify" the fail-closed checks to `draft === true` or
 * `user_segment_id !== null`: a field Zendesk omits would then pass as safe.
 *
 * Every anonymous request (the signed-in path differs: `client.ts` gives each
 * HTTP request 15 seconds, applies the same byte cap, waits out at most one
 * 10-second 429 and only when `Retry-After` is given, and may send up to four
 * requests for one attempt: the token, the call, and a fresh token and resend
 * after a 401; an attempt is retried once after a timeout, a body cut off or a
 * 5xx, so about 2 minutes a page when Zendesk is slow, about 5 with 429 waits):
 *   - has a 10-second limit, covering the headers and the body;
 *   - is tried once more after a timeout, a 5xx or a 429 (a 429 whose
 *     `Retry-After` is over `MAX_RETRY_WAIT_MS` is not retried at all and fails
 *     at once, saying how long Zendesk asked to wait), and then fails with a
 *     typed error, never an empty or invented article;
 *   - refuses redirects, so a 3xx can never move the call to another host;
 *   - reads at most `MAX_RESPONSE_BYTES` of the answer, so a huge or endless
 *     body is abandoned instead of buffered;
 *   - goes only to public addresses, checked twice: up front per call
 *     (`resolvesPublicly`, for a clear error, limited to the same 10 seconds),
 *     and again on the connection itself (`publicOnlyFetch`), whose own DNS lookup refuses a private
 *     address, so a name that flips to one between the check and the connect
 *     is never dialed.
 *
 * Endpoints (path under the origin):
 *   GET /api/v2/help_center/{locale}/articles?per_page=100&page=N
 *   GET /api/v2/help_center/{locale}/articles/{id}
 */

import type { ZendeskCredentials, ZendeskScope } from './client';
import type { HelpCenterTarget } from './helpCenterSettings';
import { MAX_RETRY_AFTER_MS, retryAfterMs } from '@/libs/http/retryAfter';
import { PublicFetchError, readCapped } from '@/libs/net/publicFetch';
import { publicOnlyFetch } from '@/libs/net/publicOnlyFetch';
import { resolvesPublicly } from '@/libs/net/publicUrl';
import { ZendeskError, zendeskRequest } from './client';
import { adminFixNote } from './helpCenterSettings';

/** The one scope a signed-in Help Center read asks for. */
const HELP_CENTER_SCOPES: readonly ZendeskScope[] = ['hc:read'];
/** The most pages the list walk reads: 10 pages of 100 is 1,000 articles. */
export const MAX_LIST_PAGES = 10;
/** Articles asked for per page, Zendesk's maximum. */
const ARTICLES_PER_PAGE = 100;
/** One attempt's limit. */
const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * The most bytes read from one answer: a list page of 100 articles fits when
 * the articles average roughly 35 KB of HTML each (JSON escaping of quotes and
 * newlines makes the page somewhat larger than the raw HTML, by an amount that
 * depends on the HTML), and the 10-page walk holds at most 40 MB.
 */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The longest `Retry-After` waited out before the one retry. */
const MAX_RETRY_WAIT_MS = 5000;
/** The wait before the retry when a 429 names none. */
const DEFAULT_RATE_LIMIT_WAIT_MS = 1000;
/** The wait before the retry after a timeout or a 5xx. */
const SERVER_RETRY_WAIT_MS = 500;
/**
 * The most digits of an article id. Ids are read back as JavaScript numbers,
 * which hold integers exactly only up to 2^53 (16 digits, not all of them), so
 * 15 digits is the longest id that is always exact.
 */
export const MAX_ARTICLE_ID_DIGITS = 15;
/** Article ids are positive integers; this also keeps a path piece out of the URL. */
const ARTICLE_ID_PATTERN = new RegExp(`^\\d{1,${MAX_ARTICLE_ID_DIGITS}}$`);

/** What went wrong, in words a tool can pass to a model. */
export type HelpCenterErrorCode
  = | 'help_center_timeout'
    | 'help_center_rate_limited'
    | 'help_center_server_error'
    | 'help_center_not_public'
    | 'help_center_not_authorized'
    | 'help_center_publication_unconfirmed'
    | 'help_center_redirected'
    | 'help_center_unreachable'
    | 'help_center_bad_response'
    | 'help_center_blocked_host'
    | 'help_center_http_error'
    | 'help_center_too_large'
    | 'help_center_bad_article_id';

export type HelpCenterFailure = {
  ok: false;
  error: HelpCenterErrorCode;
  message: string;
  /** The HTTP status when Zendesk answered, else absent. */
  status?: number;
};

/** The network, the wait and the host check, injected in tests. */
export type HelpCenterDeps = {
  /** Defaults to `publicOnlyFetch`, which dials only vetted public addresses. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to `resolvesPublicly`. */
  checkHost?: (origin: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** One attempt's limit, and the limit on the host check. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Defaults to `MAX_RESPONSE_BYTES`. */
  maxResponseBytes?: number;
};

/**
 * Who may open an article: `public` is everyone, `restricted` is a user segment
 * (sign-in or a role), `draft` is not published. Only a signed-in read can see
 * the last two; a draft never leaves this file.
 */
export type HelpCenterVisibility = 'public' | 'restricted' | 'draft';

/** How a read is made: anonymously, or signed in with the workspace's Zendesk credential. */
export type HelpCenterReader
  = | { kind: 'anonymous' }
    | { kind: 'signed_in'; credentials: ZendeskCredentials };

/** The default reader: anonymous, so a caller that says nothing sends no credential. */
export const ANONYMOUS_READER: HelpCenterReader = { kind: 'anonymous' };

/** The fields of an article the tools use. Zendesk sends more; the rest is ignored. */
export type HelpCenterArticle = {
  id: number;
  title: string;
  /** HTML, or null for an article with no body. */
  body: string | null;
  /** Null for every article that is not `public`, whatever Zendesk sent. */
  html_url: string | null;
  updated_at: string | null;
  visibility: HelpCenterVisibility;
};

export type HelpCenterListResult
  = | { ok: true; articles: HelpCenterArticle[]; truncated: boolean; totalCount: number | null; withheldUnconfirmed: number }
    | HelpCenterFailure;

export type HelpCenterReadResult
  = | { id: string; status: 'found'; article: HelpCenterArticle }
    | { id: string; status: 'not_found' }
    | { id: string; status: 'error'; failure: HelpCenterFailure };

/** One try: the answer, a 404, or a failure that may be worth one more try. */
type Attempt
  = | { kind: 'ok'; body: Record<string, unknown> }
    | { kind: 'not_found' }
    | { kind: 'failure'; failure: HelpCenterFailure; retryable: boolean; waitMs: number };

/**
 * Wait, in real time.
 * @param ms - Milliseconds.
 */
function realSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** What `raceAgainstTimer` answers when the timer wins. */
const TIMED_OUT = Symbol('timed_out');

/**
 * Starts the timer behind `raceAgainstTimer` and stores its handle, so the
 * caller can clear it. A module-level function so the `Promise` executor is a
 * one-line arrow.
 * @param slot - Receives the timer handle.
 * @param slot.timer - The handle, set here.
 * @param timeoutMs - The delay.
 * @param resolve - Called with `TIMED_OUT` when the delay passes.
 */
function armExpiryTimer(slot: { timer?: ReturnType<typeof setTimeout> }, timeoutMs: number, resolve: (value: typeof TIMED_OUT) => void): void {
  slot.timer = setTimeout(resolve, timeoutMs, TIMED_OUT);
}

/**
 * Waits for `work`, but no longer than `timeoutMs`. Used for the up-front host
 * check, whose DNS lookup has no timeout of its own and sits outside the
 * request's abort controller. The timer is always cleared.
 * @param work - The promise to wait for.
 * @param timeoutMs - The longest wait.
 */
async function raceAgainstTimer<T>(work: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  const slot: { timer?: ReturnType<typeof setTimeout> } = {};
  const expiry = new Promise<typeof TIMED_OUT>(resolve => armExpiryTimer(slot, timeoutMs, resolve));
  try {
    return await Promise.race([work, expiry]);
  } finally {
    clearTimeout(slot.timer);
  }
}

/**
 * Build a retryable or final failure for one attempt.
 * @param error - The typed code.
 * @param message - What to tell the model.
 * @param retryable - Whether the one retry applies.
 * @param waitMs - How long to wait before the retry.
 * @param status - The HTTP status, when there was one.
 */
function failedAttempt(error: HelpCenterErrorCode, message: string, retryable: boolean, waitMs: number, status?: number): Attempt {
  return { kind: 'failure', failure: { ok: false, error, message, ...(status === undefined ? {} : { status }) }, retryable, waitMs };
}

/**
 * Turn an answered request into an attempt result.
 * @param response - The response (status and headers).
 * @param bodyText - The body, already read within the time limit.
 */
function judgeResponse(response: Response, bodyText: string): Attempt {
  const { status } = response;
  if (status === 404) {
    return { kind: 'not_found' };
  }
  if (status === 429) {
    const asked = retryAfterMs(response.headers) ?? DEFAULT_RATE_LIMIT_WAIT_MS;
    if (asked > MAX_RETRY_WAIT_MS) {
      // Waiting that long would park the tool, and retrying early only extends the penalty.
      const askedText = asked >= MAX_RETRY_AFTER_MS ? `at least ${asked / 1000} seconds` : `${Math.ceil(asked / 1000)} seconds`;
      return failedAttempt('help_center_rate_limited', `Zendesk answered 429 and asked to wait ${askedText}, longer than this tool waits (${MAX_RETRY_WAIT_MS / 1000} seconds), so it did not retry. Tell the user the Help Center could not be read right now and to try again later; do not answer from memory.`, false, 0, status);
    }
    return failedAttempt('help_center_rate_limited', 'Zendesk answered 429: the Help Center is rate limiting this server. Tell the user the Help Center could not be read right now and to try again later; do not answer from memory.', true, asked, status);
  }
  if (status >= 500) {
    return failedAttempt('help_center_server_error', `Zendesk answered ${status}: the Help Center is having trouble. Tell the user the Help Center could not be read right now and to try again later; do not answer from memory.`, true, SERVER_RETRY_WAIT_MS, status);
  }
  if (status >= 300 && status < 400) {
    return failedAttempt('help_center_redirected', `The Help Center answered ${status}, a redirect, which is not followed. ${adminFixNote(['helpCenter.host'])}`, false, 0, status);
  }
  if (status === 401 || status === 403) {
    return failedAttempt('help_center_not_public', `The Help Center answered ${status}: its articles are not public, and these tools read anonymously. Say so rather than guessing. A workspace admin can set helpCenter.access to all on the zendesk source (see the Zendesk guide, "Public only or all articles", before turning it on).`, false, 0, status);
  }
  if (status < 200 || status >= 300) {
    return failedAttempt('help_center_http_error', `The Help Center answered ${status}. ${adminFixNote(['helpCenter.host'])}`, false, 0, status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return failedAttempt('help_center_bad_response', `The Help Center answered 200 with something that is not JSON. ${adminFixNote(['helpCenter.host'])}`, false, 0, status);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return failedAttempt('help_center_bad_response', `The Help Center answered 200 with JSON that is not an object. ${adminFixNote(['helpCenter.host'])}`, false, 0, status);
  }
  return { kind: 'ok', body: parsed as Record<string, unknown> };
}

/**
 * The answer's body as text, read up to the byte cap. A response with no body
 * (a bare 404) reads as empty.
 * @param response - The response.
 * @param maxBytes - The cap.
 * @throws {PublicFetchError} With code `too_large` past the cap.
 */
async function readBodyText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    return '';
  }
  const bytes = await readCapped(response, maxBytes);
  return bytes.toString('utf8');
}

/** The model-facing refusal when the host is not a public address (a private address, a name that does not resolve, a shape the check refuses), on both the up-front and the connect-time check. It is fixed text: the resolved address would be relayed to a user. */
const BLOCKED_HOST_MESSAGE = 'The Help Center host is not called: it does not resolve to a public address.';

/** What the model is told to do when one answer is over the byte cap: a list page holds 100 articles, so it cannot be told to shorten one article. */
const LIST_TOO_LARGE_NEXT_STEP = 'The list of articles is too big to read in one page and will not shrink on a retry. Say the list could not be read. If the user already has the web address of the article they want, ask for the number in it so it can be read directly with zendesk_get_help_center_articles; otherwise say a workspace admin must look at the largest articles in the Help Center and trim or split them.';

/**
 * What the model is told to do when one article is over the byte cap.
 * @param articleId - The article that was too big.
 */
function articleTooLargeNextStep(articleId: string): string {
  return `Article ${articleId} is too big to read and will not shrink on a retry. Say it could not be read, and ask whoever runs the Help Center to shorten it.`;
}

/**
 * One anonymous GET with the time limit covering headers and body. The
 * request is aborted whenever the attempt ends before the body was fully read
 * (too large, a timeout, any error): `readCapped` refuses an oversized
 * `Content-Length` without touching the body, which would otherwise leave the
 * connection open while the server keeps sending.
 * @param url - The full URL.
 * @param deps - Injected network and limit.
 * @param tooLargeNextStep - What the model is told to do when the answer is over the byte cap.
 */
async function attemptOnce(url: string, deps: HelpCenterDeps, tooLargeNextStep: string): Promise<Attempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = deps.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  let bodyFullyRead = false;
  try {
    const sendRequest = deps.fetch ?? publicOnlyFetch;
    // No Authorization, no cookies: `Accept` is the only header.
    const response = await sendRequest(url, { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'manual', signal: controller.signal });
    const bodyText = await readBodyText(response, maxBytes);
    bodyFullyRead = true;
    return judgeResponse(response, bodyText);
  } catch (err) {
    if (err instanceof PublicFetchError && err.code === 'too_large') {
      return failedAttempt('help_center_too_large', `The Help Center's answer is over the ${Math.round(maxBytes / 1024)} KB limit. ${tooLargeNextStep} Do not guess at what it held.`, false, 0);
    }
    if (err instanceof PublicFetchError && err.code === 'blocked') {
      // The connect-time DNS check refused the host (a public name now pointing at a private address). The resolved address stays out of the model-facing text, and retrying cannot help.
      return failedAttempt('help_center_blocked_host', `${BLOCKED_HOST_MESSAGE} ${adminFixNote(['helpCenter.host'])}`, false, 0);
    }
    if (controller.signal.aborted) {
      return failedAttempt('help_center_timeout', 'The Help Center did not answer within 10 seconds, even after one retry. Try again later; say it could not be read rather than guessing.', true, SERVER_RETRY_WAIT_MS);
    }
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = rawReason.endsWith('.') ? rawReason : `${rawReason}.`;
    return failedAttempt('help_center_unreachable', `The Help Center could not be reached: ${reason} Try again later; say it could not be read rather than guessing.`, false, 0);
  } finally {
    clearTimeout(timer);
    if (!bodyFullyRead) {
      // Closes the connection, so the server stops sending a body nobody reads.
      controller.abort();
    }
  }
}

/**
 * A GET that is tried once more after a timeout, a 5xx or a 429.
 * @param url - The full URL.
 * @param deps - Injected network, wait and limit.
 * @param tooLargeNextStep - What the model is told to do when the answer is over the byte cap.
 */
async function getWithOneRetry(url: string, deps: HelpCenterDeps, tooLargeNextStep: string): Promise<Attempt> {
  const first = await attemptOnce(url, deps, tooLargeNextStep);
  if (first.kind !== 'failure' || !first.retryable) {
    return first;
  }
  await (deps.sleep ?? realSleep)(first.waitMs);
  return attemptOnce(url, deps, tooLargeNextStep);
}

/**
 * The attempt result for a signed-in call that Zendesk (or the token request)
 * refused. `ZendeskError` messages are written for a person and name no
 * secret (`client.ts`).
 * @param err - What `zendeskRequest` threw.
 * @param tooLargeNextStep - What the model is told when the answer was over the byte cap.
 * @param maxBytes - The byte cap that was in force.
 */
function judgeZendeskError(err: ZendeskError, tooLargeNextStep: string, maxBytes: number): Attempt {
  const { status } = err;
  if (err.problem === 'too_large') {
    return failedAttempt('help_center_too_large', `The Help Center's answer is over the ${Math.round(maxBytes / 1024)} KB limit. ${tooLargeNextStep} Do not guess at what it held.`, false, 0);
  }
  // Zendesk answered but the timeout or a dropped connection cut the body off: the same as not reaching it.
  if (err.problem === 'body_cut_off') {
    return failedAttempt('help_center_unreachable', `${err.message} Try again later; say it could not be read rather than guessing.`, true, SERVER_RETRY_WAIT_MS, status ?? undefined);
  }
  // A 404 from the token request is a sign-in that did not work, not an article that is missing.
  if (status === 404 && err.stage === 'api') {
    return { kind: 'not_found' };
  }
  // 401 and 403 from the call, or any refusal of the token request (a 400 there is `invalid_scope` or a bad client), are a credential problem.
  if (status === 401 || status === 403 || (err.stage === 'token' && (status === 400 || status === 404))) {
    return failedAttempt('help_center_not_authorized', `${err.message} Tell the user the Help Center could not be read. A workspace admin must check the Zendesk credential on the Connectors page (the admin who made the OAuth client is still active, the client still exists and its secret is current) and that the client allows the hc:read scope, or set helpCenter.access to public on the zendesk source.`, false, 0, status);
  }
  if (status === 429) {
    return failedAttempt('help_center_rate_limited', 'Zendesk answered 429: the account is rate limiting this server. Tell the user the Help Center could not be read right now and to try again later; do not answer from memory.', false, 0, status);
  }
  if (status !== null && status >= 500) {
    return failedAttempt('help_center_server_error', `Zendesk answered ${status}: the Help Center is having trouble. Tell the user the Help Center could not be read right now and to try again later; do not answer from memory.`, true, SERVER_RETRY_WAIT_MS, status);
  }
  if (status === null) {
    return failedAttempt('help_center_unreachable', `${err.message} Try again later; say it could not be read rather than guessing.`, true, SERVER_RETRY_WAIT_MS);
  }
  // No setting is named: a status that is none of the cases above does not point at a setting.
  return failedAttempt('help_center_http_error', `${err.message} Tell the user the Help Center could not be read. A workspace admin can check the Zendesk account and the credential on the Connectors page, or set helpCenter.access to public on the zendesk source.`, false, 0, status);
}

/**
 * One signed-in GET through `client.ts`, which mints the `hc:read` token and
 * sends it only to the credential's own `{subdomain}.zendesk.com`.
 * @param path - The path under the account, starting `/api/v2/`.
 * @param credentials - The Zendesk OAuth client.
 * @param deps - Injected network, wait and limit.
 * @param tooLargeNextStep - What the model is told to do when the answer is over the byte cap.
 */
async function attemptSignedIn(path: string, credentials: ZendeskCredentials, deps: HelpCenterDeps, tooLargeNextStep: string): Promise<Attempt> {
  try {
    const body = await zendeskRequest(credentials, { path, scopes: HELP_CENTER_SCOPES, maxResponseBytes: deps.maxResponseBytes ?? MAX_RESPONSE_BYTES }, {
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    });
    return { kind: 'ok', body };
  } catch (err) {
    if (err instanceof ZendeskError) {
      return judgeZendeskError(err, tooLargeNextStep, deps.maxResponseBytes ?? MAX_RESPONSE_BYTES);
    }
    throw err;
  }
}

/**
 * A signed-in GET that is tried once more after a timeout or a 5xx.
 * @param path - The path under the account.
 * @param credentials - The Zendesk OAuth client.
 * @param deps - Injected network, wait and limit.
 * @param tooLargeNextStep - What the model is told to do when the answer is over the byte cap.
 */
async function getSignedInWithOneRetry(path: string, credentials: ZendeskCredentials, deps: HelpCenterDeps, tooLargeNextStep: string): Promise<Attempt> {
  const first = await attemptSignedIn(path, credentials, deps, tooLargeNextStep);
  if (first.kind !== 'failure' || !first.retryable) {
    return first;
  }
  await (deps.sleep ?? realSleep)(first.waitMs);
  return attemptSignedIn(path, credentials, deps, tooLargeNextStep);
}

/**
 * One GET by the reader's own route: anonymous to the target's origin, or
 * signed in to the credential's account.
 * @param target - Origin and locale.
 * @param path - The path after the origin, starting `/api/v2/`.
 * @param reader - How to read.
 * @param deps - Injected network, wait and limit.
 * @param tooLargeNextStep - What the model is told to do when the answer is over the byte cap.
 */
function getByReader(target: HelpCenterTarget, path: string, reader: HelpCenterReader, deps: HelpCenterDeps, tooLargeNextStep: string): Promise<Attempt> {
  if (reader.kind === 'signed_in') {
    return getSignedInWithOneRetry(path, reader.credentials, deps, tooLargeNextStep);
  }
  return getWithOneRetry(`${target.origin}${path}`, deps, tooLargeNextStep);
}

/**
 * Whether the origin may be called: it must resolve to public addresses only.
 * @param origin - `https://host`.
 * @param deps - Injected host check.
 */
async function hostFailure(origin: string, deps: HelpCenterDeps): Promise<HelpCenterFailure | null> {
  const check = deps.checkHost ?? resolvesPublicly;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const verdict = await raceAgainstTimer(check(origin), timeoutMs);
  if (verdict === TIMED_OUT) {
    // The lookup itself cannot be cancelled, so it finishes unseen in the background.
    return { ok: false, error: 'help_center_timeout', message: `The Help Center host did not resolve within ${Math.round(timeoutMs / 1000)} seconds, so nothing was requested. Try again later; say it could not be read rather than guessing.` };
  }
  return verdict.ok ? null : { ok: false, error: 'help_center_blocked_host', message: `${BLOCKED_HOST_MESSAGE} ${adminFixNote(['helpCenter.host'])}` };
}

/**
 * Who may open an article, from a signed-in read's JSON. Fails closed, in this
 * order:
 *   1. Published only when `draft` is the boolean `false`. `true`, a missing
 *      field or any other value reads as a draft.
 *   2. Public only when `user_segment_id` is `null` (Zendesk: "set to null to
 *      make it accessible to everyone") and `user_segment_ids`, the
 *      multi-segment field, is absent, null or empty. A number, a missing
 *      `user_segment_id` or any other value reads as restricted.
 * Source: developer.zendesk.com/api-reference/help_center/help-center-api/articles/.
 * @param entry - One article object from Zendesk.
 */
export function visibilityOfSignedInArticle(entry: Record<string, unknown>): HelpCenterVisibility {
  if (entry.draft !== false) {
    return 'draft';
  }
  const segmentIds = entry.user_segment_ids;
  const namesNoSegments = segmentIds === undefined || segmentIds === null || (Array.isArray(segmentIds) && segmentIds.length === 0);
  if (entry.user_segment_id === null && namesNoSegments) {
    return 'public';
  }
  return 'restricted';
}

/**
 * Whether a signed-in answer left out whether the article is published: the
 * `draft` field is not a boolean. Such an article is withheld (it reads as a
 * draft), and this tells that apart from a real draft so the omission is
 * reported and not silent.
 * @param entry - One article object from Zendesk.
 */
function publicationUnconfirmed(entry: Record<string, unknown>): boolean {
  return typeof entry.draft !== 'boolean';
}

/**
 * One article from Zendesk's JSON, or null when the fields the tools depend
 * on (a numeric id and a string title) are not there. An anonymous read only
 * ever returns public articles, so those are `public` as they come; a signed-in
 * read decides per article (`visibilityOfSignedInArticle`). The link is kept
 * only for a public article.
 * @param raw - One entry from Zendesk.
 * @param reader - How the entry was read.
 */
function articleFrom(raw: unknown, reader: HelpCenterReader): HelpCenterArticle | null {
  const entry = raw as Record<string, unknown> | null;
  if (typeof entry !== 'object' || entry === null || typeof entry.id !== 'number' || typeof entry.title !== 'string') {
    return null;
  }
  const visibility = reader.kind === 'anonymous' ? 'public' : visibilityOfSignedInArticle(entry);
  return {
    id: entry.id,
    title: entry.title,
    body: typeof entry.body === 'string' ? entry.body : null,
    html_url: visibility === 'public' && typeof entry.html_url === 'string' ? entry.html_url : null,
    updated_at: typeof entry.updated_at === 'string' ? entry.updated_at : null,
    visibility,
  };
}

/**
 * Every public article of one locale: pages of 100, walked in order up to
 * `MAX_LIST_PAGES`. The list endpoint returns each article's body, so a
 * snippet costs no extra call. A page that fails after its retry fails the
 * whole walk, because a list missing some articles would read as complete.
 * `truncated` is true when the last page read still had a next page.
 * @param target - Origin and locale.
 * @param deps - Injected network, wait, host check and limit.
 * @param reader - Anonymous (the default) or signed in; a signed-in list never contains a draft.
 */
export async function listHelpCenterArticles(target: HelpCenterTarget, deps: HelpCenterDeps = {}, reader: HelpCenterReader = ANONYMOUS_READER): Promise<HelpCenterListResult> {
  // A signed-in read goes to the credential's own zendesk.com account, which is not a host the workspace types in.
  const blocked = reader.kind === 'anonymous' ? await hostFailure(target.origin, deps) : null;
  if (blocked) {
    return blocked;
  }
  const articles: HelpCenterArticle[] = [];
  let withheldUnconfirmed = 0;
  let totalCount: number | null = null;
  for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
    const path = `/api/v2/help_center/${target.locale}/articles?per_page=${ARTICLES_PER_PAGE}&page=${page}`;
    const attempt = await getByReader(target, path, reader, deps, LIST_TOO_LARGE_NEXT_STEP);
    if (attempt.kind === 'not_found') {
      return { ok: false, error: 'help_center_http_error', message: `The Help Center has no articles endpoint for locale ${target.locale} (404). ${adminFixNote(['helpCenter.locale'])}`, status: 404 };
    }
    if (attempt.kind === 'failure') {
      return attempt.failure;
    }
    const entries = attempt.body.articles;
    if (!Array.isArray(entries)) {
      return { ok: false, error: 'help_center_bad_response', message: `The Help Center answered without an articles list. ${adminFixNote(['helpCenter.host'])}` };
    }
    for (const entry of entries) {
      const article = articleFrom(entry, reader);
      if (article === null) {
        return { ok: false, error: 'help_center_bad_response', message: `The Help Center sent an article without a numeric id and a title. ${adminFixNote(['helpCenter.host'])}` };
      }
      // A draft is dropped here, before anything is counted, listed or read.
      if (article.visibility !== 'draft') {
        articles.push(article);
      } else if (reader.kind === 'signed_in' && publicationUnconfirmed(entry as Record<string, unknown>)) {
        withheldUnconfirmed += 1;
      }
    }
    // Zendesk's count may include the drafts a signed-in read drops (not verified: dev check 2 in the guide), so it could overstate the list.
    if (reader.kind === 'anonymous' && typeof attempt.body.count === 'number') {
      totalCount = attempt.body.count;
    }
    const hasNextPage = typeof attempt.body.next_page === 'string' && attempt.body.next_page !== '' && entries.length > 0;
    if (!hasNextPage) {
      return { ok: true, articles, truncated: false, totalCount, withheldUnconfirmed };
    }
  }
  return { ok: true, articles, truncated: true, totalCount, withheldUnconfirmed };
}

/**
 * One article by id. A 404 is `not_found`, not an error, so a bad id does not
 * hide the other articles read with it.
 * @param target - Origin and locale.
 * @param articleId - Digits only.
 * @param deps - Injected network, wait and limit (the host is checked by the caller).
 * @param reader - How to read.
 */
async function readOneArticle(target: HelpCenterTarget, articleId: string, deps: HelpCenterDeps, reader: HelpCenterReader): Promise<HelpCenterReadResult> {
  if (!ARTICLE_ID_PATTERN.test(articleId)) {
    return { id: articleId, status: 'error', failure: { ok: false, error: 'help_center_bad_article_id', message: `An article id is a number of up to ${MAX_ARTICLE_ID_DIGITS} digits. Take the id from zendesk_list_help_center_articles and pass only the digits.` } };
  }
  const attempt = await getByReader(target, `/api/v2/help_center/${target.locale}/articles/${articleId}`, reader, deps, articleTooLargeNextStep(articleId));
  if (attempt.kind === 'not_found') {
    return { id: articleId, status: 'not_found' };
  }
  if (attempt.kind === 'failure') {
    return { id: articleId, status: 'error', failure: attempt.failure };
  }
  const rawArticle = attempt.body.article;
  if (reader.kind === 'signed_in' && typeof rawArticle === 'object' && rawArticle !== null && publicationUnconfirmed(rawArticle as Record<string, unknown>)) {
    // Not "not found": the cause is Zendesk's answer, which an admin can check, so say so.
    return { id: articleId, status: 'error', failure: { ok: false, error: 'help_center_publication_unconfirmed', message: `Zendesk did not say whether article ${articleId} is published, so it was not read. Tell the user the Help Center could not be read. A workspace admin must check that Zendesk's answer for a single article carries the draft field (see the Zendesk guide, "Before turning it on"), or set helpCenter.access to public on the zendesk source.` } };
  }
  const article = articleFrom(attempt.body.article, reader);
  if (article === null) {
    return { id: articleId, status: 'error', failure: { ok: false, error: 'help_center_bad_response', message: `The Help Center answered without an article. ${adminFixNote(['helpCenter.host'])}` } };
  }
  if (article.visibility === 'draft') {
    // Same answer as an id that does not exist: a draft's text is never handed over.
    return { id: articleId, status: 'not_found' };
  }
  return { id: articleId, status: 'found', article };
}

/**
 * Several articles, fetched in parallel. A failure of the host check is
 * returned whole; after that each id has its own outcome.
 * @param target - Origin and locale.
 * @param articleIds - Digit strings, at most a handful.
 * @param deps - Injected network, wait, host check and limit.
 * @param reader - Anonymous (the default) or signed in; a signed-in read never returns a draft.
 */
export async function readHelpCenterArticles(target: HelpCenterTarget, articleIds: readonly string[], deps: HelpCenterDeps = {}, reader: HelpCenterReader = ANONYMOUS_READER): Promise<HelpCenterReadResult[] | HelpCenterFailure> {
  const blocked = reader.kind === 'anonymous' ? await hostFailure(target.origin, deps) : null;
  if (blocked) {
    return blocked;
  }
  return Promise.all(articleIds.map(articleId => readOneArticle(target, articleId, deps, reader)));
}
