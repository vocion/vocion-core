/**
 * How long one agent turn may run before the loop stops it (`runAgentDeep`).
 *
 * One definition, so a reader that has to decide whether a turn can still be
 * running (`services/chat/turnReadback.ts`) uses the same numbers the loop
 * stops turns by.
 */

import process from 'node:process';

/** The deployment's default when `VOCION_TURN_DEADLINE_MS` is unset: eight minutes. */
const DEFAULT_TURN_DEADLINE_MS = 8 * 60 * 1000;

/** The most a seat's `harness.turnDeadlineMinutes` may ask for. */
export const MAX_SEAT_TURN_DEADLINE_MINUTES = 30;

/** The deployment's turn deadline: `VOCION_TURN_DEADLINE_MS`, default eight minutes. Read per call so a test can shorten it. */
export function turnDeadlineMs(): number {
  const raw = Number(process.env.VOCION_TURN_DEADLINE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TURN_DEADLINE_MS;
}

/**
 * One turn's deadline: the seat's own minutes when it set them (capped), else the deployment's.
 * @param seatMinutes - The agent's `harness.turnDeadlineMinutes`, when set.
 */
export function seatTurnDeadlineMs(seatMinutes: number | undefined): number {
  const minutes = Number(seatMinutes);
  return Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, MAX_SEAT_TURN_DEADLINE_MINUTES) * 60_000 : turnDeadlineMs();
}

/** The longest any turn may run in this deployment: the deployment's deadline or a seat's largest, whichever is longer. */
export function maxTurnDurationMs(): number {
  return Math.max(turnDeadlineMs(), MAX_SEAT_TURN_DEADLINE_MINUTES * 60_000);
}
