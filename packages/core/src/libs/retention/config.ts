/**
 * How long decided proposals and finished mission runs keep their full
 * payload, read from the environment (`docs/deployment/run-retention.md`).
 *
 * OFF unless a deployment sets a number of days. Unset, blank or `0` means
 * nothing runs and nothing changes: Vocion serves several installs, and a
 * retention period is a decision each of them takes for itself, not a default
 * core imposes.
 *
 * Read from `process.env` directly rather than `libs/Env.ts`, for the same
 * reason as `libs/Langfuse/config.ts`: the durable executor that runs the job
 * starts outside the Next.js runtime, where that module's other required
 * variables are absent.
 */

/** Days of full payload kept on a decided proposal (`action_run`). */
export const PROPOSAL_RETENTION_VARIABLE = 'VOCION_PROPOSAL_RETENTION_DAYS';

/** Days of task output kept on a finished mission run (`mission_run`). */
export const MISSION_RUN_RETENTION_VARIABLE = 'VOCION_MISSION_RUN_RETENTION_DAYS';

/**
 * The shortest period either setting accepts. A month of decisions and runs
 * always keeps its full payload, so a typo (`9` for `90`) cannot trim the
 * work people are still reading, undoing or reopening.
 */
export const MINIMUM_RUN_RETENTION_DAYS = 30;

export type RunRetentionConfig = {
  /** Days a decided proposal keeps its payload; null when the setting is off. */
  proposalDays: number | null;
  /** Days a finished mission run keeps its task output; null when the setting is off. */
  missionRunDays: number | null;
};

/**
 * Parse one retention variable. Unset, blank or `0` is off. Anything else
 * must be a whole number of days at or above the floor; this setting removes
 * data, so a value it cannot read exactly fails loudly instead of being
 * rounded to something plausible.
 * @param name - The environment variable to read.
 */
function readDays(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a whole number of days (0 or unset to keep everything), got "${raw}".`);
  }
  if (parsed === 0) {
    return null;
  }
  if (parsed < MINIMUM_RUN_RETENTION_DAYS) {
    throw new Error(
      `${name} must be 0 or at least ${MINIMUM_RUN_RETENTION_DAYS}, got ${parsed}. `
      + 'The floor keeps the last month of decisions and runs whole.',
    );
  }
  return parsed;
}

/**
 * Both retention periods. Throws with the variable's name and the value it
 * could not accept when either one is invalid.
 */
export function resolveRunRetentionConfig(): RunRetentionConfig {
  return {
    proposalDays: readDays(PROPOSAL_RETENTION_VARIABLE),
    missionRunDays: readDays(MISSION_RUN_RETENTION_VARIABLE),
  };
}

/**
 * The time a row must predate to be trimmed.
 * @param days - The retention period.
 * @param now - Current time, injectable so tests do not depend on the clock.
 */
export function runRetentionCutoff(days: number, now: Date): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}
