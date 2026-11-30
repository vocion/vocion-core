import { describe, expect, it } from 'vitest';
import { pausedSince } from './pausedSince';

describe('pausedSince', () => {
  it('reads a pause\'s moment as a day, month and UTC time', () => {
    expect(pausedSince('2026-09-25T13:01:44Z')).toBe('25 Sep 13:01 UTC');
  });

  it('gives back what it cannot read', () => {
    expect(pausedSince('not a date')).toBe('not a date');
  });
});
