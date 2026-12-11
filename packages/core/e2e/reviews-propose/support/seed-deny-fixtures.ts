#!/usr/bin/env tsx
/**
 * seed-deny-fixtures — real data for the AG-3724 grants-deny E2E spec
 * (`e2e/reviews-propose/propose-denied.spec.ts`).
 *
 * Builds, in the database the running app is pointed at, its own tenant
 * account and project whose `project.grants_deny` already names `gmail`
 * (what `defaults.grants.deny` in workspace.yaml lands on), plus an admin API
 * token minted through the same `issueToken` the dashboard's "Create token"
 * button calls. Nothing else is seeded: the deny check runs before any
 * connection or card is read, and the control action (`wiki.write_page`)
 * needs no workspace objects.
 *
 * Idempotent: a rerun deletes this script's own rows first (matched by the
 * fixed slugs below).
 *
 * Prints one JSON line to stdout (`{ orgId, token }`); everything else goes to
 * stderr.
 *
 * Usage: npx dotenv -c -- npx tsx e2e/reviews-propose/support/seed-deny-fixtures.ts
 */
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { actionRunSchema, projectSchema, tenantAccountSchema } from '@/models/Schema';
import { issueToken } from '@/services/ApiTokenService';
import 'dotenv/config';

const ACCOUNT_SLUG = 'e2e-propose-denied';
const PROJECT_SLUG = 'e2e-propose-denied';

/** Delete this script's own rows so a rerun starts clean (project before its account). */
async function resetFixtures(): Promise<void> {
  const [existing] = await db
    .select({ id: projectSchema.id })
    .from(projectSchema)
    .where(eq(projectSchema.slug, PROJECT_SLUG))
    .limit(1);
  if (existing) {
    await db.delete(actionRunSchema).where(eq(actionRunSchema.orgId, existing.id));
    await db.delete(projectSchema).where(eq(projectSchema.id, existing.id));
  }
  await db.delete(tenantAccountSchema).where(eq(tenantAccountSchema.slug, ACCOUNT_SLUG));
}

async function main(): Promise<void> {
  await resetFixtures();

  const accountId = `acct-e2e-denied-${Date.now()}`;
  await db.insert(tenantAccountSchema).values({ id: accountId, name: 'E2E Propose Denied', slug: ACCOUNT_SLUG });
  const orgId = `proj-e2e-denied-${Date.now()}`;
  await db.insert(projectSchema).values({
    id: orgId,
    accountId,
    slug: PROJECT_SLUG,
    name: 'E2E Propose Denied',
    grantsDeny: ['gmail'],
  });
  console.error(`[seed-deny-fixtures] project: ${orgId}`);

  const issued = await issueToken({ orgId, name: 'e2e propose denied', createdBy: 'e2e', role: 'admin' });
  process.stdout.write(`${JSON.stringify({ orgId, token: issued.token })}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[seed-deny-fixtures] failed', error);
    process.exit(1);
  });
