/**
 * A signed-in workspace member tries the Zendesk ticket hand-off from the
 * dashboard, end to end against the real app: the agent's
 * `zendesk.create_ticket` proposal waits in Review with no end user behind it,
 * the member presses Approve in a real browser, and the action accepts the
 * member as the person the ticket is for.
 *
 * Nothing here reaches Zendesk, and that shapes what this spec can assert.
 * The Zendesk client only ever calls `https://{subdomain}.zendesk.com`
 * (`src/libs/zendesk/client.ts`), so a running app cannot be pointed at a
 * fake, and no test may call the real one. The seeded `zendesk` source
 * therefore has NO credential: the action checks who the ticket is for first
 * and the credential second, so a run that gets as far as "needs the zendesk
 * source's credential" has passed the check this change is about, and stops
 * before its first outside call. Before the change the same press failed
 * earlier, with "runs only from an end user's tap".
 *
 * What the ticket then carries (the member as requester, `[TEST]`, the
 * `vocion-test` tag, a Zendesk agent allowed) is asserted against a fake
 * Zendesk in `src/libs/actions/zendesk-create-ticket.member-test.pglite.test.ts`,
 * which runs the same propose and approve path with only the network faked.
 *
 * Self-seeding like the other credentials specs: it bootstraps its own member
 * and workspace, and re-seeds the waiting ticket on every run.
 * Run with: npx playwright test --project=credentials e2e/credentials/zendesk-member-test-ticket.spec.ts
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { expect, test } from '@playwright/test';
import { tolerateExistingUser } from '../../tests/TestUtils';

const MEMBER = {
  name: 'Lili Example',
  account: 'Zendesk Member Test Co',
  email: 'zendesk-member-test@example.test',
  password: 'zendesk-member-test-e2e-1',
};

/** The ticket's subject, which is also the row's title in Review. */
const SUBJECT = 'Card stopped charging';

type SeededTicket = { orgId: string; runId: number; conversationId: number };
type StoredRun = { status: string; error: string | null; decidedBy: string | null; hasCaller: boolean };

/**
 * Run one of this spec's support scripts and parse the JSON line it prints.
 * Through `dotenv -c` so the script sees .env.local, since it runs outside
 * the Next process. stderr is captured so a failure can quote its last line.
 * @param script - The script's path from packages/core.
 * @param args - Its command-line arguments.
 */
function runSupportScript<Printed>(script: string, args: string[]): Printed {
  try {
    const output = execFileSync('npx', ['dotenv', '-c', '--', 'npx', 'tsx', script, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(output.trim().split('\n').at(-1) ?? '') as Printed;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    if (stderr) {
      process.stderr.write(stderr);
    }
    const reason = stderr.trim().split('\n').at(-1) || (error instanceof Error ? error.message : String(error));
    throw new Error(`${script} failed: ${reason}`);
  }
}

/** Make this spec's member and workspace, or keep the ones an earlier run made. */
function createBootstrapMember(): void {
  try {
    execFileSync(
      'npx',
      ['dotenv', '-c', '--', 'npx', 'tsx', 'tests/support/create-e2e-user.ts', '--email', MEMBER.email, '--name', MEMBER.name, '--account', MEMBER.account, '--password', MEMBER.password, '--role', 'admin'],
      { stdio: ['ignore', 'inherit', 'pipe'] },
    );
  } catch (error) {
    tolerateExistingUser(error, '[zendesk member test ticket spec]');
  }
}

/**
 * The run as the database stores it now.
 * @param runId - The action run.
 */
function storedRun(runId: number): StoredRun {
  return runSupportScript<StoredRun>('e2e/credentials/support/read-action-run.ts', ['--id', String(runId)]);
}

/**
 * The run's stored status, for polling until the press has been carried out.
 * @param runId - The action run.
 */
function storedStatus(runId: number): string {
  return storedRun(runId).status;
}

let ticket: SeededTicket;

test.beforeAll(() => {
  createBootstrapMember();
  ticket = runSupportScript<SeededTicket>('e2e/credentials/support/seed-member-test-ticket.ts', ['--email', MEMBER.email, '--subject', SUBJECT]);
});

test('a signed-in member\'s Approve is accepted as the person the ticket is for, so the run stops at the missing credential and not at "no end user"', async ({ page }) => {
  const waiting = storedRun(ticket.runId);

  // The agent proposed it in the dashboard: nobody from a calling app is on the run.
  expect(waiting).toMatchObject({ status: 'pending', hasCaller: false });

  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(MEMBER.email);
  await page.getByLabel('Password', { exact: true }).fill(MEMBER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard**');
  await page.goto('/dashboard/inbox');

  await expect(page.locator('[data-slot="row-title"]', { hasText: SUBJECT })).toBeVisible();

  await page.getByRole('button', { name: `Approve: ${SUBJECT}` }).click();

  // The press is carried out after the row's Undo window, so wait on the stored run.
  await expect.poll(() => storedStatus(ticket.runId), { timeout: 60_000, message: 'the approved run never finished' }).toBe('failed');

  const ran = storedRun(ticket.runId);

  // The member who pressed Approve decided it, and the action got past "who is this ticket for".
  expect(ran.decidedBy).toMatch(/^usr-/);
  expect(ran.error).toContain('needs the "zendesk" source\'s credential');
  expect(ran.error).not.toContain('end user\'s tap');
  // The page says so too: the run is back in Review as a failure to retry or dismiss.
  await expect(page.getByText('1 failed run to retry or dismiss')).toBeVisible();
});
