#!/usr/bin/env tsx
/**
 * Print every `zendesk.create_ticket` run of one workspace, oldest first, as
 * one JSON line: what each ended as, its error, who decided it, and whether
 * it knows the conversation it was asked for in.
 *
 * The chat spec cannot know a run's id ahead of time (the agent's turn files
 * it), so it reads the workspace's runs instead of one run.
 *
 * Usage: tsx e2e/credentials/support/read-ticket-runs.ts --org <workspace id>
 */
import process from 'node:process';
import { and, asc, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { actionRunSchema } from '@/models/Schema';
import 'dotenv/config';

async function main(): Promise<void> {
  const at = process.argv.indexOf('--org');
  const orgId = at === -1 ? undefined : process.argv[at + 1];
  if (!orgId) {
    throw new TypeError('Missing --org <workspace id>.');
  }
  const runs = await db
    .select({ status: actionRunSchema.status, error: actionRunSchema.error, decidedBy: actionRunSchema.decidedBy, proposal: actionRunSchema.proposal })
    .from(actionRunSchema)
    .where(and(eq(actionRunSchema.orgId, orgId), eq(actionRunSchema.actionId, 'zendesk.create_ticket')))
    .orderBy(asc(actionRunSchema.id));
  const printed = runs.map(run => ({
    status: run.status,
    error: run.error,
    decidedBy: run.decidedBy,
    inConversation: typeof (run.proposal as { origin?: { conversationId?: unknown } } | null)?.origin?.conversationId === 'number',
  }));
  process.stdout.write(`${JSON.stringify(printed)}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[read-ticket-runs] failed', error);
    process.exit(1);
  });
