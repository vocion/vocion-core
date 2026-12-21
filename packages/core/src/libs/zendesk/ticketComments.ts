/**
 * The public replies support people wrote on a hand-off ticket, read from
 * Zendesk so they can be shown in the chat the ticket was opened from
 * (`services/handoff/ticketReplies.ts`).
 *
 * Who wrote a comment is decided by the author's Zendesk role, never by the
 * words: a public comment by an `agent` or `admin` is a support person's
 * reply; the end user's own comments, private notes and the ticket's first
 * comment (the summary the hand-off wrote) are not. The trigger that tells us
 * a reply happened sends only the ticket id, and this reads the comments
 * themselves, so nothing a trigger body carries is trusted and a reply missed
 * by one delivery is picked up by the next.
 *
 * Endpoint: developer.zendesk.com/api-reference/ticketing/tickets/ticket_comments/
 * (List Comments, with `include=users` sideloading each author, and cursor
 * pagination: developer.zendesk.com/api-reference/introduction/pagination/).
 * Checked against a real hand-off ticket on 21 Dec 2026: comments carry `id`,
 * `author_id`, `public`, `body` and `plain_body`; sideloaded users carry
 * `role` and `alias`; the first comment's author is the ticket's requester.
 *
 * A reply keeps the time it was written (the comment's `created_at`, "The time
 * the comment was created" in the Ticket Comments JSON format on the page
 * above), not the time it was read: the trigger can fire days after a reply, the first time it runs on a
 * ticket, and every reply read then would otherwise show that same time.
 */
import type { ZendeskCredentials, ZendeskDeps } from './client';
import { ZendeskError, zendeskRequest } from './client';
import { HANDOFF_SCOPES } from './tickets';

/** Comments asked for per page, the most cursor pagination allows. */
const COMMENT_PAGE_SIZE = 100;

/**
 * The most pages read from one ticket. A hand-off ticket holds a handful of
 * comments; the cap keeps a ticket with thousands from holding a webhook open.
 * Pages are read newest first, so a capped read still has the latest replies.
 */
const MAX_COMMENT_PAGES = 5;

/**
 * Zendesk roles whose public comments count as a support person's reply.
 * Zendesk's roles are "end-user", "agent" and "admin"; a light or
 * custom-role agent still has role "agent"
 * (developer.zendesk.com/api-reference/ticketing/users/users/, JSON format).
 */
const STAFF_ROLES: ReadonlySet<string> = new Set(['agent', 'admin']);

/** One support person's public reply on a ticket. */
export type TicketStaffReply = {
  /** Zendesk's comment id. */
  commentId: number;
  /** What they wrote, as plain text. */
  text: string;
  /** The name Zendesk shows end users for them: their alias, else their name; null when it has neither. */
  authorName: string | null;
  /**
   * When they wrote it, from the comment's `created_at`; null when Zendesk
   * sent no time this can read, so whoever stores the reply uses its own
   * clock rather than a made-up time.
   */
  createdAt: Date | null;
};

/** A comment, as much of it as this reads. */
type CommentSummary = { id: number; authorId: number | null; isPublic: boolean; text: string; createdAt: Date | null };

/**
 * The shape of Zendesk's `created_at`: a date and time with its zone, such as
 * `2009-07-20T22:55:29Z` in Zendesk's own example, captured as year, month,
 * day, hour, minute and second. Fractional seconds and a `+hh:mm` offset are
 * read too. Anything else is not read as a time, since `new Date()` turns many
 * other strings into a date nobody meant.
 */
const ZENDESK_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** A comment's author, as much of them as this reads. */
type AuthorSummary = { role: string; shownName: string | null };

/** One page of comments, newest first, with the authors Zendesk sideloaded. */
type CommentPage = { comments: CommentSummary[]; authors: Map<number, AuthorSummary>; nextCursor: string | null };

/**
 * The ticket's public replies by support people, oldest first. Empty when the
 * ticket is gone (404). The ticket's first comment is left out: it is the
 * summary the hand-off itself filed, whoever Zendesk recorded as its author.
 * @param credentials - The source's Zendesk client.
 * @param ticketId - The ticket.
 * @param deps - Injected for tests.
 * @returns The replies, and whether every comment on the ticket was read (false when the page cap cut it short).
 */
export async function ticketStaffReplies(credentials: ZendeskCredentials, ticketId: number, deps: ZendeskDeps = {}): Promise<{ replies: TicketStaffReply[]; complete: boolean }> {
  const newestFirst: CommentSummary[] = [];
  const authors = new Map<number, AuthorSummary>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
    const read = await readCommentPage(credentials, ticketId, cursor, deps);
    if (!read) {
      return { replies: [], complete: true };
    }
    newestFirst.push(...read.comments);
    for (const [id, author] of read.authors) {
      authors.set(id, author);
    }
    cursor = read.nextCursor;
    if (cursor === null) {
      break;
    }
  }
  const complete = cursor === null;
  // Zendesk numbers comments in the order they were made, so the order is
  // made certain here rather than trusted to the query's `sort`.
  newestFirst.sort(byIdDescending);
  // Read to the end, the oldest comment is the ticket's first: the hand-off's own summary.
  const withoutSummary = complete ? newestFirst.slice(0, -1) : newestFirst;
  return { replies: staffRepliesOf(withoutSummary, authors).reverse(), complete };
}

/**
 * Sort order for comments, newest (highest id) first.
 * @param a - One comment.
 * @param b - The other.
 */
function byIdDescending(a: CommentSummary, b: CommentSummary): number {
  return b.id - a.id;
}

/**
 * The public comments by an agent or admin that have words, newest first.
 * @param comments - The comments, newest first.
 * @param authors - Their authors by user id.
 */
function staffRepliesOf(comments: CommentSummary[], authors: Map<number, AuthorSummary>): TicketStaffReply[] {
  const replies: TicketStaffReply[] = [];
  for (const comment of comments) {
    const author = comment.authorId === null ? undefined : authors.get(comment.authorId);
    if (!comment.isPublic || !author || !STAFF_ROLES.has(author.role) || comment.text === '') {
      continue;
    }
    replies.push({ commentId: comment.id, text: comment.text, authorName: author.shownName, createdAt: comment.createdAt });
  }
  return replies;
}

/**
 * One page of a ticket's comments, newest first, or null when Zendesk
 * answers 404 for the ticket.
 * @param credentials - The client.
 * @param ticketId - The ticket.
 * @param cursor - The page to start after, or null for the newest.
 * @param deps - Injected for tests.
 */
async function readCommentPage(credentials: ZendeskCredentials, ticketId: number, cursor: string | null, deps: ZendeskDeps): Promise<CommentPage | null> {
  // `sort=-created_at` is what orders cursor pages newest first: `sort_order=desc`
  // is ignored once `page[size]` is sent (both checked on a dev ticket, 21 Dec 2026).
  const query = new URLSearchParams({ 'include': 'users', 'sort': '-created_at', 'page[size]': String(COMMENT_PAGE_SIZE) });
  if (cursor !== null) {
    query.set('page[after]', cursor);
  }
  const path = `/api/v2/tickets/${ticketId}/comments?${query.toString()}`;
  let answer: Record<string, unknown>;
  try {
    answer = await zendeskRequest(credentials, { path, scopes: HANDOFF_SCOPES }, deps);
  } catch (error) {
    if (error instanceof ZendeskError && error.status === 404) {
      return null;
    }
    throw error;
  }
  return {
    comments: commentsOf(answer.comments),
    authors: authorsOf(answer.users),
    nextCursor: nextCursorOf(answer.meta),
  };
}

/**
 * The comments in an answer, skipping any without a numeric id.
 * @param raw - The answer's `comments`.
 */
function commentsOf(raw: unknown): CommentSummary[] {
  const comments: CommentSummary[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const comment = item as { id?: unknown; author_id?: unknown; public?: unknown; plain_body?: unknown; body?: unknown; created_at?: unknown } | null;
    if (typeof comment?.id !== 'number') {
      continue;
    }
    comments.push({
      id: comment.id,
      authorId: typeof comment.author_id === 'number' ? comment.author_id : null,
      isPublic: comment.public === true,
      text: commentTextOf(comment.plain_body, comment.body),
      createdAt: commentTimeOf(comment.created_at),
    });
  }
  return comments;
}

/**
 * The first and last years, in UTC, a stored time may fall in. An offset can
 * carry a written year across either end. Past 9999
 * (`9999-12-31T23:59:59-05:00` is 10000 in UTC) Postgres refuses the insert,
 * failing every reply delivered with it. Below 100
 * (`0100-01-01T00:00:00+05:00` is 99 in UTC) the time is stored but read back
 * as 19xx, a time nobody wrote.
 */
const FIRST_STORABLE_YEAR = 100;
const LAST_STORABLE_YEAR = 9999;

/**
 * When a comment was written, or null when its `created_at` is missing, not
 * in Zendesk's format, names a day or time that does not exist, or falls
 * outside the years that can be stored and read back.
 * @param raw - The comment's `created_at`.
 */
function commentTimeOf(raw: unknown): Date | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const parts = ZENDESK_TIME.exec(raw);
  if (!parts || !namesARealMoment(parts)) {
    return null;
  }
  const at = new Date(raw);
  if (Number.isNaN(at.getTime()) || at.getUTCFullYear() < FIRST_STORABLE_YEAR || at.getUTCFullYear() > LAST_STORABLE_YEAR) {
    return null;
  }
  return at;
}

/**
 * Whether the date and time as written exist on the calendar. `new Date()`
 * rolls an impossible one over instead of refusing it (30 February becomes
 * 2 March, hour 24 the next day), which would store a time nobody wrote. The
 * zone does not matter here: a day or an hour either exists or does not.
 * @param parts - {@link ZENDESK_TIME}'s match: year, month, day, hour, minute, second.
 */
function namesARealMoment(parts: RegExpExecArray): boolean {
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const asWritten = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return asWritten.getUTCFullYear() === year
    && asWritten.getUTCMonth() === month - 1
    && asWritten.getUTCDate() === day
    && asWritten.getUTCHours() === hour
    && asWritten.getUTCMinutes() === minute
    && asWritten.getUTCSeconds() === second;
}

/**
 * A comment's words as plain text: `plain_body` (formatting taken out), else
 * `body`, trimmed. Empty when it has neither, as an attachment-only comment can.
 * @param plainBody - The comment's `plain_body`.
 * @param body - The comment's `body`.
 */
function commentTextOf(plainBody: unknown, body: unknown): string {
  if (typeof plainBody === 'string' && plainBody.trim() !== '') {
    return plainBody.trim();
  }
  return typeof body === 'string' ? body.trim() : '';
}

/**
 * The sideloaded users by id.
 * @param raw - The answer's `users`.
 */
function authorsOf(raw: unknown): Map<number, AuthorSummary> {
  const authors = new Map<number, AuthorSummary>();
  for (const item of Array.isArray(raw) ? raw : []) {
    const user = item as { id?: unknown; role?: unknown; alias?: unknown; name?: unknown } | null;
    if (typeof user?.id !== 'number') {
      continue;
    }
    authors.set(user.id, { role: typeof user.role === 'string' ? user.role : '', shownName: shownNameOf(user.alias, user.name) });
  }
  return authors;
}

/**
 * The name Zendesk shows end users: the agent's alias when set, else their name.
 * @param alias - The user's `alias`.
 * @param name - The user's `name`.
 */
function shownNameOf(alias: unknown, name: unknown): string | null {
  if (typeof alias === 'string' && alias.trim() !== '') {
    return alias.trim();
  }
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
}

/**
 * The cursor for the next page, or null on the last one.
 * @param raw - The answer's `meta`.
 */
function nextCursorOf(raw: unknown): string | null {
  const meta = raw as { has_more?: unknown; after_cursor?: unknown } | null | undefined;
  return meta?.has_more === true && typeof meta.after_cursor === 'string' && meta.after_cursor !== '' ? meta.after_cursor : null;
}
