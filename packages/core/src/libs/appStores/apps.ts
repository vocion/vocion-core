/**
 * The apps one app store source reads.
 *
 * A store account almost always holds an app and its dev build (and often a
 * second app beside them), all reached by the one key, so a source lists every
 * app it reads (`bundleIds` / `packageNames`) rather than one source per app.
 * Read from a saved config, or from the add form before it is saved, where a
 * typed list arrives as one comma-separated string.
 */

import type { AppStore } from './reviews';

/**
 * The app identifiers a config names, trimmed, in order, each once.
 * @param config - The source config, saved or as typed.
 * @param key - `bundleIds` (App Store) or `packageNames` (Google Play).
 */
export function appIdsOf(config: Record<string, unknown> | null | undefined, key: 'bundleIds' | 'packageNames'): string[] {
  const raw = config?.[key];
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]/) : [];
  const ids: string[] = [];
  for (const part of parts) {
    const id = String(part).trim();
    if (id && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * How an app is named unambiguously across both stores, where an app and its
 * twin often share an identifier: `app-store:com.example.app`. An action
 * records it, so its undo reaches the same app.
 * @param store - The app's store.
 * @param identifier - Its bundle ID or package name.
 */
export function appHandle(store: AppStore, identifier: string): string {
  return `${store}:${identifier}`;
}
