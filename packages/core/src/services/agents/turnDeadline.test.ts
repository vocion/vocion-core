/**
 * How long a turn may run: the loop stops a turn at its deadline, and the
 * turn read-back reads a cut turn with no end past the longest of them as
 * lost, so both must agree on the numbers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { maxTurnDurationMs, seatTurnDeadlineMs } from './turnDeadline';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('turn deadlines', () => {
  it('gives a seat its own minutes, capped at thirty, and everyone else the deployment\'s eight', () => {
    vi.stubEnv('VOCION_TURN_DEADLINE_MS', '');

    expect(seatTurnDeadlineMs(undefined)).toBe(8 * 60_000);
    expect(seatTurnDeadlineMs(12)).toBe(12 * 60_000);
    expect(seatTurnDeadlineMs(45)).toBe(30 * 60_000);

    vi.stubEnv('VOCION_TURN_DEADLINE_MS', '90000');

    expect(seatTurnDeadlineMs(undefined)).toBe(90_000);
  });

  it('puts the longest a turn may run at a seat\'s largest, or the deployment\'s when that is longer', () => {
    vi.stubEnv('VOCION_TURN_DEADLINE_MS', '');

    expect(maxTurnDurationMs()).toBe(30 * 60_000);

    vi.stubEnv('VOCION_TURN_DEADLINE_MS', String(45 * 60_000));

    expect(maxTurnDurationMs()).toBe(45 * 60_000);
  });
});
