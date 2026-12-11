/**
 * CAN BEFORE CAN'T — an agent never tells a person it cannot do what it can.
 *
 * A teammate's walk (2026-10-28): asked to update a HubSpot deal, the agent
 * ran six steps that failed and answered "I can't execute the CRM update
 * directly in this session…"; told "yes you can, I've done it before", it did
 * it at once. The SEO walk showed the same shape: tools behind tool search, and
 * a fast model that did not know `site.publish_page` was an action.
 *
 * Two levers, in the repo's order (CLAUDE.md, *Structural over prompting*):
 *
 *   1. A harness rule in every agent's prompt (`CAN_DO_RULE`): before saying
 *      an action or a tool is unavailable, look in ACTIONS and search the
 *      tools, and try it; a step that failed is named with its error.
 *   2. A gated pass that fires only on the violation: a person's turn that
 *      asked for an act and wrote nothing, whose reply a model reads as "I
 *      can't" with a matching action in the turn's catalog
 *      (`turnJudge.readUnableClaim`), runs once more told which action does it
 *      and which steps failed (`canDoNudge`). Never on the reply's words.
 *
 * An old failure is not a "can't" either (2026-12-01): a ticket hand-off
 * failed twice, the cause was fixed, and the same chat kept answering "the
 * ticket system is failing" without trying. A turn that tried no action
 * (`triedNoAct`) is read as such, and both passes say to try again now.
 */

import type { ActionSourceScope } from '@/libs/actions/availability';

/** The harness rule, stated once in every agent's prompt (`services/agents/harness.ts`). */
export const CAN_DO_RULE = 'CAN BEFORE CAN\'T: before you tell the person an action or a tool is unavailable, look for it — in ACTIONS (what propose_action takes) and with tool search — and try it. Never say you cannot do something you have not tried. When a step you ran failed, say which step and the error it gave, not "I can\'t".';

/** A tool call that failed this turn. */
export type FailedStep = { tool: string; message: string };

/** The tools that put an action up or run it. Every other call is a lookup. */
const ACT_TOOLS: readonly string[] = ['propose_action', 'recommend_action'];

/** What the turn is told when it answered about an old failure without trying. */
export const OLD_FAILURE_LINE = 'You tried no action on this turn. A failure earlier in this conversation says what happened then, not what will happen now: the person is asking again, so try it again now.';

/**
 * Whether a turn answered without trying any action: no call to a tool that
 * puts an action up, and no step of its own that failed. Lookups do not
 * count as trying, because a turn that reads a record and then says "it
 * failed earlier" has still tried nothing. A failed step of this turn does
 * count, because then the reply may be reporting a real failure.
 * @param calls - The turn's tool calls so far.
 * @param failures - The turn's failed tool calls.
 */
export function triedNoAct(calls: ReadonlyArray<{ tool: string }>, failures: readonly FailedStep[]): boolean {
  return failures.length === 0 && !calls.some(call => ACT_TOOLS.includes(call.tool));
}

/**
 * The tool that puts an action up from chat: an action that runs from a card
 * the person presses goes up with `recommend_action`, any other is proposed.
 * @param runsFromCard - The action is card-runnable (`cardRunnableOf`).
 */
export function toolThatPutsUp(runsFromCard: boolean): 'propose_action' | 'recommend_action' {
  return runsFromCard ? 'recommend_action' : 'propose_action';
}

/**
 * Whether a finished turn is worth reading for an "I can't". Pure: only a
 * person's turn that asked for an act, wrote nothing, said something and
 * was not refused or stopped at a card.
 * @param turn - What the turn did.
 * @param turn.personTurn - A person's own chat turn.
 * @param turn.refused - The model declined.
 * @param turn.handedOff - It ended at a card the person acts on.
 * @param turn.writes - Writes that landed.
 * @param turn.asks - What the person asked for (`TurnIntent.asks`).
 * @param turn.reply - The reply so far.
 * @param turn.already - The pass already ran this turn.
 */
export function worthCheckingCanDo(turn: { personTurn: boolean; refused: boolean; handedOff: boolean; writes: number; asks: string; reply: string; already: boolean }): boolean {
  return turn.personTurn && !turn.refused && !turn.handedOff && !turn.already && turn.writes === 0 && turn.asks !== 'answer' && turn.reply.trim().length > 0;
}

/**
 * The failed steps in a line each, capped.
 * @param failures - The turn's failed tool calls.
 */
export function failedStepsLine(failures: readonly FailedStep[]): string {
  const seen = new Set<string>();
  const lines = failures.filter((f) => {
    const key = `${f.tool}:${f.message}`;
    return seen.has(key) ? false : (seen.add(key), true);
  }).slice(-6).map(f => `- ${f.tool}: ${f.message.replace(/\s+/g, ' ').slice(0, 240)}`);
  return lines.join('\n');
}

/**
 * The one instruction the retry runs on: the action that does it, and the
 * steps that failed, so the answer is the act or names what broke.
 * @param actionId - The action the catalog has for it.
 * @param failures - The turn's failed tool calls.
 * @param how - How this turn got here.
 * @param how.tool - The tool that puts this action up: `recommend_action` for an action that runs from a card the person presses, else `propose_action`.
 * @param how.triedNothing - The turn tried no action (`triedNoAct`), so a failure it spoke of is an earlier turn's.
 */
export function canDoNudge(actionId: string, failures: readonly FailedStep[], how: { tool?: 'propose_action' | 'recommend_action'; triedNothing?: boolean } = {}): string {
  const failed = failedStepsLine(failures);
  const tool = how.tool ?? 'propose_action';
  return [
    `You said you cannot do this, but you have the action ${actionId}: ${tool === 'recommend_action' ? 'put it up' : 'propose it'} now with ${tool} (action_id "${actionId}"), with the input it takes.`,
    ...(how.triedNothing ? [OLD_FAILURE_LINE] : []),
    failed ? `These steps failed this turn:\n${failed}\nIf the action fails too, say which step failed and its error, in one line; never "I can't".` : 'If it fails, say which step failed and its error, in one line; never "I can\'t".',
  ].join('\n');
}

/**
 * The actions the can-do read may match a reply against, one short line each:
 * the ones this turn may offer (`services/agents/offerableActions.ts`), so a
 * retry is never a whole second run spent on a card recommend_action would
 * refuse (`third_party_live_chat.start` in a turn that hands nobody cards, or with third-party live chat
 * off).
 * @param turn - The turn.
 * @param turn.orgId - The workspace.
 * @param turn.endUserCards - Whether the turn hands its caller cards to tap.
 * @param turn.scope - The agent's sources and deny lists.
 */
export async function canDoActions(turn: { orgId: string; endUserCards: boolean; scope: ActionSourceScope }): Promise<Array<{ id: string; line: string }>> {
  const { offerableActions } = await import('./offerableActions');
  const offered = await offerableActions(turn);
  return offered.map(action => ({ id: action.id, line: action.description.split(/(?<=\.)\s/)[0]!.slice(0, 200) }));
}
