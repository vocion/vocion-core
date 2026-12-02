import { describe, expect, it } from 'vitest';
import { declaredFailureKind, failedAttemptsOf, failureKindOf, failureRecovery, failureWords, MAX_AUTOMATIC_ATTEMPTS, mayTryAgainAutomatically, withFailedAttempt } from './failureRecovery';

const SCOPE_403 = 'Gmail draft failed: 403 { "error": { "code": 403, "message": "Request had insufficient authentication scopes.", "status": "PERMISSION_DENIED", "details": [ { "reason": "ACCESS_TOKEN_SCOPE_INSUFFICIENT" } ] } }';

describe('failureRecovery', () => {
  it('lets a run whose connection was granted too little be fixed and run again', () => {
    expect(failureRecovery('gmail.send', SCOPE_403)).toEqual({ retryable: true, reason: 'permission' });
  });

  it('lets a run with no connection behind it be connected and run again', () => {
    expect(failureRecovery('hubspot.update', 'No HubSpot source is connected in this workspace.')).toEqual({ retryable: true, reason: 'connection' });
  });

  it('lets a run the vendor was briefly unavailable for be run again', () => {
    expect(failureRecovery('gmail.send', 'Gmail draft failed: 503 Service Unavailable')).toEqual({ retryable: true, reason: 'transient' });
    expect(failureRecovery('gmail.send', 'Gmail send failed: 429 Too Many Requests')).toEqual({ retryable: true, reason: 'transient' });
  });

  it('refuses any other failure, and says why', () => {
    const out = failureRecovery('test.write', 'The record was half written');

    expect(out.retryable).toBe(false);
    expect(out.retryable === false && out.why).toMatch(/safe to repeat/);
    expect(failureRecovery('gmail.send', 'Gmail draft failed: 400 Invalid To header').retryable).toBe(false);
    expect(failureRecovery('gmail.send', null).retryable).toBe(false);
  });
});

describe('withFailedAttempt', () => {
  it('keeps each failure a retry sets aside, oldest first, beside what the run recorded', () => {
    const once = withFailedAttempt({ draftId: 'd-1' }, 'first', new Date('2026-01-05T10:00:00Z'));
    const twice = withFailedAttempt(once, 'second', new Date('2026-01-05T11:00:00Z'));

    expect(twice).toMatchObject({ draftId: 'd-1' });
    expect(failedAttemptsOf(twice)).toEqual([
      { at: '2026-01-05T10:00:00.000Z', error: 'first' },
      { at: '2026-01-05T11:00:00.000Z', error: 'second' },
    ]);
  });

  it('changes nothing when there is no failure to keep', () => {
    expect(withFailedAttempt(null, null, null)).toBeNull();
    expect(withFailedAttempt({ a: 1 }, '', null)).toEqual({ a: 1 });
    expect(failedAttemptsOf({ failedAttempts: 'garbage' })).toEqual([]);
  });
});

describe('mayTryAgainAutomatically', () => {
  const busyIsSafe = { retryableFailure: (error: string) => error.startsWith('busy') };

  it('lets a failure the action calls safe to repeat run again, until the run has failed the most times allowed', () => {
    expect(mayTryAgainAutomatically(busyIsSafe, 'busy: 503', 1)).toBe(true);
    expect(mayTryAgainAutomatically(busyIsSafe, 'busy: 503', MAX_AUTOMATIC_ATTEMPTS - 1)).toBe(true);
    expect(mayTryAgainAutomatically(busyIsSafe, 'busy: 503', MAX_AUTOMATIC_ATTEMPTS)).toBe(false);
  });

  it('never repeats a failure the action did not call safe, or an action that says nothing about it', () => {
    expect(mayTryAgainAutomatically(busyIsSafe, 'refused: 422', 1)).toBe(false);
    expect(mayTryAgainAutomatically({}, 'busy: 503', 1)).toBe(false);
    expect(mayTryAgainAutomatically(busyIsSafe, null, 1)).toBe(false);
  });
});

describe('failureKindOf', () => {
  it('takes the action\'s own reading of its error first', () => {
    const action = { id: 'acme.file', failureKind: (error: string) => (error.startsWith('Acme refused the sign-in') ? 'not_authorized' as const : null) };

    expect(failureKindOf(action, 'Acme refused the sign-in: 401')).toBe('not_authorized');
  });

  it('reads a refused or missing connection as not authorized when the action declares nothing', () => {
    expect(failureKindOf({ id: 'gmail.send' }, SCOPE_403)).toBe('not_authorized');
    expect(failureKindOf({ id: 'hubspot.update' }, 'No HubSpot source is connected in this workspace.')).toBe('not_authorized');
  });

  it('reads a vendor that was briefly down as unavailable', () => {
    expect(failureKindOf({ id: 'hubspot.update' }, 'HubSpot update failed: 503')).toBe('unavailable');
  });

  it('gives no kind to a failure nobody can place, or to a run with no error', () => {
    expect(failureKindOf({ id: 'hubspot.update' }, 'The record was changed by someone else.')).toBeNull();
    expect(failureKindOf({ id: 'hubspot.update' }, null)).toBeNull();
  });
});

describe('failureWords', () => {
  const zendeskLike = { id: 'acme.file', failureKind: (error: string) => (error.startsWith('Acme refused the sign-in') ? 'not_authorized' as const : null) };

  it('says a failure with a kind as that kind\'s line, never the outside app\'s own words', () => {
    const words = failureWords(zendeskLike, 'Acme refused the sign-in: invalid_token for agent@acme.example');

    expect(words).toContain('refused this workspace\'s connection');
    expect(words).not.toContain('invalid_token');
    expect(words).not.toContain('acme.example');
  });

  it('keeps the words of a failure only the generic reading places, so a missing connection can still be offered', () => {
    expect(failureWords({ id: 'hubspot.update' }, 'No HubSpot source is connected in this workspace.')).toBe('No HubSpot source is connected in this workspace.');
    expect(failureWords({ id: 'gmail.send' }, SCOPE_403)).toBe(SCOPE_403);
  });

  it('keeps the error itself when nobody can place it, and says nothing when there is none', () => {
    expect(failureWords({ id: 'hubspot.update' }, 'The record was changed by someone else.')).toBe('The record was changed by someone else.');
    expect(failureWords({ id: 'hubspot.update' }, null)).toBeNull();
    expect(failureWords({ id: 'hubspot.update' }, '')).toBeNull();
  });
});

describe('declaredFailureKind', () => {
  it('is the action\'s own reading only, never the generic one', () => {
    const zendeskLike = { failureKind: (error: string) => (error.startsWith('Acme refused the sign-in') ? 'not_authorized' as const : null) };

    expect(declaredFailureKind(zendeskLike, 'Acme refused the sign-in: 401')).toBe('not_authorized');
    expect(declaredFailureKind(zendeskLike, 'The record was changed by someone else.')).toBeNull();
    expect(declaredFailureKind({}, 'No HubSpot source is connected in this workspace.')).toBeNull();
    expect(declaredFailureKind(zendeskLike, null)).toBeNull();
  });
});
