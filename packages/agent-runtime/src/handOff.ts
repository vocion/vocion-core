/**
 * THE TURN ENDS WHERE IT ASKED A PERSON TO ACT: the container's half.
 *
 * A card that waits on whoever is reading the turn as it happens (a person in
 * their own conversation, or an app's end user handed a button to tap) is the
 * turn handing the next move to them. A model that keeps writing after it
 * buries the card under paragraphs about the card. The tool result already
 * says the turn ends there; the prompt could not hold it, so the loop does
 * (vocion-core CLAUDE.md, structural over prompting).
 *
 * Core decides which cards end a turn (vocion-core `services/agents/handOff.ts`):
 * the tools run there, so after each call the tool endpoint names the cards
 * that end the turn (`ToolCallResult.handedOff`, gathered per invocation in
 * `./loop.ts`). This middleware ends the graph before the NEXT model call, so
 * every card the same model step asked for still lands, the words written
 * before them are the answer, and no request is started for nothing.
 *
 * Mirrors core's `createHandOffMiddleware`: the container is bundled and
 * deployed on its own and cannot import core. Keep the two in sync.
 */

import { createMiddleware } from 'langchain';

/**
 * Ends the graph before a model call that would follow a card someone is
 * waiting at.
 * @param handedOff - The cards handed off so far in the invocation being
 *   served. Read on every model call, never captured: the graph is cached and
 *   shared between invocations.
 */
export function createHandOffMiddleware(handedOff: () => readonly string[]) {
  return createMiddleware({
    name: 'VocionHandOffMiddleware',
    beforeModel: {
      canJumpTo: ['end'],
      hook: () => (handedOff().length > 0 ? { jumpTo: 'end' as const } : undefined),
    },
  });
}
