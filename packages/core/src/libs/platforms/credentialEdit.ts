/**
 * Pure helpers for editing a stored credential in place, kept apart from
 * `services/ApiTokenService.ts` so the routes that log an edit can use them
 * without loading the database and the vault.
 */

import type { CredentialValues } from './registry';

/**
 * The names of the fields an edit changes and clears, for an audit line.
 *
 * Both edit routes log who edited which credential. They log these names and
 * never the values, so the line can be kept and shared like any other log.
 * @param edits - The changed fields, keyed by field name. Empty means clear.
 */
export function editedFieldNames(edits: CredentialValues): { changed: string[]; cleared: string[] } {
  const changed: string[] = [];
  const cleared: string[] = [];
  for (const [name, value] of Object.entries(edits)) {
    if (value.trim() === '') {
      cleared.push(name);
    } else {
      changed.push(name);
    }
  }
  return { changed, cleared };
}
