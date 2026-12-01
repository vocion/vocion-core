#!/usr/bin/env tsx
/**
 * Prints one action run as the database stores it, for a spec that has to
 * assert what a browser press left behind and not only what the page shows.
 *
 * Usage: tsx e2e/credentials/support/read-action-run.ts --id <run id>
 * Prints one JSON line on stdout: { status, error, decidedBy, hasCaller }.
 * `hasCaller` says whether the run carries an end user from a calling app.
 */
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { actionRunSchema } from '@/models/Schema';
import 'dotenv/config';

/**
 * Read the run and print it.
 */
async function main(): Promise<void> {
  const at = process.argv.indexOf('--id');
  const id = Number(at === -1 ? Number.NaN : process.argv[at + 1]);
  if (!Number.isInteger(id)) {
    throw new TypeError('Missing --id <run id>.');
  }
  const [run] = await db
    .select({ status: actionRunSchema.status, error: actionRunSchema.error, decidedBy: actionRunSchema.decidedBy, proposal: actionRunSchema.proposal })
    .from(actionRunSchema)
    .where(eq(actionRunSchema.id, id))
    .limit(1);
  if (!run) {
    throw new Error(`No action run ${id}.`);
  }
  const origin = (run.proposal as { origin?: { caller?: unknown } } | null)?.origin;
  process.stdout.write(`${JSON.stringify({ status: run.status, error: run.error, decidedBy: run.decidedBy, hasCaller: Boolean(origin?.caller) })}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[read-action-run] failed', error);
    process.exit(1);
  });
