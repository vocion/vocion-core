/**
 * Shared request handling for the two import routes.
 *
 * Both take the same body, the connector slug plus the file as text, both are
 * an admin's call, and both refuse the same shapes of nonsense. Reading it in
 * one place keeps the two routes from disagreeing about what a valid request is.
 *
 * The ceiling below bounds what this handler holds; the framework's own body
 * limit for `/rpc` still applies in front of it.
 */

import { isErrorResponse, readJsonBodyWithin } from '@/app/api/v1/_shared';
import { clerkAuth as auth } from '@/libs/Auth';
import { MAX_IMPORT_BYTES } from '@/libs/sources/bulkImport';

/**
 * The most bytes the request may carry. JSON escapes every line break and
 * quote in the file, so a file at the limit travels as up to twice its size.
 */
const MAX_BODY_BYTES = MAX_IMPORT_BYTES * 2 + 1024;

const TOO_LARGE = `That file is larger than the ${Math.round(MAX_IMPORT_BYTES / 1_048_576)} MB limit.`;

export type ImportRequest
  = | { orgId: string; kind: string; csvText: string; refusal: null }
    | { orgId: null; kind: ''; csvText: ''; refusal: Response };

/**
 * Stop here with this answer.
 * @param error - What to tell the caller.
 * @param status - HTTP status.
 */
function refuse(error: string, status: number): ImportRequest {
  return { orgId: null, kind: '', csvText: '', refusal: Response.json({ error }, { status }) };
}

/**
 * Read `{ kind, csv }` off a request from a signed-in admin, or the response
 * that says what is wrong with it. The body is read with a ceiling, so an
 * oversized upload is refused before it is held in memory.
 * @param req - The incoming request.
 */
export async function readImportRequest(req: Request): Promise<ImportRequest> {
  const { orgId, role } = await auth();
  if (!orgId) {
    return refuse('Unauthorized', 401);
  }
  // The same rule as adding one source: a new source reads a vendor's data
  // into the workspace and syncs it every hour.
  if (role !== 'admin') {
    return refuse('Only admins can add a source', 403);
  }

  const body = await readJsonBodyWithin(req, MAX_BODY_BYTES);
  if (isErrorResponse(body)) {
    return body.status === 413 ? refuse(TOO_LARGE, 413) : refuse('Expected a JSON object with "kind" and "csv"', 400);
  }
  if (typeof body.kind !== 'string' || body.kind.length === 0) {
    return refuse('Missing kind', 400);
  }
  if (typeof body.csv !== 'string' || body.csv.trim().length === 0) {
    return refuse('Missing csv', 400);
  }
  if (new TextEncoder().encode(body.csv).length > MAX_IMPORT_BYTES) {
    return refuse(TOO_LARGE, 413);
  }
  return { orgId, kind: body.kind, csvText: body.csv, refusal: null };
}
