/**
 * The time shown beside a chat message (AG-3651).
 *
 * Both bubbles carry one: the person's message under its bubble, the agent's
 * reply in its header line. A time alone is ambiguous once a thread spans
 * days ("3:14 PM" on a reply from last Tuesday reads as today), so a message
 * from an earlier day says its date too, and one from an earlier year its year.
 *
 * The instant is the saved row's `created_at` after a reload, and the
 * browser's clock for a turn sent in this tab (`useChatSession`), so the
 * same message reads the same either way. It is drawn in the viewer's own
 * zone: a chat time answers "when did I see this", which is the reader's
 * clock, unlike the workspace-zone times the agent is told
 * (`libs/time/zone.ts`). It is written in the app's language, which
 * `MessageList` passes down from `useLocale()`, so a French page reads
 * "28 nov., 9:04" rather than the browser's "Nov 28, 9:04 AM".
 */
import { sameDay } from '@/libs/time/zone';

/** What `formatMessageTime` draws against; the defaults are the viewer's own. */
export type MessageTimeContext = {
  /** The instant "today" is judged against (epoch ms). Defaults to now. */
  now?: number;
  /** IANA zone the time is drawn in. Defaults to the browser's zone. */
  timeZone?: string;
  /** BCP 47 locale. Defaults to the browser's locale. */
  locale?: string;
};

/**
 * `3:14 PM` for a message sent today, `Nov 28, 3:14 PM` for an earlier day
 * this year, `Nov 28, 2025, 3:14 PM` for an earlier year.
 * @param at - When the message was saved (epoch ms).
 * @param context - Now, zone and locale; tests pin them, the app leaves them to the browser.
 */
export function formatMessageTime(at: number, context: MessageTimeContext = {}): string {
  const timeZone = context.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sent = new Date(at);
  const now = new Date(context.now ?? Date.now());
  if (sameDay(sent, now, timeZone)) {
    return new Intl.DateTimeFormat(context.locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(sent);
  }
  const sameYear = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(sent)
    === new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(now);
  return new Intl.DateTimeFormat(context.locale, {
    timeZone,
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' as const }),
    hour: 'numeric',
    minute: '2-digit',
  }).format(sent);
}

/**
 * A saved row's `createdAt` as epoch ms, or undefined when it has none.
 * The conversations router sends a `Date`; a row that came through JSON
 * (a stash, an older client) carries the ISO string instead.
 * @param value - The row's `createdAt`, as it arrived.
 */
export function savedAtOf(value: Date | string | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}
