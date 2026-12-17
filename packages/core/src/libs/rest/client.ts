/**
 * The one HTTP client behind every call a `rest` source makes — the read
 * tools, the `rest.request` action and Test connection all go through here,
 * so the auth header, the timeout, the error shaping and the response
 * trimming exist exactly once.
 *
 * Failures are DATA, never throws (the same contract as `libs/hubspot/client.ts`
 * and `libs/apollo/client.ts`): a tool hands the failure object straight back
 * to the model, which can then say "the token was refused" instead of eating
 * an opaque exception. The action, whose contract is throw-on-failure,
 * unwraps and throws itself.
 *
 * The token is used for the `Authorization` header and nowhere else — never
 * in a message, a log line, a result or a thrown error. An end user's token
 * (`spec.ts` `endUserHeader`) is held to the same rule.
 */

import type { RestMethod } from './spec';

/** The two values the `rest` credential platform stores. */
export type RestCredentials = { baseUrl: string; token: string };

/**
 * Why a call did not produce data. Each code is one sentence the model or a
 * reviewer acts on; `http_401` and `http_403` say out loud that the token may
 * have expired or lack rights, since that is the fix and it is not the model's.
 */
export type RestErrorCode
  = | 'no_credentials'
    | 'http_401'
    | 'http_403'
    | 'http_404'
    | 'http_4xx'
    | 'http_5xx'
    | 'timeout'
    | 'invalid_json'
    | 'network_error';

export type RestFailure = {
  ok: false;
  error: RestErrorCode;
  /** The HTTP status, or null when no response arrived. */
  status: number | null;
  message: string;
  /** The response body, parsed when it was JSON, else its leading text. */
  body?: unknown;
};

export type RestResult = { ok: true; status: number; data: unknown } | RestFailure;

/** How long a call may take before it is reported as `timeout`. */
export const REST_TIMEOUT_MS = 15_000;

/** How much of an error body rides in a failure message. */
const ERROR_BODY_CHARS = 500;

/**
 * The credential pair out of a vault document, or undefined when either half
 * is missing.
 * @param credentials - The decrypted `rest` credential, if any.
 */
export function restCredentialsOf(credentials?: Record<string, unknown> | null): RestCredentials | undefined {
  const baseUrl = credentials?.baseUrl;
  const token = credentials?.token;
  if (typeof baseUrl !== 'string' || !/^https?:\/\/\S+$/i.test(baseUrl.trim()) || typeof token !== 'string' || token.trim() === '') {
    return undefined;
  }
  return { baseUrl: baseUrl.trim(), token: token.trim() };
}

/**
 * The failure for a source with nothing in the vault, naming the fix.
 * @param sourceSlug - The source the call was for.
 */
export function noRestCredentials(sourceSlug: string): RestFailure {
  return {
    ok: false,
    error: 'no_credentials',
    status: null,
    message: `No credential is connected for the "${sourceSlug}" source, so its API cannot be called. Connect a base URL and bearer token for it on the Connectors page. Say that rather than guessing.`,
  };
}

/**
 * The full URL for a call: the base with any trailing slash removed, the
 * rendered path, and the query parameters that resolved to something.
 * @param baseUrl - From the credential.
 * @param path - Already rendered (`renderPath`).
 * @param query - Already rendered (`renderQuery`).
 */
export function buildUrl(baseUrl: string, path: string, query: Record<string, string> = {}): string {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const params = new URLSearchParams(query).toString();
  return params ? `${url}${url.includes('?') ? '&' : '?'}${params}` : url;
}

/**
 * Walk a dotted path into a JSON document. Undefined when any step is
 * missing — the caller says so rather than returning the whole document.
 * @param data - The parsed response.
 * @param path - `data.items`, or undefined for the whole document.
 */
export function pickPath(data: unknown, path: string | undefined): unknown {
  if (!path) {
    return data;
  }
  let cursor: unknown = data;
  for (const segment of path.split('.')) {
    if (typeof cursor !== 'object' || cursor === null) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/**
 * A response as compact JSON text, cut at `maxChars` with a notice that says
 * the total length — so the model knows it is reading a prefix, and can ask
 * for a narrower call instead of treating the cut as the end of the list.
 *
 * Compact, not pretty: indentation doubled every payload against the cap and
 * against the model's context (a 29-row project page was ~26k characters
 * pretty and ~13k compact), and the model reads either. The cap measures
 * this form.
 * @param data - What to render.
 * @param maxChars - The cap.
 */
export function capJson(data: unknown, maxChars: number): string {
  const text = data === undefined ? 'null' : JSON.stringify(data);
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n… [truncated: the response is ${text.length} characters; the first ${maxChars} are shown. Narrow the call to see the rest.]`;
}

/**
 * A response body as data: JSON when it parses, else its leading text.
 * @param text - The raw body.
 */
function bodyOf(text: string): unknown {
  if (text.trim() === '') {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text.slice(0, ERROR_BODY_CHARS);
  }
}

/**
 * The failure for a non-2xx status, with the body the API sent.
 * @param status - The HTTP status.
 * @param text - The raw body.
 */
function httpFailure(status: number, text: string): RestFailure {
  const body = bodyOf(text);
  const excerpt = typeof body === 'string' ? body : JSON.stringify(body).slice(0, ERROR_BODY_CHARS);
  if (status === 401 || status === 403) {
    return {
      ok: false,
      error: status === 401 ? 'http_401' : 'http_403',
      status,
      message: `The API answered ${status}: the connected token was refused. It may have expired or lack the rights this endpoint needs — reconnect the credential on the Connectors page. Response: ${excerpt}`,
      body,
    };
  }
  if (status === 404) {
    return { ok: false, error: 'http_404', status, message: `The API answered 404: nothing exists at that path. Check the identifier. Response: ${excerpt}`, body };
  }
  if (status >= 500) {
    return { ok: false, error: 'http_5xx', status, message: `The API answered ${status}: it failed on its side. Try again later. Response: ${excerpt}`, body };
  }
  return { ok: false, error: 'http_4xx', status, message: `The API answered ${status}: it rejected the request. Response: ${excerpt}`, body };
}

/** The headers the client sets itself; an extra header never names one. */
const CLIENT_HEADERS = new Set(['authorization', 'accept', 'content-type']);

/**
 * One call to the API, with the bearer token on it.
 * @param req - The call.
 * @param req.credentials - Where and as whom.
 * @param req.method - HTTP method.
 * @param req.path - The path, already rendered.
 * @param req.query - Query parameters, already rendered.
 * @param req.body - A JSON body, already rendered; sent for every method but GET.
 * @param req.headers - Extra headers for this call (an end user's token, `spec.ts` `endUserHeader`); never logged, and never over the client's own.
 * @param req.timeoutMs - Override for tests.
 */
export async function restCall(req: {
  credentials: RestCredentials;
  headers?: Record<string, string>;
  method: RestMethod;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}): Promise<RestResult> {
  const url = buildUrl(req.credentials.baseUrl, req.path, req.query);
  // Header names are case-insensitive: an extra `authorization` beside our
  // `Authorization` would be sent as a second value, so the client's own go
  // first, and the extras are keyed lowercase so two that differ only in case
  // collapse to one rather than both going out.
  const extra = Object.entries(req.headers ?? {})
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .filter(([name]) => !CLIENT_HEADERS.has(name));
  const headers: Record<string, string> = {
    ...Object.fromEntries(extra),
    Authorization: `Bearer ${req.credentials.token}`,
    Accept: 'application/json',
  };
  const hasBody = req.method !== 'GET' && req.body !== undefined;
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? REST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: req.method,
      headers,
      body: hasBody ? JSON.stringify(req.body) : undefined,
      signal: controller.signal,
      // A redirect to another host drops Authorization but keeps every other
      // header, so a call carrying an extra one (an end user's token) is not
      // followed: the 3xx comes back as a failure instead.
      ...(extra.length > 0 ? { redirect: 'manual' as const } : {}),
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    if (controller.signal.aborted || name === 'AbortError' || name === 'TimeoutError') {
      return { ok: false, error: 'timeout', status: null, message: `The API did not answer within ${Math.round((req.timeoutMs ?? REST_TIMEOUT_MS) / 1000)}s. Try again, or narrow the call.` };
    }
    // A header value fetch refuses is quoted in its error, so with an extra header (an end user's token) on
    // the call the error's own text is never passed on.
    const detail = extra.length > 0 ? 'the request could not be sent' : (err instanceof Error ? err.message : String(err));
    return { ok: false, error: 'network_error', status: null, message: `The API could not be reached: ${detail}` };
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text().catch(() => '');
  if (!response.ok) {
    return httpFailure(response.status, text);
  }
  if (text.trim() === '') {
    return { ok: true, status: response.status, data: null };
  }
  try {
    return { ok: true, status: response.status, data: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      error: 'invalid_json',
      status: response.status,
      message: `The API answered ${response.status} but the body is not JSON. It starts: ${text.slice(0, 200)}`,
      body: text.slice(0, ERROR_BODY_CHARS),
    };
  }
}
