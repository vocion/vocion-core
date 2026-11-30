/**
 * THE PERSON ASKING IS THE OWNER (backlog 044).
 *
 * Conversation 392, turn 2 (2026-09-30): an agent filed an ask routing a
 * decision to "the owner" — to the person who owned it and was talking to
 * it.
 *
 * Who holds a decision is a fact, so the ask and card tools answer it rather
 * than a line in a prompt: an ask filed in a person's own turn is decided by
 * that person. Any person in the workspace decides an ask (asks carry no
 * addressee), and this one is here. It is asked HERE, as a Decision docked
 * above their composer, never routed to "the owner" — and what they answer
 * runs as theirs. Unless they said to put it on the queue (a model's reading
 * of their words, `saidToDecide`), or it is a credential, whose value must
 * never travel through the chat.
 *
 * Nothing here reads the ask's words; it routes on the ask's kind and who is
 * in the turn. It never fails the filing: a check that cannot read files as
 * before.
 */

import type { RuntimeContext } from './types';
import { isAgentsOwnSchedule } from '@/services/proposals/ProposalBudgetService';

/** What an ask is about, as the tool received it. */
export type DecisionSubject = {
  /** The ask's kind (`approval`, `ruling` …), when it is an ask. */
  kind?: string | null;
  title: string;
  /** The records it names. */
  objectRefs?: ReadonlyArray<{ type: string; id: string | number }>;
};

/**
 * Is this the person's own turn — a person in a conversation, not an agent on
 * its schedule, not an outside client acting for its holder?
 * @param ctx - The turn.
 */
export function personIsHere(ctx: Pick<RuntimeContext, 'userId' | 'conversationId' | 'missionRunId'>): boolean {
  // An outside client acting with a workspace token is its holder acting on
  // purpose; what it files, it meant to file.
  return !!ctx.userId && !ctx.userId.startsWith('token:') && !isAgentsOwnSchedule(ctx);
}

/**
 * The person in the turn, by name, for the refusal to address.
 * @param userId - Their id.
 */
async function personName(userId: string): Promise<string | null> {
  try {
    const { eq } = await import('drizzle-orm');
    const { db } = await import('@/libs/DB');
    const { userSchema } = await import('@/models/Schema');
    const [row] = await db.select({ name: userSchema.name, email: userSchema.email }).from(userSchema).where(eq(userSchema.id, userId)).limit(1);
    return row?.name?.trim() || row?.email || null;
  } catch {
    return null;
  }
}

/**
 * Who holds an ask, as a verdict the tool routes on:
 *
 *   - `here`  the person in this conversation. It is asked HERE, as a
 *             Decision docked above their composer, and their answer comes
 *             back to the asking agent as a typed event
 *             (`services/decisions/DecisionService.ts`). Never "ask them in
 *             one line": a question in prose is answered in prose, re-read by
 *             the router and the intent judge, and bound to nothing.
 *   - null    file it on Needs you, as before — a credential (its value must
 *             never travel through the chat), a turn with nobody in it, or a
 *             person who said to put it on the queue.
 * @param ctx - The turn.
 * @param ask - The ask.
 */
export async function whoHoldsTheAsk(ctx: RuntimeContext, ask: DecisionSubject): Promise<HeldVerdict | null> {
  try {
    const kind = ask.kind ?? 'approval';
    if (kind === 'credential' || !personIsHere(ctx)) {
      return null;
    }
    // THE PERSON'S WORD RUNS: asked to put it on the queue, it goes on the queue.
    const { personSaidToDecide } = await import('./owedDecision');
    const consent = await personSaidToDecide(ctx, `file a question on the Needs you queue, to be answered later: "${ask.title}"`).catch(() => ({ said: false }));
    if (consent.said) {
      return null;
    }
    return {
      held: 'here',
      name: await personName(ctx.userId!),
      docked: await inTheApp(ctx),
    };
  } catch (err) {
    console.warn('decision holder check failed', { orgId: ctx.orgId, message: (err as Error).message });
    return null;
  }
}

/** Who holds an ask — see {@link whoHoldsTheAsk}. `docked`: the conversation lives in the app, where a Decision docks above the composer. */
export type HeldVerdict = { held: 'here'; name: string | null; docked: boolean };

/**
 * Whether this turn's conversation is read in the app, where a Decision docks
 * above the composer — not a Slack or email thread, which reads only words
 * (`conversation.surface`). Unknown reads as the app.
 * @param ctx - The turn.
 */
export async function inTheApp(ctx: Pick<RuntimeContext, 'orgId' | 'conversationId'>): Promise<boolean> {
  if (!ctx.conversationId) {
    return false;
  }
  try {
    const { and, eq } = await import('drizzle-orm');
    const { db } = await import('@/libs/DB');
    const { conversationSchema } = await import('@/models/Schema');
    const [row] = await db.select({ surface: conversationSchema.surface }).from(conversationSchema).where(and(eq(conversationSchema.orgId, ctx.orgId), eq(conversationSchema.id, ctx.conversationId))).limit(1);
    return (row?.surface ?? 'app') === 'app';
  } catch {
    return true;
  }
}

/**
 * The words for a decision the person here holds, in a thread that reads only
 * words (Slack, email): ask them in one line, with the recommendation.
 * @param held - Who holds it.
 */
export function askInWords(held: HeldVerdict): string {
  const who = held.name ? `${held.name} is` : 'The person you are talking to is';
  return [
    `Not filed: ${who} in this conversation, and this decision is theirs — any person in the workspace decides an ask, and they are the one asking. Do not route it to "the owner"; there is no one else to route it to.`,
    'Ask them here, in one line, with your recommendation, numbering the choices.',
    'What they answer runs as theirs: a proposal with decide_proposal, an open ask with decide_ask, anything else as the action itself.',
  ].join(' ');
}
