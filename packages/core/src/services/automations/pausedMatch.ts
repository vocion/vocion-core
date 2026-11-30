/**
 * A PAUSED AUTOMATION THAT AN EVENT MATCHED IS WRITTEN DOWN (2026-10-01, #294:
 * an automation had been paused for ten days, its status still read `active`,
 * and the event it would have answered sat with nothing anywhere saying why).
 *
 * A pause is a person's choice and is not overridden. It is shown: the match
 * is written as a `skipped` run row on the automation (`automation_paused`),
 * with the line that says what did not happen and the one move that starts it
 * again — "Would have run "A failed deploy is an incident", but it is paused
 * (since …, by …). Resume it at …".
 */

import type { CausalChain } from '@/services/automations/fireGuards';
import { pausedSince } from '@/libs/time/pausedSince';

/** An automation as a pause line reads it. */
type PausedAutomation = { slug: string; name: string; pausedAt: Date; pausedBy: string | null; pausedNote: string | null };

/**
 * Who paused it, by name: a person's name, an API token's name, or the id.
 * @param orgId - Tenant.
 * @param by - `automation.paused_by`.
 */
async function pauserName(orgId: string, by: string | null): Promise<string | null> {
  if (!by) {
    return null;
  }
  const { pausesFor } = await import('@/services/AutomationService');
  const pauses = await pausesFor([{ slug: '_', pausedAt: new Date(0), pausedBy: by, pausedNote: null }], orgId).catch(() => null);
  return pauses?.get('_')?.by.name ?? by;
}

/**
 * "Would have run "A failed deploy is an incident", but it is paused (since 21
 * Sep 13:01 UTC, by Dana: "hold the release"). Resume it at /dashboard/schedules/<slug>."
 * @param a - The automation.
 * @param byName - Who paused it, by name.
 */
function pausedMatchLine(a: PausedAutomation, byName: string | null): string {
  const who = byName ? `, by ${byName}` : '';
  const note = a.pausedNote ? `: "${a.pausedNote}"` : '';
  return `Would have run "${a.name}", but "${a.name}" is paused (since ${pausedSince(a.pausedAt.toISOString())}${who}${note}). Resume it at /dashboard/schedules/${a.slug} and it runs again.`;
}

/**
 * An event matched a paused automation: the refused match is a `skipped` run
 * row. Never throws: a match that cannot be written is logged, not taken out
 * on the event.
 * @param orgId - Tenant.
 * @param a - The paused automation.
 * @param o - The event.
 * @param o.event - Its type.
 * @param o.payload - Its payload.
 * @param o.causedBy - The chain it carried.
 */
export async function recordPausedMatch(orgId: string, a: PausedAutomation, o: { event: string; payload: Record<string, unknown>; causedBy?: CausalChain | null }): Promise<{ automationRunId: number | null }> {
  const byName = await pauserName(orgId, a.pausedBy).catch(() => a.pausedBy);
  try {
    const { recordSkippedFire } = await import('@/services/AutomationService');
    const automationRunId = await recordSkippedFire(orgId, a.slug, {
      event: o.event,
      payload: o.payload,
      result: { kind: 'skipped', reason: 'automation_paused', detail: pausedMatchLine(a, byName), event: o.event, causedBy: o.causedBy ?? null, paused: { since: a.pausedAt.toISOString(), by: byName, note: a.pausedNote } },
    });
    return { automationRunId };
  } catch (err) {
    console.warn('[automations] a match on a paused automation could not be written', { orgId, slug: a.slug, event: o.event, message: (err as Error).message });
    return { automationRunId: null };
  }
}
