#!/usr/bin/env tsx
/**
 * seed-end-user-history-fixtures — the workspace the AG-3784 end-user history
 * spec reads (`e2e/end-user-history/end-user-history.spec.ts`).
 *
 * Builds, in the database the running app is pointed at:
 *   - its own tenant account + project ("e2e-end-user-history")
 *   - three conversations held to end user `shopper-1`, a minute apart, the
 *     newest with a person's message and an agent reply carrying one card put
 *     up for the end user and one filed to Review
 *   - one conversation held to `shopper-2` and one held to no end user, which
 *     `shopper-1` must never see
 *   - one tenant API token with the `member` role and no extra grants,
 *     minted through `issueToken`, the kind of token a calling app holds
 *
 * Rows are written straight to the tables, the way `ask_workspace` leaves
 * them, because the spec is about reading them back; no model is called.
 *
 * Idempotent: reruns delete this script's own rows first.
 *
 * Prints one JSON line to stdout — the org id, the token and the conversation
 * ids — after everything else went to stderr.
 *
 * Usage: npx dotenv -c -- npx tsx e2e/end-user-history/support/seed-end-user-history-fixtures.ts
 */
import type { ConversationRun } from '@/services/ConversationService';
import process from 'node:process';
import { eq, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { conversationMessageSchema, conversationSchema, projectSchema, tenantAccountSchema } from '@/models/Schema';
import { issueToken } from '@/services/ApiTokenService';
import 'dotenv/config';

const ACCOUNT_SLUG = 'e2e-end-user-history';
const PROJECT_SLUG = 'e2e-end-user-history';

/** The card the agent put up for the end user, as `ask_workspace` stores it. */
const END_USER_CARD: ConversationRun = { type: 'card', id: 'card-1', endUser: true, label: 'Open a ticket', actionId: 'zendesk.create_ticket', input: { subject: 'Cart will not charge' }, rationale: 'The person asked for help.', state: 'proposed', confidence: 0.9 };
/** A card filed to Review for a workspace person: never shown to the end user. */
const REVIEW_CARD: ConversationRun = { type: 'card', id: 'card-2', label: 'Refund the order', actionId: 'orders.refund', input: { orderId: 'ord-1' }, state: 'filed' };

async function resetFixtures(): Promise<void> {
  const [existing] = await db.select({ id: projectSchema.id }).from(projectSchema).where(eq(projectSchema.slug, PROJECT_SLUG)).limit(1);
  if (existing) {
    // Messages go with their conversation (ON DELETE CASCADE).
    await db.delete(conversationSchema).where(eq(conversationSchema.orgId, existing.id));
    await db.delete(projectSchema).where(eq(projectSchema.id, existing.id));
  }
  await db.delete(tenantAccountSchema).where(eq(tenantAccountSchema.slug, ACCOUNT_SLUG));
}

/**
 * Insert one conversation.
 * @param orgId - Its workspace.
 * @param endUserId - Who holds it, or null for none.
 * @param title - Its title.
 * @param updatedAt - `updated_at`, as a timestamp literal.
 */
async function conversation(orgId: string, endUserId: string | null, title: string, updatedAt: string): Promise<number> {
  const [row] = await db.insert(conversationSchema).values({ orgId, agentSlug: 'revenue-lead', title, surface: 'mcp', endUserId, updatedAt: sql`${updatedAt}::timestamp` }).returning({ id: conversationSchema.id });
  if (!row) {
    throw new Error(`could not insert the conversation "${title}"`);
  }
  return row.id;
}

async function main(): Promise<void> {
  await resetFixtures();
  const stamp = Date.now();
  const accountId = `acct-e2e-end-user-history-${stamp}`;
  await db.insert(tenantAccountSchema).values({ id: accountId, name: 'E2E End User History', slug: ACCOUNT_SLUG });
  const orgId = `proj-e2e-end-user-history-${stamp}`;
  await db.insert(projectSchema).values({ id: orgId, accountId, slug: PROJECT_SLUG, name: 'E2E End User History' });
  console.error(`[seed-end-user-history-fixtures] org: ${orgId}`);

  const oldest = await conversation(orgId, 'shopper-1', 'Lesson with the pro', '2026-12-01 08:00:00');
  const middle = await conversation(orgId, 'shopper-1', 'Range balls', '2026-12-01 08:01:00');
  const newest = await conversation(orgId, 'shopper-1', 'Cart will not charge', '2026-12-01 08:02:00');
  const anotherEndUsers = await conversation(orgId, 'shopper-2', 'Tee time for Saturday', '2026-12-01 08:03:00');
  const unheld = await conversation(orgId, null, 'A member\'s own chat', '2026-12-01 08:04:00');

  await db.insert(conversationMessageSchema).values([
    // The app's own ids for what the end user sent (`external_id`): the
    // `idempotency_key` of the ask, and the tap's `external_id`.
    { conversationId: newest, role: 'user', content: 'My cart will not charge', externalId: 'send-1' },
    { conversationId: newest, role: 'assistant', content: 'I can open a ticket for that.', status: 'complete', runsJson: [{ type: 'text', text: 'I can open a ticket for that.' }, END_USER_CARD, REVIEW_CARD] },
    // The end user tapped the card (`services/chat/tapMessage.ts`), then sent a
    // draft card's prompt that they saw only as its label (`display_text`).
    { conversationId: newest, role: 'tap', content: 'Open a ticket', externalId: 'tap-1', runsJson: [{ type: 'tap', actionId: 'zendesk.create_ticket', cardId: 'card-1', runId: 41, status: 'done', outcome: 'created' }] },
    { conversationId: newest, role: 'user', content: 'Write the ticket from this draft: the cart at the range will not take a card.', displayContent: 'Draft my ticket' },
    // A support person's public reply on the ticket, written back into the
    // chat (`services/handoff/ticketReplies.ts`): their words, under their name.
    { conversationId: newest, role: 'rep', content: 'Hi, your refund is on its way.', externalId: 'zendesk-comment-101', authorName: 'Sam' },
    { conversationId: anotherEndUsers, role: 'user', content: 'Book Saturday at nine' },
    { conversationId: unheld, role: 'user', content: 'Summarise this week' },
  ]);
  // The count `appendMessage` would have kept, read by the list.
  await db.update(conversationSchema).set({ messageCount: 5, updatedAt: sql`'2026-12-01 08:02:00'::timestamp` }).where(eq(conversationSchema.id, newest));

  const token = await issueToken({ orgId, name: 'e2e end user history', role: 'member', createdBy: 'e2e-seed-end-user-history-fixtures' });
  process.stdout.write(`${JSON.stringify({ orgId, token: token.token, conversations: { oldest, middle, newest, anotherEndUsers, unheld } })}\n`);
}

/**
 * Say why the seed failed and exit non-zero, so the spec's `beforeAll` fails with the reason.
 * @param err - What was thrown.
 */
function exitWithFailure(err: unknown): never {
  console.error('[seed-end-user-history-fixtures] failed:', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
}

main()
  .then(() => process.exit(0))
  .catch(exitWithFailure);
