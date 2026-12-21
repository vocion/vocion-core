/**
 * The hand-off guard: a card put in front of someone reading the turn ends it
 * before the next model call, and every card the same step asked for lands
 * first. A person acts on every card; an app's end user only on one they tap.
 */
import type { CardActionLookup } from './handOff';
import { describe, expect, it } from 'vitest';
import { cardsEndingTurn, HandOffGateCallback, HandOffGuard, handsOff, TurnHandedOff, whoWaitsAtCards } from './handOff';

/** A registry with one action an end user may run from a card, and one they may not. */
const ACTIONS: CardActionLookup = {
  getAction: id => (id === 'live_chat.start' ? { cardRunnable: { callerSchema: {} as never, tapOnly: true } } : id === 'gmail.send' ? {} : undefined),
};

const LIVE_CHAT_CARD = { type: 'recommended_action' as const, recommendation: { actionId: 'live_chat.start', input: {}, label: 'Chat with a live person' } };
const REVIEW_CARD = { type: 'recommended_action' as const, recommendation: { actionId: 'gmail.send', input: {}, label: 'Send the refund note' } };

describe('HandOffGuard', () => {
  it('does nothing until a card is up, then stops the turn at the next model call', () => {
    const guard = new HandOffGuard();
    guard.arm('person');

    guard.beforeModelCall();

    expect(guard.stopped).toBe(false);
    expect(guard.signal.aborted).toBe(false);

    guard.handOff('Connect GitHub');
    guard.handOff('Connect Jira');

    expect(guard.handedOff).toEqual(['Connect GitHub', 'Connect Jira']);
    expect(guard.stopped).toBe(false);

    guard.beforeModelCall();

    expect(guard.stopped).toBe(true);
    expect(guard.signal.aborted).toBe(true);
    expect(guard.stopError).toBeInstanceOf(TurnHandedOff);
    expect(guard.stopError?.cards).toEqual(['Connect GitHub', 'Connect Jira']);
    expect(guard.stopError?.message).toContain('2 cards');
  });

  it('stops once and stays stopped', () => {
    const guard = new HandOffGuard();
    guard.arm('person');
    guard.handOff('Approve the build');
    guard.beforeModelCall();
    const first = guard.stopError;
    guard.handOff('Another');
    guard.beforeModelCall();

    expect(guard.stopError).toBe(first);
  });

  it('records but never stops a turn nobody is waiting on (a mission run)', () => {
    const guard = new HandOffGuard();
    guard.arm(null);
    guard.handOff('Connect GitHub');
    guard.beforeModelCall();

    expect(guard.handedOff).toEqual(['Connect GitHub']);
    expect(guard.stopped).toBe(false);
    expect(guard.signal.aborted).toBe(false);
  });

  it('is told about model calls by the callback, awaited', async () => {
    const guard = new HandOffGuard();
    guard.arm('person');
    guard.handOff('Connect GitHub');
    const cb = new HandOffGateCallback(guard);

    expect(cb.awaitHandlers).toBe(true);

    await cb.handleChatModelStart();

    expect(guard.stopped).toBe(true);
  });
});

describe('raising a Decision ends the turn', () => {
  const asked = { id: 41, kind: 'choice' as const, question: 'Which repo should the factory build in?', options: [], allowOther: true, multiple: false, agentSlug: 'product-manager', ownerUserId: 'usr-dana', conversationId: 392 };

  it('an open Decision and an approval gate hand the next move to the person', () => {
    expect(handsOff({ type: 'decision', decision: { ...asked, state: 'open' } })).toEqual({ label: 'Which repo should the factory build in?', endUser: false });
    expect(handsOff({ type: 'hitl_gate', gate: { name: 'send-email', question: 'Send this follow-up to Northwind?' } })).toEqual({ label: 'Send this follow-up to Northwind?', endUser: false });
  });

  it('an answered Decision, or anything else, hands nothing off', () => {
    expect(handsOff({ type: 'decision', decision: { ...asked, state: 'answered' } })).toBeNull();
    expect(handsOff({ type: 'response_delta', delta: 'One question before I go on.' })).toBeNull();
  });

  it('the gate stops the turn at the next model call, where it used to say "wait" and talk on', () => {
    const guard = new HandOffGuard();
    guard.arm('person');
    const handed = handsOff({ type: 'hitl_gate', gate: { name: 'send-email', question: 'Send this follow-up to Northwind?' } });
    guard.handOff(handed!.label);
    guard.beforeModelCall();

    expect(guard.stopped).toBe(true);
    expect(guard.stopError?.cards).toEqual(['Send this follow-up to Northwind?']);
  });
});

describe('who is waiting at a turn\'s cards', () => {
  it('a person in their own conversation', () => {
    expect(whoWaitsAtCards({ userId: 'usr-dana', conversationId: 12 })).toBe('person');
  });

  it('an app\'s end user, on a turn that asked for end-user cards, over an API token or the stdio MCP server', () => {
    expect(whoWaitsAtCards({ userId: 'token:7', conversationId: 12, endUserCards: true })).toBe('end-user');
    expect(whoWaitsAtCards({ userId: 'mcp', conversationId: 12, endUserCards: true })).toBe('end-user');
  });

  it('nobody on an API token\'s turn without end-user cards: its cards are filed to Review', () => {
    expect(whoWaitsAtCards({ userId: 'token:7', conversationId: 12 })).toBeNull();
  });

  it('nobody on a mission run, whoever started it and whatever it asked for', () => {
    expect(whoWaitsAtCards({ userId: 'usr-dana', conversationId: 12, missionRunId: 5 })).toBeNull();
    expect(whoWaitsAtCards({ userId: 'token:7', conversationId: 12, endUserCards: true, missionRunId: 5 })).toBeNull();
  });

  it('nobody on a turn with no conversation (a briefing, an eval, a workflow) or no one who started it', () => {
    expect(whoWaitsAtCards({ userId: 'usr-dana' })).toBeNull();
    expect(whoWaitsAtCards({ userId: 'token:7' })).toBeNull();
    expect(whoWaitsAtCards({ conversationId: 12 })).toBeNull();
    expect(whoWaitsAtCards({ endUserCards: true })).toBeNull();
  });

  it('an app\'s end user on an eval case run as that app\'s chat turn, which has no conversation', () => {
    // A dataset with `endUserCards` runs each case with no conversation. Left
    // unarmed, the case would not end at the tap card the way the app's turn
    // does, and the agent would hear a different result for the card.
    expect(whoWaitsAtCards({ userId: 'eval-runner', endUserCards: true })).toBe('end-user');
  });
});

describe('a card an app\'s end user taps', () => {
  it('is a recommended action whose action an end user may run, on a turn that hands out such cards', () => {
    expect(handsOff(LIVE_CHAT_CARD, ACTIONS)).toEqual({ label: 'Chat with a live person', endUser: true });
    expect(handsOff(REVIEW_CARD, ACTIONS)).toEqual({ label: 'Send the refund note', endUser: false });
    // Any other turn hands no end user a card, whatever its action.
    expect(handsOff(LIVE_CHAT_CARD)).toEqual({ label: 'Chat with a live person', endUser: false });
  });

  it('ends the end user\'s turn; a card filed to Review beside it does not', () => {
    const guard = new HandOffGuard();
    guard.arm('end-user');
    guard.handOff('Send the refund note');
    guard.beforeModelCall();

    expect(guard.stopped).toBe(false);
    expect(guard.turnEndsAtCard).toBe(false);

    guard.handOff('Chat with a live person', { endUser: true });

    expect(guard.endsBeforeModelCall()).toBe(true);
    expect(guard.stopError?.cards).toEqual(['Chat with a live person']);
    expect(guard.handedOff).toEqual(['Send the refund note', 'Chat with a live person']);
  });

  it('a person\'s turn ends at either card', () => {
    const guard = new HandOffGuard();
    guard.arm('person');
    guard.handOff('Send the refund note');

    expect(guard.endsBeforeModelCall()).toBe(true);
  });
});

describe('the cards a tool call tells the container end its turn', () => {
  const decision = { type: 'decision' as const, decision: { id: 41, kind: 'choice' as const, question: 'Which plan?', options: [], allowOther: true, multiple: false, agentSlug: 'support-lead', ownerUserId: null, conversationId: 12, state: 'open' as const } };
  const events = [{ type: 'tool_progress' as const, tool: 'recommend_action', label: 'Putting it up' }, LIVE_CHAT_CARD, REVIEW_CARD, decision] as never[];

  it('for an end user, only the card they tap', () => {
    expect(cardsEndingTurn(events, 'end-user', ACTIONS)).toEqual(['Chat with a live person']);
  });

  it('for a person, every card and the Decision', () => {
    expect(cardsEndingTurn(events, 'person')).toEqual(['Chat with a live person', 'Send the refund note', 'Which plan?']);
  });

  it('none when nobody is waiting', () => {
    expect(cardsEndingTurn(events, null, ACTIONS)).toEqual([]);
  });
});
