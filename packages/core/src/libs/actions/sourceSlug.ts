/**
 * Which source's credentials a run of an action spends.
 *
 * Kept apart from `services/ActionService.ts`, which re-exports it, so a pure
 * reader such as the grants deny list (`libs/actions/denyList.ts`) can name a
 * run's source without importing the whole action service.
 */

import type { Action } from './types';

/**
 * The source whose vault credentials a run of `action` with `input` needs:
 * the action's per-input answer (`sourceSlugFor`) when it gives one, else its
 * fixed `sourceSlug`, else null. The one reader, so the run row, execute and
 * undo agree on which credential a run spends.
 * @param action - The registered action.
 * @param input - The run's input, as parsed or as stored.
 */
export function sourceSlugOf(action: Action, input: Record<string, unknown> | null | undefined): string | null {
  try {
    const perInput = action.sourceSlugFor?.(input ?? {});
    if (typeof perInput === 'string' && perInput.trim()) {
      return perInput;
    }
  } catch {
    // A hook that throws on an input it did not expect falls back to the fixed slug.
  }
  return action.sourceSlug ?? null;
}
