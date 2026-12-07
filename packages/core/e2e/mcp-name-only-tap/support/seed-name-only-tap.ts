#!/usr/bin/env tsx
/**
 * seed-name-only-tap — real data for the name-only end-user tap E2E spec
 * (`e2e/mcp-name-only-tap/name-only-tap.spec.ts`).
 *
 * Builds, in the database the running app is actually pointed at:
 *   - its own tenant account + project
 *   - an admin API token for that project, minted through the same `issueToken`
 *     the dashboard's "Create token" button calls (`admin` carries `*`, which
 *     includes the `create_ticket` grant `zendesk.create_ticket` needs)
 *   - two conversations, each holding one end-user card for
 *     `zendesk.create_ticket` (confidence 0.9): one the spec taps with a
 *     name-only caller, one it taps with `email: ''` and expects refused
 *
 * It configures NO `zendesk` source and NO credential, so the action can never
 * reach Zendesk: a tap that runs ends `failed` on "needs the zendesk source's
 * credential", before any network call.
 *
 * Idempotent: a rerun deletes this script's own rows first (matched by the
 * fixed slugs below). Prints one JSON line to stdout; everything else goes to
 * stderr.
 *
 * Usage: npx dotenv -c -- npx tsx e2e/mcp-name-only-tap/support/seed-name-only-tap.ts
 */
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import {
  actionRunSchema,
  apiTokenSchema,
  conversationSchema,
  projectSchema,
  tenantAccountSchema,
} from '@/models/Schema';
import { issueToken } from '@/services/ApiTokenService';
import { CARD_RUN_FAILED_MESSAGE, CARD_RUN_STATUSES } from '@/services/chat/workspaceCards';
import { appendMessage, createConversation } from '@/services/ConversationService';
import 'dotenv/config';

const ACCOUNT_SLUG = 'e2e-name-only-tap';
const PROJECT_SLUG = 'e2e-name-only-tap';
const TOKEN_NAME = 'e2e name-only tap';
const ACTION_ID = 'zendesk.create_ticket';

/** Delete this script's own rows, project-scoped rows first, then the project, then its account. */
async function resetFixtures(): Promise<void> {
  const [existing] = await db
    .select({ id: projectSchema.id })
    .from(projectSchema)
    .where(eq(projectSchema.slug, PROJECT_SLUG))
    .limit(1);
  if (existing) {
    await db.delete(actionRunSchema).where(eq(actionRunSchema.orgId, existing.id));
    // Messages go with their conversation (FK cascade).
    await db.delete(conversationSchema).where(eq(conversationSchema.orgId, existing.id));
    await db.delete(apiTokenSchema).where(eq(apiTokenSchema.orgId, existing.id));
    await db.delete(projectSchema).where(eq(projectSchema.id, existing.id));
  }
  await db.delete(tenantAccountSchema).where(eq(tenantAccountSchema.slug, ACCOUNT_SLUG));
}

async function createProject(): Promise<string> {
  const accountId = `acct-e2e-name-only-${Date.now()}`;
  await db.insert(tenantAccountSchema).values({ id: accountId, name: 'E2E Name Only Tap', slug: ACCOUNT_SLUG });
  const projectId = `proj-e2e-name-only-${Date.now()}`;
  await db.insert(projectSchema).values({ id: projectId, accountId, slug: PROJECT_SLUG, name: 'E2E Name Only Tap' });
  return projectId;
}

/**
 * One conversation holding one end-user card, the way an `ask_workspace` turn with `end_user_cards` leaves it.
 * @param orgId - The project.
 * @param createdBy - The token actor the conversation records.
 * @param cardId - The card id.
 */
async function seedCardConversation(orgId: string, createdBy: string, cardId: string): Promise<number> {
  const conversation = await createConversation({ orgId, agentSlug: 'support-lead', createdBy, surface: 'mcp' });
  await appendMessage({
    orgId,
    conversationId: conversation.id,
    role: 'assistant',
    content: 'I can open a ticket for the pro shop team.',
    agentSlug: 'support-lead',
    runs: [{
      type: 'card',
      id: cardId,
      label: 'Talk to a person',
      actionId: ACTION_ID,
      input: {
        subject: 'Tee time change for Northwind Golf Club',
        summary: 'The golfer asked to move Saturday\'s 9:00 tee time and needs a person to confirm.',
        topic: 'booking',
      },
      endUser: true,
      confidence: 0.9,
    }],
  });
  return conversation.id;
}

async function main(): Promise<void> {
  await resetFixtures();
  const orgId = await createProject();
  console.error(`[seed-name-only-tap] project: ${orgId}`);

  const issued = await issueToken({ orgId, name: TOKEN_NAME, createdBy: 'e2e', role: 'admin' });
  const actor = `token:${issued.id}`;
  const tapConversationId = await seedCardConversation(orgId, actor, 'card_name_only');
  const rejectedConversationId = await seedCardConversation(orgId, actor, 'card_empty_email');

  // The one stdout line the spec parses (process.stdout.write: the repo's
  // eslint config only allows console.warn/error, which write to stderr).
  process.stdout.write(`${JSON.stringify({
    orgId,
    token: issued.token,
    tap: { conversationId: tapConversationId, cardId: 'card_name_only' },
    rejected: { conversationId: rejectedConversationId, cardId: 'card_empty_email' },
    statuses: [...CARD_RUN_STATUSES],
    failedMessage: CARD_RUN_FAILED_MESSAGE,
  })}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[seed-name-only-tap] failed', error);
    process.exit(1);
  });
