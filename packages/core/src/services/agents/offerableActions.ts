/**
 * THE ACTIONS A TURN MAY OFFER — for the lists that point a model at an action
 * for one turn: the can-do read (`services/agents/canDo.ts`) and the card
 * backstop (`services/agents/cardBackstop.ts`).
 *
 * Each of those passes spends a model call on the action it picks, and
 * `recommend_action` then refuses a card that cannot be tapped
 * (`tapCardRefusal`). So the lists leave out, up front, what would be refused:
 *
 * 1. An action outside the agent's sources, or denied outright by a grants
 *    deny list (`actionOffered`), as before.
 * 2. A tap-only action (`cardRunnable.tapOnly`) in a turn that hands nobody
 *    cards to tap (`offeredInTurn`).
 * 3. A card-runnable action that takes no input and whose own `precheck`
 *    refuses with the workspace alone (`third_party_live_chat.start` with third-party live chat off).
 *    Only no-input actions are asked here, because their input is always `{}`
 *    and the answer is exact; one with fields is judged on its written input,
 *    later, as before. A precheck that throws leaves the action out, the way
 *    `judgeCard` drops such a card.
 *
 * The agent's ACTIONS block is not built here: it is cached per agent
 * (`services/agents/harness.ts`), so it lists every action in scope.
 */
import type { ActionSourceScope } from '@/libs/actions/availability';
import type { Action } from '@/libs/actions/types';
import { actionOffered } from '@/libs/actions/availability';
import { cardRunnableOf, offeredInTurn } from '@/libs/actions/cardRunnable';
import { actionTakesNoInput, listActions } from '@/libs/actions/registry';
import { logger } from '@/libs/Logger';

/**
 * Whether a card-runnable action with no input is refused right now by its own
 * precheck, asked with the workspace alone. False for every other action.
 * @param action - A registered action.
 * @param orgId - The workspace.
 */
async function refusedByPrecheck(action: Action, orgId: string): Promise<boolean> {
  if (!action.precheck || !cardRunnableOf(action) || !actionTakesNoInput(action)) {
    return false;
  }
  try {
    return Boolean(await action.precheck({ orgId }, {}));
  } catch (error) {
    logger.warn('offerable actions: precheck threw, leaving the action out', { orgId, actionId: action.id, error: error instanceof Error ? error.message : String(error) });
    return true;
  }
}

/**
 * The actions this turn may offer, in registry order. See the module comment.
 * @param turn - The turn.
 * @param turn.orgId - The workspace.
 * @param turn.endUserCards - Whether the turn hands its caller cards to tap (`RuntimeContext.endUserCards`).
 * @param turn.scope - The agent's sources and deny lists.
 */
export async function offerableActions(turn: { orgId: string; endUserCards: boolean; scope: ActionSourceScope }): Promise<Action[]> {
  const candidates = listActions().filter(action => actionOffered(action, turn.scope) && offeredInTurn(action, turn.endUserCards));
  const refused = await Promise.all(candidates.map(action => refusedByPrecheck(action, turn.orgId)));
  return candidates.filter((_action, index) => !refused[index]);
}
