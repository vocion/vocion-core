import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { ADMIN, seedChatWorkspace } from './support/seed';

/**
 * A turn that dies part-way, as a person meets it (#114).
 *
 * The scripted model speaks the first half of an answer and then throws —
 * `e2e/chat-incomplete/scripts/mid-stream-failure.json` — which is the shape
 * of a run that loses its model with text already on screen. Everything else
 * is real: the SSE route, the row it writes, the reload, the next turn.
 *
 * What this guards is the thing a unit test cannot see end to end: after a
 * reload the fragment is still there AND still marked, so a half answer is
 * never read as a whole one; and the turn after it carries on normally
 * rather than inheriting the cut-off sentence as history.
 *
 * The server has to be started with the scripted model
 * (`npm run e2e:chat-incomplete` does it):
 *   VOCION_LLM_PROVIDER=scripted
 *   VOCION_LLM_SCRIPT=e2e/chat-incomplete/scripts/mid-stream-failure.json
 *   WORKSPACE_PATH=templates/workspaces/client-documents
 *
 * Self-seeding like the other e2e projects: a fresh database gets an admin
 * and the sample workspace applied to their project.
 */

test.beforeAll(() => {
  seedChatWorkspace();
});

/**
 * Sign in and land on the dashboard.
 * @param page - The browser page.
 */
async function signIn(page: Page) {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.secret);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/dashboard/);
}

/**
 * Type a line into the chat and send it.
 * @param page - The browser page.
 * @param line - What the person types.
 */
async function say(page: Page, line: string) {
  const box = page.locator('textarea').last();
  await box.click();
  await box.fill(line);
  await page.getByRole('button', { name: 'Send message' }).last().click();
}

test('a turn that fails mid-answer keeps its text, says it is unfinished, and survives a reload', async ({ page }) => {
  await signIn(page);
  await page.goto('/dashboard/chat');

  await say(page, 'how many deals closed last month?');

  // The fragment the model managed to speak before it died.
  await expect(page.getByText('Four deals closed last month, worth').last()).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId('incomplete-turn-notice').last()).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({ timeout: 60_000 });

  // The persisted row, not the live stream: the notice has to come back with
  // the transcript, because the fragment outlives the tab it arrived in.
  //
  // Reload in a loop rather than once. The client calls the turn done on the
  // `done` event, which the route sends BEFORE it awaits the database write,
  // so a single reload can land in the gap and read a transcript the row has
  // not reached yet — green here, red on a slower machine.
  await expect.poll(
    async () => {
      await page.reload();
      // Give the transcript a moment to hydrate before counting; an empty
      // count here means the row was not there yet, and the poll reloads.
      await page.getByText('Four deals closed last month, worth').last().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
      return page.getByTestId('incomplete-turn-notice').count();
    },
    { timeout: 120_000, message: 'the reloaded transcript never showed the turn as unfinished' },
  ).toBeGreaterThan(0);

  await expect(page.getByText('Four deals closed last month, worth').last()).toBeVisible({ timeout: 120_000 });

  // AG-3651: after the reload both sides of the turn say when they were sent,
  // read from the saved rows (today's turn, so a time alone: "3:14 PM").
  const sentToday = /^\d{1,2}:\d{2}\s?[AP]M$/;

  await expect(page.getByTestId('user-message').first().getByTestId('message-time')).toHaveText(sentToday);
  await expect(page.getByTestId('assistant-message').filter({ hasText: 'Four deals closed last month, worth' }).getByTestId('message-time')).toHaveText(sentToday);

  // The thread carries on: the next turn answers normally, and only the
  // failed turn wears the notice.
  await say(page, 'who owns northwind?');

  await expect(page.getByText('Pat Reyes owns Northwind').last()).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId('incomplete-turn-notice')).toHaveCount(1);

  // A turn sent in this tab carries its time live, before any reload.
  await expect(page.getByTestId('user-message').last().getByTestId('message-time')).toHaveText(sentToday);
  await expect(page.getByTestId('assistant-message').filter({ hasText: 'Pat Reyes owns Northwind' }).getByTestId('message-time')).toHaveText(sentToday);
});
