import { describe, expect, it } from 'vitest';
import { formatMessageTime, savedAtOf } from './messageTime';

/**
 * The time beside a chat message (AG-3651): a time alone for today, the date
 * once the message is from an earlier day, the year once it is from an earlier
 * year, with "today" judged in the viewer's zone rather than in UTC.
 */
const LA = { timeZone: 'America/Los_Angeles', locale: 'en-US' };

describe('formatMessageTime', () => {
  it('shows only the time for a message sent earlier today', () => {
    const now = Date.parse('2026-12-01T22:00:00.000Z'); // 2:00 PM in Los Angeles

    expect(formatMessageTime(Date.parse('2026-12-01T17:04:00.000Z'), { ...LA, now })).toBe('9:04 AM');
  });

  it('adds the date for a message from an earlier day, so last week\'s reply never reads as today\'s', () => {
    const now = Date.parse('2026-12-01T22:00:00.000Z');

    expect(formatMessageTime(Date.parse('2026-11-28T17:04:00.000Z'), { ...LA, now })).toBe('Nov 28, 9:04 AM');
  });

  it('adds the year for a message from an earlier year', () => {
    const now = Date.parse('2026-01-02T22:00:00.000Z');

    expect(formatMessageTime(Date.parse('2025-12-30T17:04:00.000Z'), { ...LA, now })).toBe('Dec 30, 2025, 9:04 AM');
  });

  it('judges "today" in the viewer\'s zone: 11:30 PM yesterday in Los Angeles is already today in UTC', () => {
    const sent = Date.parse('2026-12-01T07:30:00.000Z'); // Nov 30, 11:30 PM in Los Angeles
    const now = Date.parse('2026-12-01T08:10:00.000Z'); // Dec 1, 12:10 AM in Los Angeles

    expect(formatMessageTime(sent, { ...LA, now })).toBe('Nov 30, 11:30 PM');
    expect(formatMessageTime(sent, { timeZone: 'UTC', locale: 'en-US', now })).toBe('7:30 AM');
  });

  it('writes the time in the page\'s language, so a French page never shows an English date', () => {
    const now = Date.parse('2026-12-01T20:00:00.000Z');

    expect(formatMessageTime(Date.parse('2026-11-28T17:04:00.000Z'), { timeZone: 'America/Los_Angeles', locale: 'fr', now })).toBe('28 nov., 9:04');
  });
});

describe('savedAtOf', () => {
  it('reads a row\'s time whether the router sent a Date or JSON carried an ISO string', () => {
    expect(savedAtOf(new Date('2026-11-28T17:04:00.000Z'))).toBe(Date.parse('2026-11-28T17:04:00.000Z'));
    expect(savedAtOf('2026-11-28T17:04:00.000Z')).toBe(Date.parse('2026-11-28T17:04:00.000Z'));
  });

  it('gives nothing for a missing or unreadable time, so no made-up time is drawn', () => {
    expect(savedAtOf(null)).toBeUndefined();
    expect(savedAtOf(undefined)).toBeUndefined();
    expect(savedAtOf('not a date')).toBeUndefined();
    expect(savedAtOf(new Date('nope'))).toBeUndefined();
  });
});
