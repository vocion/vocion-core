import { NextResponse } from 'next/server';
import { apiListDecidedReviews } from '@/services/writeApi';
import { authApi, isErrorResponse, readPagination, writeApiErrorResponse } from '../../_shared';

/**
 * GET /api/v1/reviews/decided
 *
 * The action runs a person has decided, one item per decision, each with what
 * the agent had recommended and how confident it was: the pair `/reviews`
 * stops showing once an item leaves the queue. Read-only; it is the record
 * the agreement score beside a review card is counted from.
 *
 * Each item carries `runId`, `subjectKey`, `agentSlug`, `recommended`
 * (`approve` | `reject` | `snooze`, or null when the agent stated no view),
 * `decision` (`approved` | `edited` | `rejected`), `agreed`, `confidence`
 * (0-1 or null), `autoExecuted`, `decidedBy`, `decidedAt`, and the run as it
 * is now: `runStatus`, and `rejectionReason` while it stands rejected. A run
 * that was rejected, reopened and decided again has an item per decision, and
 * `runStatus` says which stands.
 *
 * Oldest decision first, so an offset names the same rows on every read and
 * a client can page a whole window while people keep deciding.
 *
 * Query parameters:
 * - `since` — an ISO 8601 date or date-time; only decisions made at or after
 *   it. Anything that is not a date is a 400, never a silent read of all time.
 * - `subjectKey` — only decisions on this action id or trust-ladder key
 *   (`objects.propose_candidate.event_candidate`).
 * - `limit`, `offset` — the page window. The response carries the real total.
 *
 * Auth: tenant API token or dashboard session.
 * @param req - The incoming request.
 */
export async function GET(req: Request) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const url = new URL(req.url);
  const { limit, offset } = readPagination(url);
  try {
    return NextResponse.json(await apiListDecidedReviews(caller, {
      since: url.searchParams.get('since') ?? undefined,
      subjectKey: url.searchParams.get('subjectKey') ?? undefined,
      limit,
      offset,
    }));
  } catch (e) {
    return writeApiErrorResponse(e);
  }
}
