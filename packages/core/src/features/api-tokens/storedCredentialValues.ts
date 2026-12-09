/**
 * Loading a stored credential's values for its edit form, and working out
 * which fields an edit changed. The inputs that use them are in
 * `StoredCredentialEdit.tsx`; the reveal request is in `revealCredential.ts`.
 */

import type { RevealOutcome } from './revealCredential';
import { useEffect, useState } from 'react';
import { revealStoredCredentialValues } from './revealCredential';

/** Where loading the stored values for an edit has got to. `idle` means no edit is open. */
export type StoredValuesLoad
  = | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; values: Record<string, string> }
    | { status: 'refused'; message: string; retryable: boolean };

/** A finished load, remembered with the credential it was for. */
type SettledLoad = { tokenId: string; load: StoredValuesLoad };

/**
 * The fields to send for an edit: each field whose value differs from the one
 * loaded, trimmed. A field emptied is included as an empty string, which the
 * server reads as "clear it". A field typed into and then put back as it was is
 * left out, so it never counts as a change.
 *
 * Compared after trimming, because the server trims what it stores: a stray
 * space is not a change worth a save.
 * @param loaded - The stored values the form opened with, keyed by field name.
 * @param edits - The fields the admin touched, with their current text.
 */
export function changedCredentialFields(
  loaded: Record<string, string>,
  edits: Record<string, string>,
): Record<string, string> {
  const changed: Record<string, string> = {};
  for (const [name, value] of Object.entries(edits)) {
    const next = value.trim();
    if (next !== (loaded[name] ?? '').trim()) {
      changed[name] = next;
    }
  }
  return changed;
}

/**
 * What a finished reveal means for the edit form.
 * @param outcome - The reveal's result.
 */
function storedValuesLoadOf(outcome: RevealOutcome): StoredValuesLoad {
  if (outcome.status === 'ok') {
    return { status: 'ready', values: stringValuesOf(outcome.values) };
  }
  return { status: 'refused', message: outcome.message, retryable: outcome.retryable };
}

/**
 * The stored values a form can show: the strings. Every writer stores
 * strings, but the document is parsed JSON its type cannot vouch for, and a
 * number reaching `.trim()` would break the form. A value left out here shows
 * as empty, the same as the server's merge, which also keeps only strings.
 * @param values - The values the reveal returned.
 */
function stringValuesOf(values: Record<string, unknown>): Record<string, string> {
  const strings: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === 'string') {
      strings[name] = value;
    }
  }
  return strings;
}

/**
 * Load a credential's stored values for its edit form, each time an edit of it
 * opens.
 *
 * Pass null while no edit is open, and nothing is revealed. A finished load is
 * kept with the credential it was for, so switching to another credential
 * reads as loading until its own values arrive, never as the first one's, and
 * it is dropped when the edit closes.
 * @param tokenId - The credential being edited, or null when none is.
 */
export function useStoredCredentialValues(tokenId: string | null): StoredValuesLoad {
  const [settled, setSettled] = useState<SettledLoad | null>(null);
  useEffect(() => {
    if (tokenId === null) {
      return undefined;
    }
    // The cancel flag and the callback that reads it are the effect's own
    // cleanup contract, which has no module-level form: an edit closed before
    // the reveal answers must not set state afterwards.
    let cancelled = false;
    revealStoredCredentialValues(tokenId).then((outcome) => {
      if (!cancelled) {
        setSettled({ tokenId, load: storedValuesLoadOf(outcome) });
      }
    });
    return () => {
      cancelled = true;
      // An edit closed and opened again reads the values afresh, rather than
      // starting from the ones read when it was first opened.
      setSettled(null);
    };
  }, [tokenId]);
  if (tokenId === null) {
    return { status: 'idle' };
  }
  if (settled === null || settled.tokenId !== tokenId) {
    return { status: 'loading' };
  }
  return settled.load;
}
