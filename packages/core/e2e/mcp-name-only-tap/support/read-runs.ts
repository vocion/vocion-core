#!/usr/bin/env tsx
/**
 * read-runs — prints the stored `action_run` rows of one org as one JSON line,
 * for `e2e/mcp-name-only-tap/name-only-tap.spec.ts`, which has no database
 * handle of its own (it talks to the app over HTTP only).
 *
 * Usage: npx dotenv -c -- npx tsx e2e/mcp-name-only-tap/support/read-runs.ts <orgId>
 */
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { actionRunSchema } from '@/models/Schema';
import 'dotenv/config';

async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId) {
    throw new Error('usage: read-runs.ts <orgId>');
  }
  const rows = await db
    .select({ id: actionRunSchema.id, actionId: actionRunSchema.actionId, status: actionRunSchema.status, proposal: actionRunSchema.proposal })
    .from(actionRunSchema)
    .where(eq(actionRunSchema.orgId, orgId));
  process.stdout.write(`${JSON.stringify(rows)}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[read-runs] failed', error);
    process.exit(1);
  });
