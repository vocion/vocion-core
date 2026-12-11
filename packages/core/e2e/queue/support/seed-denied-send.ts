#!/usr/bin/env tsx
/**
 * seed-denied-send. A pending `gmail.send` run, and the switch that puts
 * `gmail` on the workspace's grants deny list, for the AG-3724 spec
 * (`deny-list-approve.queue.spec.ts`).
 *
 * The run is seeded first and the list set afterwards on purpose: that is the
 * case the spec is about, a card filed before the workspace denied it.
 *
 * Modes, all against the database the running app is pointed at:
 *
 *   --email <admin>          Inserts one pending `gmail.send` run into the
 *                            project the admin belongs to and clears that
 *                            project's deny list. Prints `{ orgId, runId }`.
 *   --deny <email>           Sets `project.grants_deny = ['gmail']` on that
 *                            admin's project. Prints `{ orgId }`.
 *   --read <runId>           Prints `{ status, error }` straight off the row.
 *   --clean <email>          Clears the list and removes the seeded run.
 *
 * Idempotent: the run is matched on a fixed dedup key. The last stdout line is
 * always the JSON the spec parses; everything else goes to stderr.
 *
 * Usage: npx dotenv -c -- npx tsx e2e/queue/support/seed-denied-send.ts --email a@b.example
 */
import process from 'node:process';
import { parseArgs } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import {
  accountMembershipSchema,
  actionRunSchema,
  projectSchema,
  userSchema,
} from '@/models/Schema';

const DEDUP_KEY = 'e2e:deny-list-approve';

const { values } = parseArgs({
  options: { email: { type: 'string' }, deny: { type: 'string' }, read: { type: 'string' }, clean: { type: 'string' } },
});

/**
 * The project the named user belongs to, the one their session is scoped to.
 * @param email - The signed-in admin's address.
 */
async function orgOf(email: string): Promise<string> {
  const [row] = await db
    .select({ projectId: projectSchema.id })
    .from(userSchema)
    .innerJoin(accountMembershipSchema, eq(accountMembershipSchema.userId, userSchema.id))
    .innerJoin(projectSchema, eq(projectSchema.accountId, accountMembershipSchema.accountId))
    .where(eq(userSchema.email, email))
    .limit(1);
  if (!row) {
    throw new Error(`no project for ${email} — seed the user first`);
  }
  return row.projectId;
}

/**
 * Writes one JSON line; `process.stdout.write` because the repo's lint allows no console.log.
 * @param payload
 */
function answer(payload: unknown): never {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

async function main(): Promise<void> {
  if (values.read) {
    const [row] = await db
      .select({ status: actionRunSchema.status, error: actionRunSchema.error })
      .from(actionRunSchema)
      .where(eq(actionRunSchema.id, Number(values.read)))
      .limit(1);
    answer({ status: row?.status ?? null, error: row?.error ?? null });
  }

  if (values.deny) {
    const orgId = await orgOf(values.deny);
    await db.update(projectSchema).set({ grantsDeny: ['gmail'] }).where(eq(projectSchema.id, orgId));
    answer({ orgId });
  }

  if (values.clean) {
    const orgId = await orgOf(values.clean);
    await db.update(projectSchema).set({ grantsDeny: null }).where(eq(projectSchema.id, orgId));
    await db.delete(actionRunSchema).where(and(eq(actionRunSchema.orgId, orgId), eq(actionRunSchema.dedupKey, DEDUP_KEY)));
    answer({ orgId });
  }

  if (!values.email) {
    console.error('pass --email, --deny, --read or --clean');
    process.exit(1);
  }
  const orgId = await orgOf(values.email);
  await db.update(projectSchema).set({ grantsDeny: null }).where(eq(projectSchema.id, orgId));
  await db.delete(actionRunSchema).where(and(eq(actionRunSchema.orgId, orgId), eq(actionRunSchema.dedupKey, DEDUP_KEY)));

  const [run] = await db
    .insert(actionRunSchema)
    .values({
      orgId,
      actionId: 'gmail.send',
      status: 'pending',
      dedupKey: DEDUP_KEY,
      invokedBy: 'agent:support-lead',
      input: { to: 'Rowan Pike <rowan@tideline.example>', subject: 'Your quote', body: 'Rowan, the quote is attached.', draft: false },
      proposal: { confidence: 0.7, rationale: 'The customer asked for the quote in writing.', agentSlug: 'support-lead' },
    })
    .returning({ id: actionRunSchema.id });
  console.error(`[seed-denied-send] run ${run!.id} in ${orgId}`);
  answer({ orgId, runId: run!.id });
}

main().catch((err) => {
  console.error(`[seed-denied-send] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
