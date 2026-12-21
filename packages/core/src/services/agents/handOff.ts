/**
 * THE TURN ENDS WHERE IT ASKED A PERSON TO ACT.
 *
 * A card that waits on a person — a connection to make, an action to approve —
 * is the turn handing the next move to them. What the model says after it is
 * the thing the DeliveryStack workspace's first setup turn showed (Jamie,
 * 2026-10-07): three more paragraphs, a record filed from memory, the card
 * pushed to the bottom of a long answer. The skill had already said "put the
 * card up and stop"; a requirement the prompt could not hold is enforced here
 * (CLAUDE.md, structural over prompting).
 *
 * Same shape as {@link TurnBudgetGuard}: a tool marks the hand-off as it puts
 * the card up, and the guard stops the turn before the NEXT model call, so
 * every card the same model step asked for still lands and the person sees
 * the words written before them. Only a turn someone is reading as it happens
 * is stopped ({@link whoWaitsAtCards}): a person's own, or an app's end user
 * handed a card to tap. A mission run has nobody waiting, and its cards queue
 * for Review while it carries on.
 *
 * BOTH LOOPS. On the in-process loop `runAgentDeep` arms the guard and the
 * middleware below ends the graph. On the AgentCore container the tools run
 * here, in core (`toolEndpoint.ts`), so the endpoint tells the container which
 * of a call's cards end the turn ({@link cardsEndingTurn}), and the
 * container's own middleware (`packages/agent-runtime/src/handOff.ts`) ends
 * its graph the same way.
 *
 * TWO WAYS TO STOP, and the clean one comes first. The graph ends on its own
 * before the next model call ({@link createHandOffMiddleware}: a `beforeModel`
 * hook that jumps to the end), so no request is ever started. The abort
 * ({@link HandOffGateCallback}) stays as the backstop for a model call the
 * middleware does not sit in front of. It used to be the only way, and an
 * abort lands on a request already being built: on 2026-10-09 the turn itself
 * ended 34 ms after the card went up, but the aborted call's span stayed open
 * for 102 s before it settled as "Request was aborted", which made a 232 s turn
 * read as 334 s in its trace and kept an HTTP request alive for nothing.
 */

import type { AgentEvent } from './types';
import type { Action } from '@/libs/actions/types';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { createMiddleware } from 'langchain';
import { cardRunnableOf } from '@/libs/actions/cardRunnable';

/** The turn ended at a card a person has to act on. Not a failure. */
export class TurnHandedOff extends Error {
  constructor(public readonly cards: readonly string[]) {
    super(`the turn ended at ${cards.length === 1 ? 'a card' : `${cards.length} cards`} a person acts on: ${cards.join(', ')}`);
    this.name = 'TurnHandedOff';
  }
}

/**
 * Who is reading a turn as it happens, and so is waiting at its cards (see
 * {@link whoWaitsAtCards}): `person`, someone in their own conversation;
 * `end-user`, an app's own user, to whom the app relays the reply and the cards
 * they can tap.
 */
export type CardWaiter = 'person' | 'end-user';

/** One thing put in front of a person: its name, and whether it is a card an app's end user taps. */
export type HandedCard = { label: string; endUser: boolean };

/**
 * Where a card's action is looked up, to tell a card an end user taps
 * (`Action.cardRunnable`) from one filed to Review. The action registry, passed
 * in by a caller that already holds it: this module stays light enough for
 * `AgentService` to import at load.
 */
export type CardActionLookup = { getAction: (id: string) => Pick<Action, 'cardRunnable' | 'ownsDedupKey'> | undefined };

/**
 * WHO IS WAITING AT THIS TURN'S CARDS, or null when nobody reads the turn as it
 * happens. The one rule both loops arm with: `runAgentDeep` reads it off the
 * turn, and the tool endpoint the AgentCore container calls reads it off the
 * signed claim, which carries the same four facts.
 *
 * - `person`: a person's own turn in a conversation. Every card that waits on
 *   a person ends it.
 * - `end-user`: a turn that asked for end-user cards (`ask_workspace` with
 *   `end_user_cards`, `services/chat/workspaceTurn.ts`), whoever the caller
 *   is: an API token, or the stdio MCP server. The app shows the reply and its
 *   buttons to its own user, so a card that user taps ends the turn. Any other
 *   card it puts up is filed to Review for the workspace's people, and the
 *   agent may go on to say so. A turn that asked for end-user cards without a
 *   conversation counts too: an eval case run as an app's chat turn (a
 *   dataset's `endUserCards`, `services/evals/transcripts.ts`) has to end at a
 *   tap card the way the app's turn does, or it grades a different turn.
 * - null: a mission run, any other turn with no conversation (a briefing, an
 *   eval, a workflow, the mission planner), or an API token's turn without
 *   end-user cards, whose every card is filed to Review.
 *
 * Every API token's turn was left out while the guard armed on `personTurn`
 * alone (2026-10-07, when the stop shipped). End-user cards did not exist
 * until 2026-11-30, so nobody was waiting at a token's card then.
 * @param turn - The turn.
 * @param turn.userId - Who started it; `token:<id>` for an API token.
 * @param turn.missionRunId - The mission run it belongs to, if any.
 * @param turn.conversationId - Its conversation, if any.
 * @param turn.endUserCards - Whether it hands its caller cards an end user taps.
 */
export function whoWaitsAtCards(turn: { userId?: string; missionRunId?: number; conversationId?: number; endUserCards?: boolean }): CardWaiter | null {
  if (!turn.userId || turn.missionRunId) {
    return null;
  }
  if (turn.endUserCards === true) {
    return 'end-user';
  }
  if (turn.conversationId === undefined) {
    return null;
  }
  return turn.userId.startsWith('token:') ? null : 'person';
}

/**
 * Whether a card ends the turn: someone is waiting at it, and it is theirs to
 * act on. A person acts on every card; an app's end user only on one they tap.
 * @param waiting - Who is waiting at the turn's cards ({@link whoWaitsAtCards}).
 * @param card - The card.
 */
export function endsTheTurn(waiting: CardWaiter | null, card: HandedCard): boolean {
  return waiting === 'person' || (waiting === 'end-user' && card.endUser);
}

export class HandOffGuard {
  private readonly controller = new AbortController();
  private readonly cards: HandedCard[] = [];
  private waiting: CardWaiter | null = null;
  private stoppedAt: TurnHandedOff | null = null;

  /** Aborts when the turn is stopped at a hand-off. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** The cards put in front of the person so far this turn. */
  get handedOff(): readonly string[] {
    return this.cards.map(card => card.label);
  }

  /** Of those, the cards that end the turn for whoever is waiting at them ({@link endsTheTurn}). */
  get endingCards(): readonly string[] {
    return this.cards.filter(card => endsTheTurn(this.waiting, card)).map(card => card.label);
  }

  /**
   * A card that ends the turn is up. A loop outside this process ends there
   * itself; the turn's own end reads this so nothing is written behind it.
   */
  get turnEndsAtCard(): boolean {
    return this.endingCards.length > 0;
  }

  /** Whether the turn was stopped at a hand-off. */
  get stopped(): boolean {
    return this.stoppedAt !== null;
  }

  /** The stop, once it happened. */
  get stopError(): TurnHandedOff | null {
    return this.stoppedAt;
  }

  /**
   * Arm the guard for whoever is waiting at the turn's cards. Unarmed (null:
   * a mission run, an API token's turn with no end user), cards are recorded
   * and nothing is stopped.
   * @param waiting - Who is waiting ({@link whoWaitsAtCards}).
   */
  arm(waiting: CardWaiter | null): void {
    this.waiting = waiting;
  }

  /**
   * A card that waits on a person was put up. Call it where the card is
   * emitted.
   * @param label - The card's label, for the log and the error.
   * @param opts - What kind of card.
   * @param opts.endUser - A card an app's end user taps ({@link handsOff}).
   */
  handOff(label: string, opts: { endUser?: boolean } = {}): void {
    this.cards.push({ label, endUser: opts.endUser === true });
  }

  /**
   * The graph is about to call the model again: with a card already in front
   * of the person, the turn should end here instead. Records the stop WITHOUT
   * aborting, because the caller (the middleware) ends the graph itself, and a
   * graph that ends on its own leaves no request half-started.
   * @returns True when the turn ends before this model call.
   */
  endsBeforeModelCall(): boolean {
    const ending = this.endingCards;
    if (ending.length === 0) {
      return false;
    }
    this.stoppedAt ??= new TurnHandedOff([...ending]);
    return true;
  }

  /**
   * Another model call is starting: with a card already in front of the
   * person, the turn ends here. Synchronous, so the abort lands before the
   * call's request goes out. The backstop for a call the middleware did not
   * stop, such as a specialist's running beside the lead.
   */
  beforeModelCall(): void {
    const ending = this.endingCards;
    if (ending.length === 0 || this.controller.signal.aborted) {
      return;
    }
    this.stoppedAt ??= new TurnHandedOff([...ending]);
    this.controller.abort(this.stoppedAt);
  }
}

/**
 * Ends the agent's graph before a model call that would follow a hand-off,
 * so the turn finishes as an ordinary completed run: no aborted request, no
 * span left open, and the turn's own end (persisting, `done`) is reached
 * through the normal path.
 * @param guard - The turn's guard.
 */
export function createHandOffMiddleware(guard: HandOffGuard) {
  return createMiddleware({
    name: 'VocionHandOffMiddleware',
    beforeModel: {
      canJumpTo: ['end'],
      hook: () => (guard.endsBeforeModelCall() ? { jumpTo: 'end' as const } : undefined),
    },
  });
}

/**
 * Tells a {@link HandOffGuard} a model call is starting, for an in-process
 * LangGraph turn. `awaitHandlers` keeps LangChain from running it in the
 * background, where the call it should stop could get its request out first.
 */
export class HandOffGateCallback extends BaseCallbackHandler {
  override name = 'HandOffGateCallback';
  override awaitHandlers = true;

  /** @param guard - The turn's guard. */
  constructor(private readonly guard: HandOffGuard) {
    super();
  }

  override async handleChatModelStart(): Promise<void> {
    this.guard.beforeModelCall();
  }

  override async handleLLMStart(): Promise<void> {
    this.guard.beforeModelCall();
  }
}

/**
 * What an event hands to a person — or null when it hands them nothing. A
 * recommended action, a card that waits on them (a connection to make,
 * `proposed`; a proposal to approve, `filed`), an open Decision and an
 * approval gate all do. A recommended action is a card an end user taps when
 * the turn hands its caller such cards and the card's action is one an end
 * user may run (`cardRunnable`); `services/chat/workspaceTurn.ts` hands the
 * same cards to the app.
 * @param event - One event of the turn.
 * @param actions - The action registry, on a turn that hands its caller
 *   end-user cards; absent on any other turn, where no card is an end user's.
 */
export function handsOff(event: AgentEvent, actions?: CardActionLookup): HandedCard | null {
  if (event.type === 'recommended_action') {
    const actionId = event.recommendation.actionId;
    return { label: event.recommendation.label, endUser: Boolean(actions && actionId && cardRunnableOf(actions.getAction(actionId))) };
  }
  if (event.type === 'card' && (event.card.state === 'proposed' || event.card.state === 'filed')) {
    return { label: event.card.title, endUser: false };
  }
  if (event.type === 'decision' && (event.decision.state === 'open' || event.decision.state === 'expired')) {
    return { label: event.decision.question, endUser: false };
  }
  if (event.type === 'hitl_gate') {
    return { label: event.gate.question, endUser: false };
  }
  return null;
}

/**
 * The cards among one tool call's events that end the turn for whoever is
 * waiting at them, by label. What the tool endpoint tells the AgentCore
 * container after each call (`ToolCallResult.handedOff`), so the container's
 * loop ends where the in-process loop would.
 * @param events - The events the call emitted.
 * @param waiting - Who is waiting at the turn's cards ({@link whoWaitsAtCards}).
 * @param actions - The action registry, on a turn that hands its caller end-user cards.
 */
export function cardsEndingTurn(events: readonly AgentEvent[], waiting: CardWaiter | null, actions?: CardActionLookup): string[] {
  const ending: string[] = [];
  for (const event of events) {
    const handed = handsOff(event, actions);
    if (handed && endsTheTurn(waiting, handed)) {
      ending.push(handed.label);
    }
  }
  return ending;
}
