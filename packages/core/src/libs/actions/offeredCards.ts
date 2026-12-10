/**
 * The cards an agent may offer: `harness.recommendActions` in its YAML.
 *
 * recommend_action offers every agent every action in its source scope, and
 * every action that names no source kind is in every agent's scope, so a
 * support seat that only ever needs `zendesk.create_ticket` can still put up
 * a card for `gmail.send` or `rest.request`. An agent that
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

import type { ActionSourceScope } from './availability';
import { actionInSourceScope } from './availability';
import { canonicalActionId, getAction, listActions } from './registry';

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
 * The registered actions an agent with this list may offer, by the id each
 * is registered under now: every registered action when the agent has no
 * list. A listed id that no action carries (a typo, or an action since
 * removed) is left out, so nothing ever tells the model it may offer a card
 * that cannot exist. With a scope, only the actions that work with the
 * agent's sources, the ones the ACTIONS section of its instructions and the
 * tool's own description show it.
 * @param offered - From `offeredCardActions`; null offers every action.
 * @param scope - The agent's sources (`actionInSourceScope`); omitted, every source kind counts.
 */
export function offerableActionIds(offered: ReadonlySet<string> | null, scope?: ActionSourceScope): string[] {
  return listActions()
    .filter(action => offersCardFor(offered, action.id) && (!scope || actionInSourceScope(action, scope)))
    .map(action => action.id);
}

/**
 * The listed ids no registered action carries, as written: a typo, or an
 * action since removed. A list made only of these offers no cards at all,
 * so `workspace:apply` warns about each one (`libs/workspace/applier.ts`).
 * @param listed - The agent's `harness.recommendActions`, as written.
 */
export function unregisteredCardActions(listed: readonly string[] | undefined): string[] {
  return (listed ?? []).filter(id => !getAction(id));
}

/**
 * Said to the model when its agent's list names no registered action: it
 * offers no action cards, and what it can still do instead.
 */
export const NO_OFFERABLE_CARDS = 'This agent\'s card list (harness.recommendActions) names no registered action, so it offers no action cards. Recommend without an action id when the next step is a person\'s, not a system\'s.';

/**
 * Said to the model when its agent's list names registered actions but none
 * of them works with the sources the agent has, so none is shown to it.
 */
export const NO_CARDS_IN_SOURCE_SCOPE = 'None of the actions on this agent\'s card list (harness.recommendActions) works with the sources it has. Recommend without an action id when the next step is a person\'s, not a system\'s.';

/**
 * Which of the two sentences above fits an agent with a list that has no
 * action to show the model: none registered, or none that works with its sources.
 * @param offered - The agent's list.
 */
export function noOfferableCardsSentence(offered: ReadonlySet<string>): string {
  return offerableActionIds(offered).length === 0 ? NO_OFFERABLE_CARDS : NO_CARDS_IN_SOURCE_SCOPE;
}

/**
 * The sentence a refused card hands back to the model, naming what it may
 * offer instead, so its next call can be right: the same actions the tool's
 * description shows it.
 * @param offered - The agent's list (never null when a card was refused).
 * @param actionId - The id the model asked for.
 * @param scope - The agent's sources (`ctx`).
 */
export function notOfferedRefusal(offered: ReadonlySet<string>, actionId: string, scope: ActionSourceScope): string {
  const offerable = offerableActionIds(offered, scope);
  if (offerable.length === 0) {
    return `This agent does not offer "${actionId}" cards. ${noOfferableCardsSentence(offered)}`;
  }
  return `This agent does not offer "${actionId}" cards. It may offer only: ${offerable.join(', ')}. Pick one of these, or recommend without an action id when the next step is a person's, not a system's.`;
}

/**
 * A line for the ACTIONS section of an agent's instructions, which lists
 * every action that works with the agent's sources because propose_action
 * takes any of them: which of those recommend_action will put up as a card
 * for this agent. Empty for an agent with no list, whose recommend_action
 * takes every id listed there.
 * @param offered - From `offeredCardActions`; null offers every action.
 * @param scope - The same sources the ACTIONS section was listed for.
 */
export function offeredCardsCatalogNote(offered: ReadonlySet<string> | null, scope: ActionSourceScope): string {
  if (offered === null) {
    return '';
  }
  const offerable = offerableActionIds(offered, scope);
  if (offerable.length === 0) {
    return noOfferableCardsSentence(offered);
  }
  return `This agent's recommend_action offers cards only for: ${offerable.join(', ')}. It refuses any other id listed above.`;
}
