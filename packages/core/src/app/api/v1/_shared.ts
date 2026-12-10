import type { NextResponse as NextResponseType } from 'next/server';
import type { ApiCaller } from '@/services/writeApi';
import { NextResponse } from 'next/server';
import { clerkAuth } from '@/libs/Auth';
import { clientIp } from '@/libs/http/clientIp';
import { describeWait, hit, RATE_LIMITS } from '@/libs/rateLimit';
import { authenticateBearer } from '@/services/ApiTokenService';
import { AuthzDeniedError, enforce, normalizeWorkspaceRole } from '@/services/authz';
import { WriteApiError } from '@/services/writeApi';

/**
 * Shared plumbing for the `/api/v1` route handlers: authentication, error
 * bodies, and pagination parsing.
 *
 * Every endpoint accepts **either** credential:
 *
 * - `Authorization: Bearer vcn_live_…` — a tenant API token. This is how an
 *   external app (the Larkfield admin panel, for one) drives Vocion.
 * - A signed-in dashboard session cookie, for calls made from the browser.
 *
 * Both resolve to the same {@link ApiCaller}, so a handler never has to care
 * which one it got, and the authorization check below runs identically for both.
 */

/**
 * The 429 an `/api/v1` caller gets, in the API's error shape, with
 * `Retry-After`.
 * @param retryAfterSeconds - How long to wait.
 */
function rateLimited(retryAfterSeconds: number): NextResponseType {
  const response = jsonError('RATE_LIMITED', `Too many requests. Try again in ${describeWait(retryAfterSeconds)}.`, 429, { retryAfterSeconds });
  response.headers.set('Retry-After', String(retryAfterSeconds));
  return response;
}

/**
 * Authenticate an API request as a tenant token or a dashboard session.
 *
 * An `Authorization` header, when present, is the credential — a bad token is a
 * 401 and never silently falls back to whatever cookie the request happened to
 * carry. With no header at all, the signed-in session is used instead.
 *
 * Rate limits ride along, because every handler already starts here: a cap per
 * address before anything else, a cap per caller once it is known, and a
 * slower answer (429 instead of 401) for an address that keeps presenting bad
 * tokens (`libs/rateLimit`). Each refusal is a 429 with `Retry-After`.
 *
 * A valid token is never refused because of the bad ones: the token is checked
 * first and the bad-token count only decides how a FAILURE is answered. On
 * Cloud, tenants' automations share egress addresses (an automation platform,
 * a CI runner, a corporate NAT), and one tenant's integration retrying a
 * revoked token must not lock another tenant out of the API.
 * @param req - The incoming request. Omit it to force session-only authentication.
 */
export async function authApi(req?: Request): Promise<ApiCaller | NextResponseType> {
  const ip = req ? clientIp(req.headers) : null;
  const fromIp = await hit(RATE_LIMITS.apiPerIp, ip);
  if (!fromIp.allowed) {
    return rateLimited(fromIp.retryAfterSeconds);
  }
  const caller = await identifyCaller(req, ip);
  if (caller instanceof NextResponse) {
    return caller;
  }
  const perCaller = await hit(RATE_LIMITS.apiPerCaller, caller.actorId);
  if (!perCaller.allowed) {
    return rateLimited(perCaller.retryAfterSeconds);
  }
  return caller;
}

async function identifyCaller(req: Request | undefined, ip: string | null): Promise<ApiCaller | NextResponseType> {
  const authHeader = req?.headers.get('authorization');
  if (authHeader) {
    const identity = await authenticateBearer(authHeader);
    if (!identity) {
      const failures = await hit(RATE_LIMITS.apiAuthFailuresPerIp, ip);
      return failures.allowed
        ? jsonError('UNAUTHORIZED', 'Missing or invalid bearer token', 401)
        : rateLimited(failures.retryAfterSeconds);
    }
    return {
      orgId: identity.orgId,
      actorId: `token:${identity.tokenId}`,
      principal: identity.principal,
      source: 'token',
    };
  }

  const { userId, orgId, role, workspaceRole } = await clerkAuth();
  if (!userId || !orgId) {
    return jsonError('UNAUTHORIZED', 'Missing or invalid credentials', 401);
  }
  return {
    orgId,
    actorId: userId,
    principal: {
      kind: 'user',
      id: userId,
      // The role held in THIS workspace, resolved per request by
      // `resolveTenancyForUser`. The account role is the fallback for a session
      // issued before that field existed; the two vocabularies are the same
      // two names now, so there is no mapping left to apply.
      role: workspaceRole ?? role ?? 'member',
      scope: { orgId },
    },
    source: 'session',
  };
}

/**
 * Check that the caller holds a capability, returning a 403 body when it does
 * not and `null` when it does. Handlers guard with:
 *
 * ```ts
 * const denied = requireCapability(caller, 'approve');
 * if (denied) { return denied; }
 * ```
 *
 * The capability strings `/api/v1` uses today:
 *
 * - `approve`, decide, route, snooze or triage a review item, and decide a
 *   learning candidate. Owners, PMs and client-reviewers hold it by role.
 * - `manage_sources`, read and write the source registry
 *   (`/api/v1/sources`, `/api/v1/sources/:slug/sync`) and read agent budgets
 *   (`/api/v1/budgets`). Nothing grants it by role, so a tenant token driving
 *   the registry must carry `manage_sources` or `*` in its grants.
 * Note that this is a grant check in mode `'mutate'`: an owner/PM token and any
 * `['*']` token pass whatever the string, and a narrow-grant token is refused
 * the plain reads too. That asymmetry is deliberate, the registry says which
 * sites a tenant scrapes, which is not public within a workspace.
 * @param caller
 * @param action - The capability name, e.g. `approve` or `manage_sources`.
 */
export function requireCapability(caller: ApiCaller, action: string): NextResponseType | null {
  try {
    enforce(caller.principal, { kind: 'action', action, scope: { orgId: caller.orgId } }, 'mutate');
    return null;
  } catch (e) {
    if (e instanceof AuthzDeniedError) {
      return jsonError('FORBIDDEN', `Not allowed to ${action}: ${e.decision.reason}`, 403);
    }
    throw e;
  }
}

/**
 * Refuse a caller who is not a workspace admin, returning a 403 body, or
 * `null` for an admin. A grant check (`requireCapability`) lets a member's
 * session through, since members hold `*`, and an admin token passes any grant
 * check, so a route that only admins may use on the dashboard checks the role
 * instead. A token's role is the one it was minted with. Its grants are not
 * consulted: they add to what the role allows and never narrow it
 * (`hasGrant` in `authz.ts`), so they cannot make a member an admin.
 * @param caller - The authenticated caller.
 * @param what - What the caller tried, for the message, e.g. `save a login app`.
 */
export function requireWorkspaceAdmin(caller: ApiCaller, what: string): NextResponseType | null {
  return normalizeWorkspaceRole(caller.principal.role) === 'admin'
    ? null
    : jsonError('FORBIDDEN', `Only a workspace admin can ${what}.`, 403);
}

/**
 * Read a numeric `:id` path segment, or return the 400 body to send back.
 *
 * Strict on purpose: `Number.parseInt` reads `"12abc"` as `12`, which would act
 * on a record the client never named. Only digits are accepted.
 * @param raw - The raw path segment.
 * @param what - What the id names, for the error message.
 */
export function readIdParam(raw: string, what: string): number | NextResponseType {
  if (!/^\d+$/.test(raw)) {
    return jsonError('VALIDATION_FAILED', `${what} id must be a positive integer`, 400);
  }
  return Number.parseInt(raw, 10);
}

/** Page window for a list endpoint, clamped so one request cannot scan a table. */
export type PageWindow = { limit: number; offset: number };

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;

/**
 * Read `limit` and `offset` from a request URL. Both are clamped: a missing,
 * unparseable or out-of-range value falls back to the default rather than
 * erroring, because a paging bug in a client should not break the page.
 * @param url
 */
export function readPagination(url: URL): PageWindow {
  const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const rawOffset = Number.parseInt(url.searchParams.get('offset') ?? '', 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(rawLimit, MAX_PAGE_LIMIT)
    : DEFAULT_PAGE_LIMIT;
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  return { limit, offset };
}

/**
 * The one error shape every `/api/v1` endpoint emits.
 * @param code
 * @param message
 * @param status
 * @param details
 */
export function jsonError(code: string, message: string, status: number, details?: Record<string, unknown>): NextResponseType {
  return NextResponse.json(
    { error: { code, message, details: details ?? null } },
    { status },
  );
}

/**
 * Map a thrown {@link WriteApiError} to its JSON body; rethrow anything else so
 * a genuine fault still surfaces as a 500 with a stack trace.
 * @param error
 */
export function writeApiErrorResponse(error: unknown): NextResponseType {
  if (error instanceof WriteApiError) {
    return jsonError(error.code, error.message, error.status);
  }
  throw error;
}

/**
 * Parse a request body as JSON, or return the 400 body to send back.
 * @param req
 */
export async function readJsonBody(req: Request): Promise<Record<string, unknown> | NextResponseType> {
  try {
    const body = await req.json();
    // `typeof` calls an array an object, so it needs saying separately: a JSON
    // array carries none of the named fields a handler goes on to read.
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonError('VALIDATION_FAILED', 'Request body must be a JSON object', 400);
    }
    return body as Record<string, unknown>;
  } catch (error) {
    // The error's name only: a JSON parse error quotes a slice of the body it
    // could not read, and a body can carry a secret (`/api/v1/login-apps`).
    console.error('[api/v1] request body was not valid JSON', { errorName: error instanceof Error ? error.name : 'unknown' });
    return jsonError('VALIDATION_FAILED', 'Request body must be JSON', 400);
  }
}

/** What {@link readJsonBodyWithin} first sets aside when the request states no length; it doubles as the body arrives. */
const BODY_BUFFER_START_BYTES = 16 * 1024;

/**
 * Parse a request body as a JSON object of at most `maxBytes` bytes, or
 * return the error body to send back: 413 over the limit, 400 when it is not
 * JSON or not an object.
 *
 * The limit holds whatever the client says: a `Content-Length` over it is
 * refused unread, and the body is counted as it streams in and the read
 * stopped at the first chunk that passes the limit, so a missing or false
 * header buys nothing. Each chunk is copied into one buffer of at most
 * `maxBytes` and not kept, so this reader holds at most the limit (twice it
 * for the moment the buffer grows) however the body is cut up; a body sent a
 * byte at a time once cost a chunk object per byte. It bounds this reader only: whatever the framework
 * buffers before the handler runs (Next clones the body of every request the
 * proxy matcher covers) is outside it — see `config.matcher` in `proxy.ts`.
 * Nothing in the answer quotes the body.
 * @param req - The request.
 * @param maxBytes - The most bytes the body may have.
 */
export async function readJsonBodyWithin(req: Request, maxBytes: number): Promise<Record<string, unknown> | NextResponseType> {
  const tooLarge = () => jsonError('PAYLOAD_TOO_LARGE', `Request body must be at most ${maxBytes} bytes.`, 413);
  const declared = Number(req.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return tooLarge();
  }
  // Sized from the header when there is one; a header that lied short only
  // costs a regrowth, never more than the limit.
  let buffer = new Uint8Array(Math.min(maxBytes, Number.isFinite(declared) && declared > 0 ? declared : BODY_BUFFER_START_BYTES));
  let total = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
      if (total + value.byteLength > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(total + value.byteLength, buffer.byteLength * 2)));
        grown.set(buffer.subarray(0, total));
        buffer = grown;
      }
      buffer.set(value, total);
      total += value.byteLength;
    }
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(buffer.subarray(0, total)));
  } catch (error) {
    // The error's name only, as `readJsonBody`: a parse error quotes the body.
    console.error('[api/v1] request body was not valid JSON', { errorName: error instanceof Error ? error.name : 'unknown' });
    return jsonError('VALIDATION_FAILED', 'Request body must be JSON', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError('VALIDATION_FAILED', 'Request body must be a JSON object', 400);
  }
  return body as Record<string, unknown>;
}

/**
 * Read a path segment that names a row by its `serial` id, or return the 400
 * body to send back. As {@link readIdParam}, and also no longer than a
 * Postgres `integer` can hold: a larger number names no row, and sent to the
 * database it fails the query (a 500) rather than finding nothing.
 * @param raw - The raw path segment.
 * @param what - What the id names, for the error message, e.g. `conversation`.
 */
export function readSerialIdParam(raw: string, what: string): number | NextResponseType {
  // Ten digits at most before any parse: the value is never read from a longer segment.
  if (raw.length > 10 || !/^\d+$/.test(raw) || Number(raw) > 2_147_483_647) {
    return jsonError('VALIDATION_FAILED', `${what} id must be a whole number from 0 to 2147483647`, 400);
  }
  return Number(raw);
}

/**
 * True when a helper returned an error response rather than a value.
 * @param value
 */
export function isErrorResponse(value: unknown): value is NextResponseType {
  return value instanceof NextResponse;
}
