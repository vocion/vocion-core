/**
 * The note under an MCP caller's message that tells the agent how it is being reached.
 *
 * WHY ITS OWN MODULE. Two places send an agent the message an app's turn
 * sends: the MCP turn itself (`workspaceTurn.ts`) and an eval dataset that
 * runs its cases the way an app's chat asks (`endUserCards` on the dataset,
 * `services/evals/transcripts.ts`). An eval that sends a different message
 * from the app measures a different turn, so both read this one function.
 * Keeping it apart from `workspaceTurn.ts` also keeps the eval runner from
 * importing everything a live MCP turn needs.
 */

/**
 * A note under the message telling the model how it is being reached. The
 * mail surface does the same: an agent that knows there is no screen beside
 * its reply writes the whole answer into the reply and does not point at a
 * pane the caller cannot see.
 * @param actorId - Who is asking.
 * @param endUserCards - Whether this turn hands the caller cards to tap (`end_user_cards`).
 */
export function surfaceNote(actorId: string, endUserCards: boolean): string {
  const screen = endUserCards
    ? 'There is no screen beside this reply — no pane — so put the whole answer in the text, cite what you read inline, and if you filed a proposal or a question say so in words. A card you put up with recommend_action for an action the person can run themselves comes back to the caller as a button under your reply, and your reply ends at it: say in one line, before you put it up, what it does, and write nothing after it.'
    : 'There is no screen beside this reply — no pane, no cards to tap — so put the whole answer in the text, cite what you read inline, and if you filed a proposal or a question say so in words.';
  return `\n\n--- how I am reaching you ---\nThis message arrived over MCP (caller: ${actorId}). ${screen} The conversation is saved and a person can open it in the dashboard later.`;
}
