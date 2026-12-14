/**
 * Google Calendar connector — ingest events as retrievable documents so
 * briefings can answer "what's on the calendar today / this week / what
 * did we meet about."
 *
 * Auth: same durable Google OAuth as gmail/drive (see googleAuth) with the
 * `calendar.events.readonly` scope (events only; a
 * non-primary `calendarId` still works, since the scope reads events on every
 * calendar the account can see). Incremental: when `ctx.since` is set, only
 * events UPDATED at/after it are fetched (`updatedMin`); a full sync walks a
 * rolling window (`pastDays` back → `futureDays` ahead) so the index holds
 * recent history plus the upcoming schedule without unbounded growth.
 */

import type { SourceConnector, SourceContext } from './types';
import type { IngestDoc } from '@/services/IngestionService';
import { z } from 'zod';
import { resolveGoogleAccessToken } from './googleAuth';

const calendarConfigSchema = z.object({
  /** Calendar to sync — `primary` or a calendar id (email-shaped). */
  calendarId: z.string().default('primary'),
  /** Full-sync window: how far back to index events. */
  pastDays: z.number().int().positive().default(30),
  /** Full-sync window: how far ahead to index events. */
  futureDays: z.number().int().positive().default(60),
  baseUrl: z.string().url().default('https://www.googleapis.com/calendar/v3'),
});

type CalEventsList = {
  items?: CalEvent[];
  nextPageToken?: string;
};

type CalEvent = {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  hangoutLink?: string;
  updated?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  organizer?: { email?: string; displayName?: string };
  attendees?: Array<{ email?: string; displayName?: string; responseStatus?: string; organizer?: boolean }>;
  recurringEventId?: string;
};

function eventTime(t?: { dateTime?: string; date?: string }): string {
  return t?.dateTime ?? t?.date ?? '';
}

/**
 * Extract a Zoom meeting id from the event's join link / location / description
 * (e.g. `https://zoom.us/j/89590696148`). Used by discovery-call detection
 * (ticket 011) to correlate a recording with its calendar event by a SHARED
 * identifier rather than by time — so attendees are never borrowed across
 * unrelated back-to-back meetings.
 * @param ev
 */
function zoomMeetingIdOf(ev: CalEvent): string | null {
  const haystack = [ev.location, ev.hangoutLink, ev.description].filter(Boolean).join(' ');
  const match = haystack.match(/zoom\.us\/(?:j|my|w|wc\/join)\/(\d{9,})/i);
  return match?.[1] ?? null;
}

function renderEvent(ev: CalEvent): string {
  const attendees = (ev.attendees ?? [])
    .map(a => `${a.displayName ?? a.email ?? 'unknown'}${a.responseStatus ? ` (${a.responseStatus})` : ''}`)
    .join(', ');
  return [
    `Event: ${ev.summary ?? '(no title)'}`,
    `When: ${eventTime(ev.start)} → ${eventTime(ev.end)}`,
    ev.location ? `Where: ${ev.location}` : '',
    ev.hangoutLink ? `Meet: ${ev.hangoutLink}` : '',
    ev.organizer ? `Organizer: ${ev.organizer.displayName ?? ev.organizer.email ?? ''}` : '',
    attendees ? `Attendees: ${attendees}` : '',
    ev.description ? `\n${ev.description}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * How many attendees are from outside the organiser's domain. Addresses only:
 * structure, not meaning.
 * @param organizer - The organiser's address.
 * @param attendees - The attendees' addresses.
 */
export function externalAttendees(organizer: string | null, attendees: string[]): number {
  const home = organizer?.split('@')[1]?.toLowerCase();
  if (!home) {
    return 0;
  }
  return attendees.filter(a => a.includes('@') && !a.endsWith('.calendar.google.com') && a.split('@')[1]!.toLowerCase() !== home).length;
}

export const googleCalendarConnector: SourceConnector<typeof calendarConfigSchema> = {
  slug: 'google-calendar',
  name: 'Google Calendar',
  description: 'Meetings from your calendar. Title, time, attendees and description over a rolling window of recent and upcoming events.',
  icon: 'Calendar',
  category: 'mail-calendar',
  brand: 'googlecalendar',
  authKind: 'oauth',
  configSchema: calendarConfigSchema,
  bulkImport: {
    columns: [
      { column: 'calendar_id', type: 'text', required: true, configPath: 'calendarId', example: 'team@northwind.example' },
      { column: 'past_days', type: 'number', required: false, configPath: 'pastDays', example: '30' },
      { column: 'future_days', type: 'number', required: false, configPath: 'futureDays', example: '60' },
    ],
    identityColumns: ['calendar_id'],
  },
  async* sync(ctx: SourceContext): AsyncIterable<IngestDoc> {
    const cfg = calendarConfigSchema.parse(ctx.config);
    const token = await resolveGoogleAccessToken(ctx.credentials, ctx.orgId);
    const headers = { authorization: `Bearer ${token}` };

    const now = Date.now();
    const params = new URLSearchParams({
      singleEvents: 'true',
      maxResults: '250',
      timeMin: new Date(now - cfg.pastDays * 86_400_000).toISOString(),
      timeMax: new Date(now + cfg.futureDays * 86_400_000).toISOString(),
    });
    if (ctx.since) {
      // Incremental: only events whose content changed since the watermark.
      // The time window still applies so long-dead events never reappear.
      params.set('updatedMin', ctx.since.toISOString());
    }

    let pageToken: string | undefined;
    do {
      if (pageToken) {
        params.set('pageToken', pageToken);
      }
      const url = `${cfg.baseUrl}/calendars/${encodeURIComponent(cfg.calendarId)}/events?${params.toString()}`;
      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`Calendar events list failed: ${res.status} ${await res.text().catch(() => '')}`);
      }
      const list = (await res.json()) as CalEventsList;
      for (const ev of list.items ?? []) {
        if (ev.status === 'cancelled') {
          ctx.onProgress?.({ kind: 'skipped', uri: ev.id });
          continue;
        }
        ctx.onProgress?.({ kind: 'fetched', uri: ev.id });
        const start = eventTime(ev.start);
        yield {
          externalId: `gcal:${cfg.calendarId}:${ev.id}`,
          title: `${ev.summary ?? '(no title)'}${start ? ` — ${start}` : ''}`,
          content: renderEvent(ev),
          lastModifiedAt: ev.updated ? new Date(ev.updated) : null,
          metadata: {
            kind: 'calendar-event',
            calendarId: cfg.calendarId,
            start,
            end: eventTime(ev.end),
            organizer: ev.organizer?.email ?? null,
            attendees: (ev.attendees ?? []).map(a => a.email).filter(Boolean),
            zoomMeetingId: zoomMeetingIdOf(ev),
            recurring: !!ev.recurringEventId,
            // State for "meetings to prepare for" (`libs/retrieval/facets.ts`):
            // how many attendees are from outside the organiser's domain.
            facets: { external_attendees: externalAttendees(ev.organizer?.email ?? null, (ev.attendees ?? []).map(a => a.email ?? '')) },
          },
        };
      }
      pageToken = list.nextPageToken;
    } while (pageToken);
  },
};
