import { z } from 'zod';
import { MAX_END_USER_ID_CHARS } from '@/services/ConversationService';

/**
 * The query fields both end-user history routes read
 * (`GET /api/v1/conversations` and `GET /api/v1/conversations/:id/messages`),
 * written once so the two cannot disagree on what an end user id or a page
 * size is.
 */

/**
 * `endUserId`: the calling app's own id for the person, the one it sends as
 * `ask_workspace`'s `end_user_id`, with the same limits: trimmed, 1 to
 * {@link MAX_END_USER_ID_CHARS} characters. A NUL character is refused too:
 * Postgres cannot hold one in text and answers the query with an error, so it
 * would be a 500, and no id `ask_workspace` stored can contain one.
 */
export const EndUserIdQueryField = z.string().trim().min(1, 'endUserId is required').max(MAX_END_USER_ID_CHARS, `endUserId must be at most ${MAX_END_USER_ID_CHARS} characters`).refine(hasNoNulCharacter, 'endUserId must not contain a NUL character');

/**
 * Whether a value is free of NUL (`\u0000`), which Postgres text cannot hold.
 * @param value - The value.
 */
function hasNoNulCharacter(value: string): boolean {
  return !value.includes('\u0000');
}

/**
 * `limit`: a whole number from 1. Larger than a route's maximum is not an
 * error: the service gives that maximum, the way every `/api/v1` page size
 * does (`readPagination`, the third-party live chat read), because a paging
 * bug in a client should not break the page.
 */
export const PageLimitQueryField = z.string().regex(/^\d{1,15}$/, 'limit must be a whole number').transform(Number).pipe(z.number().int().min(1, 'limit must be at least 1'));

/**
 * A query value that may be left out: absent and empty (`?limit=`) both read
 * as left out, as the third-party live chat read treats them.
 * @param raw - `searchParams.get(…)`.
 */
export function optionalQueryValue(raw: string | null): string | undefined {
  return raw === null || raw === '' ? undefined : raw;
}

/**
 * Every problem zod found, in one line for the 400's message.
 * @param error - The failed parse.
 */
export function describeQueryProblems(error: z.ZodError): string {
  return error.issues.map(describeQueryProblem).join('; ');
}

/**
 * One problem zod found, named by the field it is about.
 * @param issue - One issue.
 */
function describeQueryProblem(issue: z.ZodError['issues'][number]): string {
  return `${issue.path.join('.')}: ${issue.message}`;
}
