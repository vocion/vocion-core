import process from 'node:process';
import { parseArgs } from 'node:util';
import { and, eq, gte, isNull, ne, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { accountMembershipSchema, agentSchema, apiTokenSchema, knowledgeSourceSchema, projectSchema, sourceSyncCheckpointSchema, userActivityEventSchema, userSchema } from '@/models/Schema';
import { CONNECTION_NEEDED_EVENT, TRIED_WINDOW_MS } from '@/services/connect/triedAndFailed';
import 'dotenv/config';

/**
 * Test-support for the `connections` spec, and for screenshots of the
 * Connectors page. Two jobs, both keyed by the admin's email so a database
 * that holds several specs' Orgs is never touched outside this one:
 *
 *   --mode fixtures   Put three connections in the Org's shared workspace, one
 *                     in each state the page words: Working (a crawl synced two
 *                     hours ago, read by an agent), Needs attention (Jira, never
 *                     signed in) and Paused (HubSpot) — and turn on an app
 *                     that reads Sentry (Production Watch), whose agent tried
 *                     Sentry this week, so Sentry is the first recommendation
 *                     and shows with its reason. Idempotent.
 *   --mode revoke     Revoke the workspace's live credentials for one platform
 *                     (`--platform apollo`), the way the app itself revokes —
 *                     so the next load reads "access was revoked".
 *
 * Fictional throughout (Northwind). Run through `dotenv -c`:
 *
 *   npx dotenv -c -- npx tsx e2e/connections/support/fixtures.ts \
 *     --email connections-e2e@northwind.example --mode fixtures
 */

/**
 * The shared workspace the person's Org was created with.
 * @param email - The admin's email.
 */
async function workspaceOf(email: string): Promise<string> {
  const [user] = await db.select({ id: userSchema.id }).from(userSchema).where(eq(userSchema.email, email)).limit(1);
  if (!user) {
    throw new Error(`no user ${email}`);
  }
  const [membership] = await db.select({ accountId: accountMembershipSchema.accountId }).from(accountMembershipSchema).where(eq(accountMembershipSchema.userId, user.id)).limit(1);
  if (!membership) {
    throw new Error(`${email} belongs to no Org`);
  }
  const [project] = await db
    .select({ id: projectSchema.id })
    .from(projectSchema)
    .where(and(eq(projectSchema.accountId, membership.accountId), ne(projectSchema.kind, 'personal')))
    .limit(1);
  if (!project) {
    throw new Error(`${email}'s Org has no shared workspace`);
  }
  return project.id;
}

/**
 * Insert one source unless the workspace already has it.
 * @param orgId - The workspace.
 * @param slug - The source's slug.
 * @param connector - Its connector.
 * @param config - Its config.
 * @param enabled - 'true', or 'false' for paused.
 */
async function ensureFixtureSource(orgId: string, slug: string, connector: string, config: Record<string, unknown>, enabled: 'true' | 'false'): Promise<number> {
  const [existing] = await db.select({ id: knowledgeSourceSchema.id }).from(knowledgeSourceSchema).where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, slug))).limit(1);
  if (existing) {
    return existing.id;
  }
  const [row] = await db
    .insert(knowledgeSourceSchema)
    .values({ orgId, projectId: orgId, slug, kind: 'plugin', configJson: { ...config, _connector: connector }, enabled })
    .returning({ id: knowledgeSourceSchema.id });
  return row!.id;
}

async function seedFixtures(orgId: string): Promise<void> {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const web = await ensureFixtureSource(orgId, 'northwind-docs', 'web', { crawl: { startUrl: 'https://docs.northwind.example', maxPages: 50 } }, 'true');
  await db.update(knowledgeSourceSchema).set({ lastSyncedAt: twoHoursAgo }).where(eq(knowledgeSourceSchema.id, web));
  const [checkpoint] = await db.select({ id: sourceSyncCheckpointSchema.id }).from(sourceSyncCheckpointSchema).where(eq(sourceSyncCheckpointSchema.sourceId, web)).limit(1);
  if (!checkpoint) {
    await db.insert(sourceSyncCheckpointSchema).values({ orgId, sourceId: web, status: 'completed', startedAt: twoHoursAgo, completedAt: twoHoursAgo, counts: { created: 42 } });
  }
  await ensureFixtureSource(orgId, 'jira', 'jira', { siteUrl: 'https://northwind.example', projects: ['OPS'] }, 'true');
  await ensureFixtureSource(orgId, 'hubspot', 'hubspot', { objectType: 'contacts' }, 'false');

  const [agent] = await db.select({ id: agentSchema.id }).from(agentSchema).where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.slug, 'support-lead'))).limit(1);
  if (!agent) {
    await db.insert(agentSchema).values({ orgId, slug: 'support-lead', name: 'Support lead', systemPrompt: 'Answer from the Northwind docs.', connectorSources: ['northwind-docs'] });
  }
  // An app that reads Sentry (its plugin recommends it), so the page has a
  // recommendation with a reason.
  const [project] = await db.select({ enabledPlugins: projectSchema.enabledPlugins }).from(projectSchema).where(eq(projectSchema.id, orgId)).limit(1);
  const plugins = project?.enabledPlugins ?? [];
  if (!plugins.includes('production-watch')) {
    await db.update(projectSchema).set({ enabledPlugins: [...plugins, 'production-watch'] }).where(eq(projectSchema.id, orgId));
  }
  // "Reads it" alone ties Sentry with every connector the core app reads, and
  // ties keep the registry's order, so it would sit below the three the page
  // shows. Its on-call engineer having tried Sentry this week and failed puts
  // it first (`triedAndFailed`); the reason the page gives is still the app's.
  const [tried] = await db
    .select({ id: userActivityEventSchema.id })
    .from(userActivityEventSchema)
    .where(and(
      eq(userActivityEventSchema.orgId, orgId),
      eq(userActivityEventSchema.eventType, CONNECTION_NEEDED_EVENT),
      gte(userActivityEventSchema.createdAt, new Date(Date.now() - TRIED_WINDOW_MS / 2)),
      sql`${userActivityEventSchema.metadata}->>'connector' = 'sentry'`,
    ))
    .limit(1);
  if (!tried) {
    await db.insert(userActivityEventSchema).values({ orgId, projectId: orgId, userId: 'system', agentSlug: 'on-call-engineer', eventType: CONNECTION_NEEDED_EVENT, metadata: { connector: 'sentry', tool: 'sentry_issue' } });
  }
  console.warn(`[connections fixtures] seeded workspace ${orgId}`);
}

async function revoke(orgId: string, platform: string): Promise<void> {
  const revoked = await db
    .update(apiTokenSchema)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokenSchema.orgId, orgId), eq(apiTokenSchema.platform, platform), isNull(apiTokenSchema.revokedAt)))
    .returning({ id: apiTokenSchema.id });
  console.warn(`[connections fixtures] revoked ${revoked.length} live ${platform} credential(s)`);
}

const { values } = parseArgs({ options: { email: { type: 'string' }, mode: { type: 'string' }, platform: { type: 'string' } } });

async function main(): Promise<void> {
  if (!values.email || (values.mode !== 'fixtures' && values.mode !== 'revoke') || (values.mode === 'revoke' && !values.platform)) {
    throw new Error('usage: --email <admin> --mode fixtures | --mode revoke --platform <id>');
  }
  const orgId = await workspaceOf(values.email);
  if (values.mode === 'fixtures') {
    await seedFixtures(orgId);
  } else {
    await revoke(orgId, values.platform!);
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(`[connections fixtures] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
