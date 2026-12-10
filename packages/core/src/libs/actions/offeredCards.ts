/**
 * The cards an agent may offer: `harness.recommendActions` in its YAML.
 *
 * recommend_action offers every registered action that names no source kind
 * to every agent, so a support seat that only ever needs `zendesk.create_ticket`
 * can still put up a card for `gmail.send` or `rest.request`. An agent that
 * lists `recommendActions` offers cards for those actions only; an agent that
 * lists none keeps offering every action it offers today. The list is opt-in
 * on purpose: making it required, or defaulting it, would change the cards of
 * every agent applied before it existed.
 *
 * Both card writers read it through this module: the recommend_action tool
 * (`services/agents/tools/recommendAction.ts`), which the in-process loop and
 * the agent runtime container's tool calls (`services/agents/toolEndpoint.ts`)
 * both build from the agent row, and the zero-card backstop pass
 * (`services/agents/cardBackstop.ts`), which writes its cards without calling
 * the tool. A third writer must read it here too, or the list stops holding.
 *
 * Ids compare by the id an action is registered under now, so a list written
 * with a former id (`canonicalActionId`) still matches the renamed action.
 * A recommendation with no action id (a next step that is a person's) is not
 * a card for an action, and the list never refuses one.
 */

import { canonicalActionId } from './registry';

/** The `harness` fields this module reads; the agent row's `harnessConfig` fits it. */
export type OfferedCardsHarness = { recommendActions?: readonly string[] };

/**
 * The action ids this agent may offer as cards, each as the id it is
 * registered under now. Null when the agent lists none, meaning every action.
 * @param harness - The agent's harness config (`ctx.harnessConfig`).
 */
export function offeredCardActions(harness: OfferedCardsHarness | undefined): ReadonlySet<string> | null {
  const listed = harness?.recommendActions;
  if (!listed || listed.length === 0) {
    return null;
  }
  return new Set(listed.map(id => canonicalActionId(id)));
}

/**
 * Whether a card for this action may go up for an agent with this list.
 * @param offered - From `offeredCardActions`; null offers every action.
 * @param actionId - The card's action id, current or former.
 */
export function offersCardFor(offered: ReadonlySet<string> | null, actionId: string): boolean {
  return offered === null || offered.has(canonicalActionId(actionId));
}

/**
 * The sentence a refused card hands back to the model, naming what it may
 * offer instead, so its next call can be right.
 * @param offered - The agent's list (never null when a card was refused).
 * @param actionId - The id the model asked for.
 */
export function notOfferedRefusal(offered: ReadonlySet<string>, actionId: string): string {
  return `This agent does not offer "${actionId}" cards. It may offer only: ${[...offered].join(', ')}. Pick one of these, or recommend without an action id when the next step is a person's, not a system's.`;
}
