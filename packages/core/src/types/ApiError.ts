export const API_ERROR_CODE = {
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  BAD_REQUEST: 'bad-request',
  TOO_MANY_REQUESTS: 'too-many-requests',
  /** What a recommendation was proposed on changed before it was approved. `data.stale` says what. */
  STALE: 'STALE',
} as const;

/**
 * The sentence the credential reveal route answers with when reading a key
 * failed for a reason it cannot vouch for (a database or vault error it only
 * logs). Shared so the dashboard can tell it apart from a reason the vault
 * gave, and offer a retry only for this one: a database that was briefly
 * unreachable may answer the next try, while a key this server does not hold
 * never will.
 */
export const UNREADABLE_CREDENTIAL_MESSAGE = 'Could not read that key.';
