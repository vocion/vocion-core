#!/usr/bin/env tsx
/**
 * Seed the third-party live chat e2e: one workspace with a Zendesk source that has live
 * chat on, its credential stored through the real vault (a fictional
 * Conversations API key and webhook secret), and an API token. Earlier runs'
 * workspace is removed first, so every run starts with no chats.
 *
 * The workspace's agent (`support-lead`) is what the spec's `ask_workspace`
 * turns talk to; the scripted model answers for it.
 *
 * Prints one JSON line on stdout, `{ orgId, token }`; everything else goes to
 * stderr.
 *
 * The credential is encrypted here and decrypted by the server, so both must
 * use the same `VOCION_CREDENTIAL_VAULT_KEY`; the spec passes the key
 * playwright.config.ts gives the server.
 *
 * Run by e2e/third-party-live-chat/third-party-live-chat-api.spec.ts; on its own:
 *   npx dotenv -c -- npx tsx e2e/third-party-live-chat/support/seed-third-party-live-chat-fixtures.ts
 */
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { actionRunSchema, agentSchema, conversationSchema, knowledgeSourceSchema, projectSchema, tenantAccountSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import { issueToken } from '@/services/ApiTokenService';
import { storeCredentialForSource } from '@/services/SourceCredentialService';
import 'dotenv/config';

const ACCOUNT_SLUG = 'e2e-third-party-live-chat';
const PROJECT_SLUG = 'e2e-third-party-live-chat';

/** Fixture values only: no Zendesk account has this key or webhook. Matches WEBHOOK_SECRET in the spec. */
const CREDENTIAL = {
  subdomain: 'acme',
  clientId: 'vocion-e2e-third-party-live-chat',
  clientSecret: 'zd-fixture-secret-not-real-e2e1',
  conversationsAppId: 'app_e2e0002',
  conversationsKeyId: 'key_e2e0002',
  conversationsKeySecret: 'zd-conversations-fixture-not-real-e2e2',
  conversationsWebhookSecret: 'zd-webhook-fixture-not-real-e2e3',
};

/** Remove the workspace an earlier run made, chats, card conversations and their runs too. */
async function removeEarlierRun(): Promise<void> {
  const [existing] = await db.select({ id: projectSchema.id }).from(projectSchema).where(eq(projectSchema.slug, PROJECT_SLUG)).limit(1);
  if (existing) {
    await db.delete(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.orgId, existing.id));
    await db.delete(actionRunSchema).where(eq(actionRunSchema.orgId, existing.id));
    // Messages go with their conversation (FK cascade).
    await db.delete(conversationSchema).where(eq(conversationSchema.orgId, existing.id));
    await db.delete(knowledgeSourceSchema).where(eq(knowledgeSourceSchema.orgId, existing.id));
    await db.delete(agentSchema).where(eq(agentSchema.orgId, existing.id));
    await db.delete(projectSchema).where(eq(projectSchema.id, existing.id));
  }
  await db.delete(tenantAccountSchema).where(eq(tenantAccountSchema.slug, ACCOUNT_SLUG));
}

/** The agent `ask_workspace` asks; what it says comes from the scripted model (`scripts/model.json`). */
const AGENT_SLUG = 'support-lead';

/** Make the workspace, its agent and its Zendesk source, and store the source's credential. */
async function createWorkspace(): Promise<string> {
  const stamp = Date.now();
  const accountId = `acct-e2e-third-party-live-chat-${stamp}`;
  const orgId = `proj-e2e-third-party-live-chat-${stamp}`;
  await db.insert(tenantAccountSchema).values({ id: accountId, name: 'E2E Third-Party Live Chat', slug: ACCOUNT_SLUG });
  await db.insert(projectSchema).values({ id: orgId, accountId, slug: PROJECT_SLUG, name: 'E2E Third-Party Live Chat', leadAgentSlug: AGENT_SLUG });
  await db.insert(agentSchema).values({ orgId, slug: AGENT_SLUG, name: 'Support lead', systemPrompt: 'Help the app\'s users. When they ask for a person, offer Chat with a rep.' });
  await db.insert(knowledgeSourceSchema).values({ orgId, slug: 'zendesk', kind: 'zendesk', configJson: { thirdPartyLiveChat: { enabled: true } } });
  await storeCredentialForSource({ orgId, sourceSlug: 'zendesk', raw: CREDENTIAL, displayName: 'E2E third-party live chat Zendesk' });
  return orgId;
}

async function main(): Promise<void> {
  await removeEarlierRun();
  const orgId = await createWorkspace();
  console.error(`[seed-third-party-live-chat-fixtures] workspace ${orgId}`);
  const token = await issueToken({ orgId, name: 'e2e third-party live chat', role: 'admin', createdBy: 'e2e-seed-third-party-live-chat-fixtures' });
  // process.stdout.write, not console.log: the repo's lint allows only console.warn/error, and both write to stderr.
  process.stdout.write(`${JSON.stringify({ orgId, token: token.token })}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[seed-third-party-live-chat-fixtures] failed:', err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  });
