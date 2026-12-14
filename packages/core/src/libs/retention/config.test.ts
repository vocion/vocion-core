/**
 * The two retention settings. They remove data, so off must be the default
 * and a value the parser cannot read exactly must fail with the variable's
 * name, never be rounded to something plausible.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { MINIMUM_RUN_RETENTION_DAYS, MISSION_RUN_RETENTION_VARIABLE, PROPOSAL_RETENTION_VARIABLE, resolveRunRetentionConfig } from './config';

const VARIABLES = [PROPOSAL_RETENTION_VARIABLE, MISSION_RUN_RETENTION_VARIABLE];

afterEach(() => {
  for (const name of VARIABLES) {
    delete process.env[name];
  }
});

describe('run retention settings', () => {
  it('is off for both when neither is set, blank or 0', () => {
    expect(resolveRunRetentionConfig()).toEqual({ proposalDays: null, missionRunDays: null });

    process.env[PROPOSAL_RETENTION_VARIABLE] = '  ';
    process.env[MISSION_RUN_RETENTION_VARIABLE] = '0';

    expect(resolveRunRetentionConfig()).toEqual({ proposalDays: null, missionRunDays: null });
  });

  it('reads each setting on its own', () => {
    process.env[PROPOSAL_RETENTION_VARIABLE] = '90';

    expect(resolveRunRetentionConfig()).toEqual({ proposalDays: 90, missionRunDays: null });

    process.env[MISSION_RUN_RETENTION_VARIABLE] = String(MINIMUM_RUN_RETENTION_DAYS);

    expect(resolveRunRetentionConfig()).toEqual({ proposalDays: 90, missionRunDays: MINIMUM_RUN_RETENTION_DAYS });
  });

  it.each(['-7', '90.5', '90 days', 'ninety'])('rejects %s, naming the variable and the value', (value) => {
    process.env[PROPOSAL_RETENTION_VARIABLE] = value;

    expect(() => resolveRunRetentionConfig()).toThrow(`${PROPOSAL_RETENTION_VARIABLE} must be a whole number of days (0 or unset to keep everything), got "${value}".`);
  });

  it('rejects a period under the floor, so a typo cannot trim last week', () => {
    process.env[MISSION_RUN_RETENTION_VARIABLE] = '9';

    expect(() => resolveRunRetentionConfig()).toThrow(`${MISSION_RUN_RETENTION_VARIABLE} must be 0 or at least ${MINIMUM_RUN_RETENTION_DAYS}, got 9.`);
  });
});
