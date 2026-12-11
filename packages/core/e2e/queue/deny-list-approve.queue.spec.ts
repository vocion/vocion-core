import type { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';

/**
 * AG-3724 — a person approving a card whose action the workspace has since put
 * on its grants deny list is told why, and the action does not run.
 *
 * A `gmail.send` card is filed pending, THEN the workspace's
 * `project.grants_deny` is set to `['gmail']` (what `defaults.grants.deny` in
 * workspace.yaml stores). Approving must be refused with the server's
 * sentence on screen, and the run must still be pending on the row: a refusal
 * that left the run `done` or `failed` would mean the deny list is a label,
 * not a gate. Nothing here can reach Gmail, because the refusal comes before
 * any execution.
 *
 * Self-seeding like the rest of the `queue` project (the sign-up route is
 * invite-only). Run with:
 *
 *   npx playwright test --project=queue deny-list-approve
 */

const ADMIN = {
  name: 'Queue Admin',
  account: 'Queue E2E Co',
  email: 'queue-admin@example.test',
  password: 'queue-admin-1',
};

const SEED = 'e2e/queue/support/seed-denied-send.ts';

/**
 * Run the support script outside the Next process, through `dotenv -c`, so it
 * reaches the same database the app under test uses.
 * @param args - Arguments after the script path.
 */
function seed(args: string[]): string {
  try {
    return execFileSync('npx', ['dotenv', '-c', '--', 'npx', 'tsx', SEED, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n').at(-1) ?? '';
  } catch (error) {
    const err = error as { stderr?: Buffer | string };
    throw new Error(`${SEED} failed: ${String(err.stderr ?? '').trim().split('\n').at(-1) ?? error}`);
  }
}

/** The account, its project and the admin, as an operator creates them. */
function createBootstrapAdmin(): void {
  try {
    execFileSync(
      'npm',
      ['run', '--silent', 'user:create:e2e', '--', '--email', ADMIN.email, '--name', ADMIN.name, '--account', ADMIN.account, '--password', ADMIN.password, '--role', 'admin'],
      { stdio: 'pipe' },
    );
  } catch (error) {
    const text = String((error as { stderr?: Buffer }).stderr ?? '');
    if (!/already|exists/i.test(text)) {
      throw new Error(`user:create failed: ${text.trim().split('\n').at(-1) ?? error}`);
    }
  }
}

test.beforeAll(() => {
  createBootstrapAdmin();
});

test.afterAll(() => {
  // The queue project shares one admin and project across specs: leave no
  // deny list behind for the next one.
  seed(['--clean', ADMIN.email]);
});

test('approving a card the workspace denies shows the deny-list reason and leaves the run pending', async ({ page }) => {
  const { runId } = JSON.parse(seed(['--email', ADMIN.email])) as { runId: number };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/dashboard/);

  await page.goto(`/dashboard/inbox/proposal-${runId}`);

  await expect(page.getByTestId('decide-approve')).toBeEnabled();

  // The workspace denies gmail after the card was filed, while it is open.
  seed(['--deny', ADMIN.email]);

  await page.getByTestId('decide-approve').click();

  // The reviewer is told which rule stopped it, in the server's own words.
  await expect(page.getByText(/deny list/).first()).toBeVisible();
  await expect(page.getByText(/"gmail" is on the workspace's deny list/).first()).toBeVisible();

  // And the row agrees: refused, not run, not failed, still waiting.
  const row = JSON.parse(seed(['--read', String(runId)])) as { status: string | null };

  expect(row.status).toBe('pending');
});
