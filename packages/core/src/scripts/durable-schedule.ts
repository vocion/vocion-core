#!/usr/bin/env tsx
/**
 * Look at, or remove, one durable schedule by name, for an operator checking a
 * deploy or rolling a feature back (`libs/durable/jobs.ts`).
 *
 * A schedule lives in the durable store, not in the code: a deploy applies the
 * code's list (`services/background/deploymentSchedules.ts`), and only logs a
 * schedule it could not apply. `status` shows what the store holds. `remove`
 * takes a schedule out, which must happen before reverting the code of a job it
 * fires: nothing removes a schedule the code no longer names, and every tick of
 * it then fails with `no background job named ...`. A deploy that still names
 * the schedule puts it back on its next boot.
 *
 * It reads the same store the app's durable engine does: `DURABLE_DATABASE_URL`
 * when the environment sets it, else `DATABASE_URL` (`libs/durable/dbos.ts`).
 * It prints which of the two it used, never the value, so a run against the
 * wrong store shows.
 *
 * Usage:
 *   npm run durable:schedule -- status live-chat-sweep
 *   npm run durable:schedule -- remove live-chat-sweep
 */
import process from 'node:process';
import { describeSchedule, unscheduleJob } from '@/libs/durable/jobs';

/** Read the command line, do the one thing asked, and print the schedule's state. */
async function main(): Promise<void> {
  const [command, name] = process.argv.slice(2);
  if ((command !== 'status' && command !== 'remove') || !name) {
    console.error('Usage: npm run durable:schedule -- <status|remove> <schedule name>');
    process.exit(2);
  }
  const store = process.env.DURABLE_DATABASE_URL === undefined ? 'DATABASE_URL' : 'DURABLE_DATABASE_URL';
  console.log(`Durable store: ${store}.`);
  if (command === 'remove') {
    await unscheduleJob(name);
    console.log(`Removed ${name} (or it was not there).`);
  }
  const state = await describeSchedule(name);
  console.log(state ? JSON.stringify(state, null, 2) : `No schedule named ${name}.`);
  process.exit(0);
}

main().catch((err) => {
  console.error('durable:schedule failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
