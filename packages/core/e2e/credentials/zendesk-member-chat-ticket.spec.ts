/**
 * A signed-in workspace member asks an agent for a Zendesk ticket in dashboard
 * chat, end to end against the real app, on the two paths a live workspace
 * takes when nobody presses Approve in Review:
 *
 *   1. The agent recommends the ticket and the workspace's trust rule runs it
 *      at once, with no person deciding it.
 *   2. That run fails, the chat puts up the approval card, and the member
 *      presses "Allow once", which files a second run as the member.
 *
 * Both reached the action with nobody behind them on 1 Dec 2026 and failed
 * with "This run has neither". Each must now get past "who is this ticket
 * for" as the member whose conversation it is.
 *
 * Like `zendesk-member-test-ticket.spec.ts`, nothing here reaches Zendesk: the
 * seeded `zendesk` source has no credential, the action checks who the ticket
 * is for first and the credential second, so a run that stops at "needs the
 * zendesk source's credential" has passed the check under test. What the
 * ticket then carries is asserted against a fake Zendesk in
 * `src/libs/actions/zendesk-create-ticket.member-test.pglite.test.ts`.
 *
 * Only the model is scripted (`e2e/credentials/scripts/zendesk-member-chat.json`
 * makes the agent call `recommend_action`), so the server has to be started
 * with it, and the spec skips itself on any other server:
 *   VOCION_LLM_PROVIDER=scripted
 *   VOCION_LLM_SCRIPT=e2e/credentials/scripts/zendesk-member-chat.json
 *   VOCION_DISABLE_RUNTIME=1
 * Run with: npx playwright test --project=credentials e2e/credentials/zendesk-member-chat-ticket.spec.ts
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { expect, test } from '@playwright/test';
import { tolerateExistingUser } from '../../tests/TestUtils';

const MEMBER = {
  name: 'Lili Example',
  account: 'Zendesk Member Chat Co',
  email: 'zendesk-member-chat@example.test',
  password: 'zendesk-member-chat-e2e-1',
};

const SCRIPTED = process.env.VOCION_LLM_PROVIDER === 'scripted' && Boolean(process.env.VOCION_LLM_SCRIPT?.includes('zendesk-member-chat'));

type TicketRun = { status: string; error: string | null; decidedBy: string | null; inConversation: boolean };

/**
 * Run one support script through `dotenv -c`, so it sees .env.local, and
 * parse the JSON line it prints.
 * @param script - The script's path from packages/core.
 * @param args - Its command-line arguments.
 */
function runSupportScript<Printed>(script: string, args: string[]): Printed {
  const output = execFileSync('npx', ['dotenv', '-c', '--', 'npx', 'tsx', script, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(output.trim().split('\n').at(-1) ?? '') as Printed;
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
    tolerateExistingUser(error, '[zendesk member chat ticket spec]');
  }
}

/**
 * The workspace's ticket runs that have finished, oldest first.
 * @param orgId - The workspace.
 */
function finishedTicketRuns(orgId: string): TicketRun[] {
  const runs = runSupportScript<TicketRun[]>('e2e/credentials/support/read-ticket-runs.ts', ['--org', orgId]);
  return runs.filter(run => run.status !== 'pending' && run.status !== 'running');
}

/**
 * How many of the workspace's ticket runs have finished, for polling.
 * @param orgId - The workspace.
 */
function finishedTicketRunCount(orgId: string): number {
  return finishedTicketRuns(orgId).length;
}

let orgId: string;

test.beforeAll(() => {
  test.skip(!SCRIPTED, 'needs the server started with the scripted model and this spec\'s script');

  createBootstrapMember();
  orgId = runSupportScript<{ orgId: string }>('e2e/credentials/support/seed-member-test-ticket.ts', ['--email', MEMBER.email, '--subject', 'unused', '--runs-itself']).orgId;
});

test('a member\'s ticket asked for in chat gets past "who is it for" when the trust rule runs it and again when they press Allow once', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(MEMBER.email);
  await page.getByLabel('Password', { exact: true }).fill(MEMBER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard**');
  await page.goto('/dashboard/chat?new=1');

  const composer = page.locator('textarea[data-agent-composer]').last();

  await expect(composer).toBeVisible({ timeout: 120_000 });

  await composer.fill('open a ticket about my card');
  await page.getByRole('button', { name: 'Send message' }).last().click();

  // 1. The agent's recommendation, run at once by the trust rule.
  await expect.poll(() => finishedTicketRunCount(orgId), { timeout: 120_000, message: 'the trust rule never ran the agent\'s ticket' }).toBe(1);

  const ranItself = finishedTicketRuns(orgId)[0]!;

  expect(ranItself.decidedBy).not.toMatch(/^usr-/);
  expect(ranItself.inConversation).toBe(true);
  expect(ranItself.error).toContain('needs the "zendesk" source\'s credential');
  expect(ranItself.error).not.toContain('This run has neither');

  // 2. The run failed, so the chat asks, and the member allows it once.
  const card = page.getByRole('dialog', { name: /create a ticket\?/ });

  await expect(card).toBeVisible({ timeout: 120_000 });
  await expect(card.getByRole('option').first()).toContainText('Allow once');

  // The card is answered by keyboard: 1 picks the first option, Enter sends it.
  await card.getByRole('listbox').focus();
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');

  await expect.poll(() => finishedTicketRunCount(orgId), { timeout: 120_000, message: 'the Allow once press never ran the ticket' }).toBe(2);

  const allowedOnce = finishedTicketRuns(orgId)[1]!;

  expect(allowedOnce.inConversation).toBe(true);
  expect(allowedOnce.error).toContain('needs the "zendesk" source\'s credential');
  expect(allowedOnce.error).not.toContain('This run has neither');
});
