/**
 * An end user's tap, saved as a message in their conversation (AG-3784).
 *
 * Why. The calling app's end user taps buttons as well as typing: a card the
 * agent put up (`run_workspace_card`) or Talk to a person (`talk_to_a_person`).
 * A typed message is saved as a `user` row, but a tap left no row, so the end
 * user's history (`services/chat/endUserHistory.ts`) showed the agent's reply
 * and never the tap that answered it. Now each tap that made a run, or ran
 * one, writes one `tap` row: `content` is the button's label, and `runs_json`
 * holds one `tap` entry with the action, card, run, status and outcome.
 *
 * Which taps. A row is written when the tap made the run (`created`, whatever
 * its status) or ran an earlier one again (`refreshed` with `done` or
 * `failed`). No row when nothing new happened: `already_decided`,
 * `already_underway`, `refreshed` with the run still `pending`, or a refusal.
 * So an app that sends the same tap twice over a bad network gets one row, and
 * a tap needs no retry key of its own.
 *
 * What it is not. Vocion writes no words for the end user here: the calling
 * app words the result from `status` and `outcome`. Text written in core would
 * be a concretion, and the model would replay it as its own words. The row is
 * not replayed to the model either (`toHistoryTurns` skips the role): the
 * card's own state already tells it (`services/chat/historyTools.ts`).
 */

import { appendMessage } from '@/services/ConversationService';

/** One tap's answer, as `run_workspace_card` and `talk_to_a_person` return it. */
export type TapRecord = {
  orgId: string;
  conversationId: number;
  /** The button's label: the card's, or for Talk to a person the app's `label` or the action's name. */
  label: string;
  actionId: string;
  /** The card tapped; absent for Talk to a person, which has none. */
  cardId?: string;
  runId: number;
  status: string;
  outcome: string;
  retryable?: true;
  /**
   * The calling app's own id for this tap (`external_id`), kept on the row so
   * the end user's history can hand it back and the app can match the copy it
   * drew while the tap ran. Absent when the app sent none.
   */
  externalId?: string;
};

/**
 * Whether a tap made a run or ran one, so that it earns a row. See the module comment.
 * @param outcome - How the tap went: `created`, `refreshed`, `already_decided`, `already_underway`.
 * @param status - The run's status after the tap.
 */
export function tapMadeOrRanRun(outcome: string, status: string): boolean {
  if (outcome === 'created') {
    return true;
  }
  return outcome === 'refreshed' && (status === 'done' || status === 'failed');
}

/**
 * Save the tap as a `tap` row when it made or ran a run; otherwise nothing.
 *
 * A row that cannot be written is logged and not thrown: the tap has already
 * run by now, and the app must still hear how it went. The cost is one tap
 * missing from the end user's history.
 * @param tap - The tap and how it went.
 */
export async function recordTapMessage(tap: TapRecord): Promise<void> {
  if (!tapMadeOrRanRun(tap.outcome, tap.status)) {
    return;
  }
  try {
    await appendMessage({
      orgId: tap.orgId,
      conversationId: tap.conversationId,
      role: 'tap',
      content: tap.label,
      ...(tap.externalId !== undefined ? { externalId: tap.externalId } : {}),
      runs: [{
        type: 'tap',
        actionId: tap.actionId,
        ...(tap.cardId !== undefined ? { cardId: tap.cardId } : {}),
        runId: tap.runId,
        status: tap.status,
        outcome: tap.outcome,
        ...(tap.retryable ? { retryable: true } : {}),
      }],
    });
  } catch (error) {
    console.warn('tap message: the tap ran but its row could not be written', { orgId: tap.orgId, conversationId: tap.conversationId, actionId: tap.actionId, runId: tap.runId }, error);
  }
}
