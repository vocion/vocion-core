/**
 * Zendesk Conversations API client (Sunshine Conversations v2) — the calls a
 * third-party live chat makes: find or make the end user, open their conversation, hand it
 * to Agent Workspace, post their messages, and let it go. The third-party live chat
 * provider in `libs/thirdPartyLiveChat/zendesk.ts` is the only caller; it puts these
 * calls behind the provider interface the rest of Vocion uses.
 *
 * Why a second client beside `client.ts`: the Conversations API does not take
 * the OAuth token the Support API does. It authenticates with an app-scoped API
 * key, sent as HTTP Basic auth with the key ID as the user name and the secret
 * as the password, and its paths live under `/sc/v2/apps/{appId}/`
 * (developer.zendesk.com/documentation/conversations/getting-started/api-authentication/,
 * and the `--user '{key_id}:{secret}'` examples in
 * developer.zendesk.com/documentation/conversations/messaging-platform/programmable-conversations/switchboard/).
 * An admin makes the key in Admin Center → Apps and integrations → APIs →
 * Conversations API, which shows the App ID, Key ID and secret once
 * (support.zendesk.com/hc/en-us/articles/8357757925402).
 *
 * Retries, decided for AG-3688 (`docs/design/third-party-live-chat.md`):
 *   - Only a 429 and a connection error are retried, with exponential backoff
 *     and full jitter. A 429's Retry-After wins when Zendesk sends one, unless
 *     it asks for longer than `maxDelayMs`: then the 429 is reported rather
 *     than waited out, because a person is waiting. A 429 with the code
 *     `switchboard_too_many_actions` is reported at once, whatever else it
 *     says: it is a per-conversation limit of 10 a minute with no
 *     `Retry-After`, so a retry within seconds cannot succeed. A 5xx is
 *     reported, not retried.
 *   - A request that may already have reached Zendesk is retried only when
 *     sending it twice cannot do anything twice (`replaySafe`). Posting a
 *     message is not replay-safe: the rep would see it twice. A connection
 *     that was refused, or a name that did not resolve, never left this
 *     machine, so those are retried for every request.
 *   - The policy has defaults here; a source's `thirdPartyLiveChat.retry` settings can
 *     override them (`libs/thirdPartyLiveChat/settings.ts`).
 *
 * Every call goes to `https://{subdomain}.zendesk.com/sc/v2/apps/{appId}/` and
 * nowhere else: the subdomain is one DNS label (`normalizeZendeskSubdomain`),
 * the path is checked after it is resolved, and redirects are refused, so the
 * key secret can never be sent to another host. No message built here contains
 * the key secret.
 */

import { Buffer } from 'node:buffer';
import { retryAfterMs } from '@/libs/http/retryAfter';
import { normalizeZendeskSubdomain, zendeskOrigin } from './client';

/** An app-scoped Conversations API key, plus the account it belongs to. */
export type ConversationsCredentials = {
  /** The account's subdomain, one label (`acme`). */
  subdomain: string;
  appId: string;
  keyId: string;
  keySecret: string;
};

/** How many times to try, and how long to wait between tries. */
export type ConversationsRetryPolicy = {
  /** Tries in all, the first included. 1 means never retry. */
  maxAttempts: number;
  /** The first backoff's ceiling, doubled for each try after it. */
  baseDelayMs: number;
  /** No single wait is longer than this; a 429 asking for longer is reported, not waited out. */
  maxDelayMs: number;
};

/** Three tries, waiting up to 0.5 s then 1 s: a chat is a person waiting, so retries stay short. */
export const DEFAULT_CONVERSATIONS_RETRY: ConversationsRetryPolicy = { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 };

export type ConversationsFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The network, the wait and the dice, injected in tests. */
export type ConversationsDeps = {
  fetch?: ConversationsFetch;
  sleep?: (ms: number) => Promise<void>;
  /** A number in [0, 1), for jitter. */
  random?: () => number;
  /** When given, counts every 429 answer, the ones retried inside a call included (a refused switchboard action counts once, as it is not retried). */
  rateLimits?: RateLimitTally;
};

/**
 * A running count of 429 answers. A 429 that a retry gets past never reaches
 * the caller as an error, so this is the only place it can be counted; the
 * third-party live chat sweep reads it to tune its concurrency caps.
 */
export type RateLimitTally = { answered: number };

/** One call, by its path under the app. */
type ConversationsRequest = {
  /** Under `/sc/v2/apps/{appId}`, starting with `/`, like `/users`. */
  path: string;
  method: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  /**
   * Whether sending this twice is harmless, so a timeout or a dropped
   * connection after it left may be retried. A GET is; `passControl` naming
   * its target is (docs.smooch.io/changelog/, September 2022); posting a
   * message is not.
   */
  replaySafe: boolean;
};

/** One call's limit, per attempt. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * The longest one call can take under a retry policy: every attempt timing out,
 * with the longest wait allowed between them (a 429 asking for more than
 * `maxDelayMs` is reported, not waited out).
 * @param retry - The policy.
 */
export function worstCaseCallMs(retry: ConversationsRetryPolicy): number {
  return retry.maxAttempts * REQUEST_TIMEOUT_MS + (retry.maxAttempts - 1) * retry.maxDelayMs;
}
/** How much of Zendesk's own error text a message quotes. */
const VENDOR_MESSAGE_CHARS = 300;

/**
 * Node's error codes for a connection that never carried the request: the name
 * did not resolve, the host refused, or the connect step itself timed out. A
 * request that failed with one of these never reached Zendesk, so trying again
 * cannot do anything twice. Every other failure (a reset, a read timeout) may
 * have come after the request was sent.
 */
const NEVER_SENT_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * The error code Zendesk answers a 429 with when one conversation has had too
 * many switchboard actions (`passControl`, `releaseControl` and the like): "A
 * maximum of 10 switchboard actions in the span of 60 seconds is allowed per
 * conversation." Measured on a real account in the AG-3688 spike (10 Dec 2026),
 * with no `Retry-After` header. It is about that one conversation, not the
 * account, so it says nothing about any other call.
 */
export const SWITCHBOARD_TOO_MANY_ACTIONS = 'switchboard_too_many_actions';

/** A Conversations API call that failed, with the sentence to show. */
export class ConversationsError extends Error {
  /** Zendesk's HTTP status, or null when no answer came back. */
  readonly status: number | null;
  /**
   * True when the request may have reached Zendesk and done its work even
   * though no answer came back (a timeout or a reset after it was sent). The
   * caller must not assume nothing happened.
   */
  readonly mayHaveSent: boolean;
  /**
   * Zendesk's own code for the failure, the first of `errors[].code` in its
   * answer (like {@link SWITCHBOARD_TOO_MANY_ACTIONS}), or null when it gave none.
   */
  readonly code: string | null;
  constructor(message: string, status: number | null, mayHaveSent = false, code: string | null = null) {
    super(message);
    this.name = 'ConversationsError';
    this.status = status;
    this.mayHaveSent = mayHaveSent;
    this.code = code;
  }
}

/**
 * The Conversations API key on the workspace's Zendesk credential, or why it
 * cannot be used. The field names are the storage contract with the `zendesk`
 * platform descriptor (`libs/platforms/registry.ts`), where they are optional,
 * because only third-party live chat needs them.
 * @param values - The decrypted credential bag.
 */
export function conversationsCredentialsFrom(values?: Record<string, unknown> | null): { ok: true; credentials: ConversationsCredentials } | { ok: false; message: string } {
  const rawSubdomain = trimmedField(values, 'subdomain');
  const appId = trimmedField(values, 'conversationsAppId');
  const keyId = trimmedField(values, 'conversationsKeyId');
  const keySecret = trimmedField(values, 'conversationsKeySecret');
  const missing = [
    rawSubdomain ? null : 'subdomain',
    appId ? null : 'Conversations API app ID',
    keyId ? null : 'Conversations API key ID',
    keySecret ? null : 'Conversations API key secret',
  ].filter(name => name !== null);
  if (missing.length > 0) {
    return { ok: false, message: `Third-party live chat needs the Zendesk credential's ${missing.join(', ')}. A Zendesk admin makes the key in Admin Center → Apps and integrations → APIs → Conversations API.` };
  }
  const subdomain = normalizeZendeskSubdomain(rawSubdomain);
  if (!subdomain) {
    return { ok: false, message: 'The Zendesk subdomain is the part of your Zendesk address before .zendesk.com, like acme or acme.zendesk.com.' };
  }
  // The app ID becomes a path segment, so it may hold nothing that changes the path.
  if (!/^[\w-]+$/.test(appId)) {
    return { ok: false, message: 'The Conversations API app ID is the letters and digits Admin Center shows as App ID.' };
  }
  return { ok: true, credentials: { subdomain, appId, keyId, keySecret } };
}

/**
 * One credential value, trimmed, or '' when it is missing or not text.
 * @param values - The credential bag.
 * @param name - The field name.
 */
function trimmedField(values: Record<string, unknown> | null | undefined, name: string): string {
  const value = values?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Call the Conversations API and return the parsed JSON object (an empty object
 * for an empty success). Retries follow the module's rules; a failure that is
 * left throws `ConversationsError`.
 * @param credentials - The key.
 * @param request - The call.
 * @param deps - Injected for tests.
 * @param retry - How many tries and how long between them.
 */
export async function conversationsRequest(
  credentials: ConversationsCredentials,
  request: ConversationsRequest,
  deps: ConversationsDeps = {},
  retry: ConversationsRetryPolicy = DEFAULT_CONVERSATIONS_RETRY,
): Promise<Record<string, unknown>> {
  const url = conversationsUrl(credentials, request.path);
  const call = `${request.method} ${request.path}`;
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? sleepFor;
  const random = deps.random ?? Math.random;
  const attempts = Math.max(1, Math.floor(retry.maxAttempts));
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(`${credentials.keyId}:${credentials.keySecret}`).toString('base64')}`,
    accept: 'application/json',
  };
  if (request.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);

  for (let attempt = 0; ; attempt += 1) {
    const isLastAttempt = attempt + 1 >= attempts;
    let response: Response;
    try {
      response = await doFetch(url, { method: request.method, headers, body, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      const neverSent = wasNeverSent(err);
      if (!isLastAttempt && (neverSent || request.replaySafe)) {
        await sleep(backoffMs(attempt, retry, random));
        continue;
      }
      throw new ConversationsError(
        `Zendesk could not be reached at ${credentials.subdomain}.zendesk.com for ${call} (${failureName(err)}).`,
        null,
        !neverSent,
      );
    }
    if (response.status === 429 && deps.rateLimits) {
      deps.rateLimits.answered += 1;
    }
    const askedWaitMs = response.status === 429 ? retryAfterMs(response.headers) : null;
    if (response.status === 429 && !isLastAttempt && (askedWaitMs === null || askedWaitMs <= retry.maxDelayMs)) {
      if (askedWaitMs === null) {
        // Zendesk's per-conversation switchboard limit is 10 actions a minute and its 429 names no wait, so a
        // retry a second later cannot succeed and would only add to the 429 count. Report it now.
        const text = await readTextOrNull(response);
        if (text !== null && vendorCode(parseJson(text)) === SWITCHBOARD_TOO_MANY_ACTIONS) {
          return interpretAnswer(response, text, call, credentials, request.replaySafe);
        }
      } else {
        await response.body?.cancel();
      }
      // A 429 is refused before any work is done, so every request may be sent again.
      await sleep(askedWaitMs ?? backoffMs(attempt, retry, random));
      continue;
    }
    return readAnswer(response, call, credentials, request.replaySafe);
  }
}

/**
 * Read an answer: the JSON object on success, `ConversationsError` otherwise.
 * @param response - Zendesk's answer.
 * @param call - `METHOD /path`, for the message.
 * @param credentials - The key, so its secret can be blanked from Zendesk's words.
 * @param replaySafe - Whether the call was safe to send twice. A 5xx to one that
 *   was not may still have done its work, so it is reported as maybe sent.
 */
async function readAnswer(response: Response, call: string, credentials: ConversationsCredentials, replaySafe: boolean): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    // The work was done (or refused) by the time the status came back; only the body was lost.
    // A 2xx did the work; a 5xx on a call that is not replay-safe may have.
    const mayHaveSent = response.ok || (!replaySafe && response.status >= 500);
    throw new ConversationsError(`Zendesk answered ${call} with HTTP ${response.status}, but the body could not be read to the end.`, response.status, mayHaveSent);
  }
  return interpretAnswer(response, text, call, credentials, replaySafe);
}

/**
 * The body of an answer, or null when it cannot be read to the end.
 * @param response - Zendesk's answer.
 */
async function readTextOrNull(response: Response): Promise<string | null> {
  try {
    return await response.text();
  } catch {
    return null;
  }
}

/**
 * Turn an answer whose body is already read into the JSON object or a `ConversationsError`.
 * @param response - Zendesk's answer, for its status.
 * @param text - Its body.
 * @param call - `METHOD /path`, for the message.
 * @param credentials - The key, so its secret can be blanked from Zendesk's words.
 * @param replaySafe - Whether the call was safe to send twice.
 */
function interpretAnswer(response: Response, text: string, call: string, credentials: ConversationsCredentials, replaySafe: boolean): Record<string, unknown> {
  const parsed = parseJson(text);
  if (!response.ok) {
    const mayHaveSent = !replaySafe && response.status >= 500;
    throw new ConversationsError(failureMessage(response.status, vendorMessage(parsed, text, [credentials.keySecret, credentials.keyId]), call), response.status, mayHaveSent, vendorCode(parsed));
  }
  if (text === '') {
    return {};
  }
  if (parsed === null) {
    // A 2xx did the work even when its body is unusable.
    throw new ConversationsError(`Zendesk answered ${call} with HTTP ${response.status} but no JSON object.`, response.status, response.ok);
  }
  return parsed;
}

/**
 * The full URL for a path under the app, checked after it is resolved, because
 * the resolver turns `..` and `%2e%2e` into steps up.
 * @param credentials - The key's account and app.
 * @param path - Like `/conversations/abc/messages`.
 */
function conversationsUrl(credentials: ConversationsCredentials, path: string): string {
  const origin = zendeskOrigin(credentials.subdomain);
  const base = `/sc/v2/apps/${credentials.appId}`;
  const url = new URL(`${base}${path}`, origin);
  if (!path.startsWith('/') || url.origin !== origin || !url.pathname.startsWith(`${base}/`)) {
    throw new ConversationsError(`Conversations API paths stay under ${base}/, so ${path} was not sent.`, null);
  }
  return url.href;
}

/**
 * Whether a fetch failure happened before the request left this machine.
 * @param err - What fetch threw.
 */
function wasNeverSent(err: unknown): boolean {
  const cause = err instanceof Error ? (err as Error & { cause?: { code?: unknown } }).cause : undefined;
  const code = typeof cause?.code === 'string' ? cause.code : (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && NEVER_SENT_CODES.has(code);
}

/**
 * A short name for a fetch failure, without its message (which can carry the URL).
 * @param err - What fetch threw.
 */
function failureName(err: unknown): string {
  if (!(err instanceof Error)) {
    return 'network error';
  }
  const code = (err as Error & { cause?: { code?: unknown } }).cause?.code;
  return typeof code === 'string' ? `${err.name}: ${code}` : err.name;
}

/**
 * Full-jitter backoff: a random wait up to `base * 2^attempt`, capped.
 * @param attempt - Zero-based number of the attempt that just failed.
 * @param retry - The policy.
 * @param random - A number in [0, 1).
 */
export function backoffMs(attempt: number, retry: ConversationsRetryPolicy, random: () => number): number {
  const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

/**
 * Wait this long.
 * @param ms - Milliseconds.
 */
export function sleepFor(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * The sentence for a call Zendesk refused.
 * @param status - Zendesk's HTTP status.
 * @param vendor - Zendesk's own words, redacted, or null.
 * @param call - `METHOD /path`.
 */
function failureMessage(status: number, vendor: string | null, call: string): string {
  const said = vendor ? `: ${vendor}` : '';
  if (status === 401) {
    return `Zendesk refused the Conversations API key${said}. Check the app ID, key ID and secret in the Zendesk credential.`;
  }
  if (status === 403) {
    return `Zendesk did not let the Conversations API key do ${call}${said}.`;
  }
  if (status === 429) {
    return `Zendesk rate limited ${call}${said}. Try again in a minute.`;
  }
  return `Zendesk answered HTTP ${status} for ${call}${said}.`;
}

/**
 * Zendesk's code for a failure, the first of `errors[].code` in the v2 error
 * body `{ errors: [{ code, title }] }`, or null when there is none.
 * @param body - The parsed body, if JSON.
 */
function vendorCode(body: Record<string, unknown> | null): string | null {
  const errors = Array.isArray(body?.errors) ? body.errors as Array<Record<string, unknown>> : [];
  const code = errors[0]?.code;
  return typeof code === 'string' ? code : null;
}

/**
 * Zendesk's own words about a failure, short, with the key blanked out. The v2
 * error body is `{ errors: [{ code, title }] }`. These words reach the server
 * log only: the third-party live chat service shows callers a fixed sentence instead.
 * @param body - The parsed body, if JSON.
 * @param text - The raw body.
 * @param secrets - Values never to appear in a message.
 */
function vendorMessage(body: Record<string, unknown> | null, text: string, secrets: readonly string[]): string | null {
  const errors = Array.isArray(body?.errors) ? body.errors as Array<Record<string, unknown>> : [];
  const first = errors[0];
  const said = typeof first?.title === 'string' ? first.title : typeof first?.code === 'string' ? first.code : text;
  let message = said.trim();
  for (const secret of secrets) {
    if (secret) {
      message = message.replaceAll(secret, '[redacted]');
    }
  }
  return message ? message.slice(0, VENDOR_MESSAGE_CHARS) : null;
}

/**
 * The body as a JSON object, or null when it is not one.
 * @param text - The raw body.
 */
function parseJson(text: string): Record<string, unknown> | null {
  if (!text) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Zendesk Agent Workspace's switchboard integration type, where reps work.
 * `passControl` names it as the target, and it is the `source.type` of
 * everything Agent Workspace does: a rep's reply, a rep ending the session.
 */
export const AGENT_WORKSPACE_SWITCHBOARD = 'zd:agentWorkspace';

/**
 * The name of Agent Workspace's switchboard integration, as a conversation's
 * `activeSwitchboardIntegration.name` shows it while Agent Workspace holds the
 * conversation (the Switchboard guide's example, developer.zendesk.com/documentation/conversations/messaging-platform/programmable-conversations/switchboard/,
 * and read on a real account in the AG-3688 spike).
 */
export const AGENT_WORKSPACE_INTEGRATION_NAME = 'zd-agentWorkspace';

/**
 * The `passControl` metadata key that puts tags on the ticket Agent Workspace
 * opens for the conversation, as one space-separated string. Checked on a real
 * account in the AG-3688 spike: the tags landed on the ticket.
 */
export const TICKET_TAGS_METADATA_KEY = 'dataCapture.systemField.tags';

/** A Conversations API user, as much as third-party live chat reads. */
export type ConversationsUser = { id: string; externalId: string | null };

/**
 * The Conversations API user for this end user, made if there is none. The
 * user is keyed by `externalId`, so a second start for the same person finds
 * the first user: a create Zendesk answers 409 is read back by its external id,
 * which the Get User path accepts in place of the user id
 * (developer.zendesk.com/api-reference/conversations/, Users).
 * @param credentials - The key.
 * @param person - Our id for the end user, and what Zendesk shows reps.
 * @param person.externalId - Stable per end user and per workspace.
 * @param person.givenName - Shown to the rep, when known.
 * @param person.email - Shown to the rep, when known.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function findOrCreateUser(
  credentials: ConversationsCredentials,
  person: { externalId: string; givenName?: string; email?: string },
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<ConversationsUser> {
  const profile: Record<string, string> = {};
  if (person.givenName) {
    profile.givenName = person.givenName;
  }
  if (person.email) {
    profile.email = person.email;
  }
  try {
    // A create that left and lost its answer is read back by the 409 path, so it may be sent again.
    const answer = await conversationsRequest(credentials, { path: '/users', method: 'POST', body: { externalId: person.externalId, profile }, replaySafe: true }, deps, retry);
    return userFrom(answer, 'POST /users');
  } catch (err) {
    if (!(err instanceof ConversationsError) || err.status !== 409) {
      throw err;
    }
  }
  const answer = await conversationsRequest(credentials, { path: `/users/${encodeURIComponent(person.externalId)}`, method: 'GET', replaySafe: true }, deps, retry);
  return userFrom(answer, 'GET /users/{externalId}');
}

/**
 * Read `{ user: { id, externalId } }`.
 * @param answer - The parsed body.
 * @param call - For the message.
 */
function userFrom(answer: Record<string, unknown>, call: string): ConversationsUser {
  const user = answer.user as Record<string, unknown> | undefined;
  if (typeof user?.id !== 'string') {
    throw new ConversationsError(`Zendesk answered ${call} with no user id.`, null);
  }
  return { id: user.id, externalId: typeof user.externalId === 'string' ? user.externalId : null };
}

/**
 * Open a personal conversation for one user. Not replay-safe: a second send
 * opens a second conversation. `metadata` is shown on the ticket's conversation
 * in Agent Workspace and comes back on webhooks.
 * @param credentials - The key.
 * @param userId - The Conversations API user id.
 * @param metadata - Flat string values only.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function createConversation(
  credentials: ConversationsCredentials,
  userId: string,
  metadata: Record<string, string>,
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<{ id: string }> {
  const answer = await conversationsRequest(credentials, {
    path: '/conversations',
    method: 'POST',
    // A personal conversation takes exactly one participant (Conversations API reference, Create Conversation).
    body: { type: 'personal', participants: [{ userId, subscribeSDKClient: false }], metadata },
    replaySafe: false,
  }, deps, retry);
  const conversation = answer.conversation as Record<string, unknown> | undefined;
  if (typeof conversation?.id !== 'string') {
    // Zendesk took the call, so a conversation may exist that nothing can now name.
    throw new ConversationsError('Zendesk answered POST /conversations with no conversation id.', null, true);
  }
  return { id: conversation.id };
}

/**
 * Hand the conversation to a switchboard integration, by name. Naming the
 * target makes a repeat harmless, so this is replay-safe. Agent Workspace lets
 * go of a conversation with no messages the moment it gets it (`metadata`
 * `__zendesk.reason: empty_history_on_passcontrol`, measured 237 ms after the
 * pass in the AG-3688 spike), so post the end user's first message before this.
 * @param credentials - The key.
 * @param conversationId - The conversation.
 * @param switchboardIntegration - Like {@link AGENT_WORKSPACE_SWITCHBOARD}.
 * @param metadata - Passed to the new controller; flat string values.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function passControl(
  credentials: ConversationsCredentials,
  conversationId: string,
  switchboardIntegration: string,
  metadata: Record<string, string>,
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<void> {
  await conversationsRequest(credentials, {
    path: `/conversations/${encodeURIComponent(conversationId)}/passControl`,
    method: 'POST',
    body: { switchboardIntegration, metadata },
    replaySafe: true,
  }, deps, retry);
}

/**
 * Clear the conversation's switchboard state, taking it away from Agent
 * Workspace. Clearing it twice leaves it cleared, so this is replay-safe. On a
 * real account (AG-3688 spike) it left the rep's ticket open and still showing
 * the conversation as active, and its own `switchboard:releaseControl` came
 * back on the webhook with `source.type: api`; a note posted before it
 * ({@link postBusinessMessage}) is how the rep learns the customer has gone.
 * @param credentials - The key.
 * @param conversationId - The conversation.
 * @param metadata - Carried on the `switchboard:releaseControl` webhook.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function releaseControl(
  credentials: ConversationsCredentials,
  conversationId: string,
  metadata: Record<string, string>,
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<void> {
  await conversationsRequest(credentials, {
    path: `/conversations/${encodeURIComponent(conversationId)}/releaseControl`,
    method: 'POST',
    body: { metadata },
    replaySafe: true,
  }, deps, retry);
}

/**
 * Post a text message as the end user. Not replay-safe: a repeat is a second
 * message the rep reads. Returns Zendesk's id for the message, which is how its
 * echo on the webhook is recognised.
 * @param credentials - The key.
 * @param conversationId - The conversation.
 * @param userId - The Conversations API user who wrote it.
 * @param text - The message.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function postUserMessage(
  credentials: ConversationsCredentials,
  conversationId: string,
  userId: string,
  text: string,
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<{ id: string }> {
  const answer = await conversationsRequest(credentials, {
    path: `/conversations/${encodeURIComponent(conversationId)}/messages`,
    method: 'POST',
    body: { author: { type: 'user', userId }, content: { type: 'text', text } },
    replaySafe: false,
  }, deps, retry);
  const messages = Array.isArray(answer.messages) ? answer.messages as Array<Record<string, unknown>> : [];
  const id = messages[0]?.id;
  if (typeof id !== 'string') {
    // Zendesk took the message; only its id is missing.
    throw new ConversationsError('Zendesk answered POST /messages with no message id.', null, true);
  }
  return { id };
}

/**
 * The name of the switchboard integration holding the conversation now
 * (`activeSwitchboardIntegration.name`), or null when none does. Agent
 * Workspace holding it shows as {@link AGENT_WORKSPACE_INTEGRATION_NAME}. A
 * GET, so replay-safe.
 * @param credentials - The key.
 * @param conversationId - The conversation.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function activeSwitchboardIntegrationName(
  credentials: ConversationsCredentials,
  conversationId: string,
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<string | null> {
  const answer = await conversationsRequest(credentials, {
    path: `/conversations/${encodeURIComponent(conversationId)}`,
    method: 'GET',
    replaySafe: true,
  }, deps, retry);
  const conversation = answer.conversation as Record<string, unknown> | undefined;
  if (typeof conversation?.id !== 'string') {
    throw new ConversationsError('Zendesk answered GET /conversations/{id} with no conversation.', null);
  }
  const active = conversation.activeSwitchboardIntegration as Record<string, unknown> | null | undefined;
  return typeof active?.name === 'string' ? active.name : null;
}

/**
 * Post a note into the conversation as the business, signed "Vocion", for
 * the rep to read in Agent Workspace. Not replay-safe: a repeat is a second
 * note. Agent Workspace shows it only while it holds the conversation: on a
 * real account (AG-3688 spike) a note posted before `releaseControl` showed in
 * the rep's log and stayed after the release, and one posted after never
 * showed. Its echo on the webhook is not a rep reply (`isRepReply`), because
 * it does not come from Agent Workspace.
 * @param credentials - The key.
 * @param conversationId - The conversation.
 * @param text - The note.
 * @param deps - Injected for tests.
 * @param retry - The retry policy.
 */
export async function postBusinessMessage(
  credentials: ConversationsCredentials,
  conversationId: string,
  text: string,
  deps?: ConversationsDeps,
  retry?: ConversationsRetryPolicy,
): Promise<void> {
  await conversationsRequest(credentials, {
    path: `/conversations/${encodeURIComponent(conversationId)}/messages`,
    method: 'POST',
    body: { author: { type: 'business', displayName: 'Vocion' }, content: { type: 'text', text } },
    replaySafe: false,
  }, deps, retry);
}

/** A conversation message, as much as third-party live chat reads. */
export type ConversationsMessage = {
  id: string;
  /** `user` (the end user) or `business` (anyone answering for the business). */
  authorType: string;
  /**
   * The name Zendesk shows for the author (`author.displayName`), as plain
   * text: control characters removed, trimmed, cut to
   * {@link MAX_AUTHOR_NAME_CHARS}. Null when it sends none or an empty one. On
   * a rep's reply from Agent Workspace it should be the agent's name: in the
   * AG-3688 spike (10 Dec 2026) a real rep reply showed the agent's name as its
   * author, and the webhook capture received that message, but which payload
   * field held the name was not recorded. So `services/thirdPartyLiveChat/webhook.ts`
   * logs a rep reply that arrives with none.
   */
  authorName: string | null;
  /** Where a business message came from, like `zd:agentWorkspace`; null when Zendesk did not say. */
  sourceType: string | null;
  /** The text, or null for a message that is not plain text. */
  text: string | null;
  /** When Zendesk received it, ISO 8601. */
  received: string | null;
};

/** The longest author name kept. A name is a label beside a message, not a field for a paste. */
export const MAX_AUTHOR_NAME_CHARS = 200;

/** Control characters (C0 and DEL), which have no place in a name shown beside a message. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point: they are stripped from the name.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/g;

/**
 * The author's name as plain text, or null when there is none to show.
 * @param raw - `author.displayName` as Zendesk sent it.
 */
function authorNameFrom(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let name = raw.replace(CONTROL_CHARACTERS, '').trim().slice(0, MAX_AUTHOR_NAME_CHARS);
  // Never end on half of a surrogate pair the cut split.
  if (/[\uD800-\uDBFF]$/.test(name)) {
    name = name.slice(0, -1);
  }
  name = name.trim();
  return name.length > 0 ? name : null;
}

/**
 * Read a message object from the API or a webhook into the shape third-party live chat uses.
 * Returns null for anything without an id.
 * @param raw - The message object.
 */
export function messageFrom(raw: unknown): ConversationsMessage | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const message = raw as Record<string, unknown>;
  if (typeof message.id !== 'string') {
    return null;
  }
  const author = (message.author ?? {}) as Record<string, unknown>;
  const source = (message.source ?? {}) as Record<string, unknown>;
  const content = (message.content ?? {}) as Record<string, unknown>;
  return {
    id: message.id,
    authorType: typeof author.type === 'string' ? author.type : '',
    authorName: authorNameFrom(author.displayName),
    sourceType: typeof source.type === 'string' ? source.type : null,
    text: content.type === 'text' && typeof content.text === 'string' ? content.text : null,
    received: typeof message.received === 'string' ? message.received : null,
  };
}

/**
 * Whether a message is a rep's reply: written for the business from Agent
 * Workspace. That leaves out the end user's own messages (echoed back to us),
 * anything our own integration posts, and automated business messages from
 * other sources. A rep's reply carried exactly this `source.type` on a real
 * account in the AG-3688 spike (10 Dec 2026).
 * @param message - The message.
 */
export function isRepReply(message: ConversationsMessage): boolean {
  return message.authorType === 'business' && message.sourceType === AGENT_WORKSPACE_SWITCHBOARD && message.text !== null;
}
