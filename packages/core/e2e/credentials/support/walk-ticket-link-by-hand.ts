#!/usr/bin/env tsx
/**
 * A walkthrough a person runs by hand: ask for a ticket in dashboard chat on
 * a local app that is connected to a REAL Zendesk, and check the Done line
 * links to the ticket that was opened.
 *
 * Why this is a script and not a Playwright spec: no committed test may call
 * a live service, and every run of this opens a real ticket in the Zendesk
 * the workspace is connected to. The specs beside it stop at the missing
 * credential, and the rules about the ticket itself are asserted against a
 * fake Zendesk in `src/libs/actions/zendesk-create-ticket.member-test.pglite.test.ts`.
 * So this is the only check that the link shows in a browser, and it runs
 * only when somebody means to run it. Setup is in `docs/guides/zendesk.md`,
 * "Checking the ticket link against a real Zendesk, by hand".
 *
 * It holds no secret. The password is read from a file you name, and nothing
 * read from that file is printed.
 *
 * Usage:
 *   WALK_EMAIL=you@your-company.example WALK_PASSWORD_FILE=/path/to/private/file \
 *     npx tsx e2e/credentials/support/walk-ticket-link-by-hand.ts
 *
 * Optional: WALK_APP_URL (default http://localhost:3000) and WALK_MESSAGE
 * (default: the line the scripted model in `../scripts/zendesk-member-chat.json`
 * answers). WALK_ASK_FIRST=1 sets the new chat to "Ask first" before asking,
 * so the ticket waits on an Allow once card, and the walkthrough fails if no
 * card shows. That is how to check the link after a pressed card.
 */
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { chromium } from '@playwright/test';

const DEFAULT_APP_URL = 'http://localhost:3000';
const DEFAULT_MESSAGE = 'open a ticket about my card';
/** A Zendesk help-centre request address, which is what the action's link points at. */
const TICKET_LINK = 'main a[href*="/requests/"]';
const FIRST_PAGE_TIMEOUT_MS = 120_000;
const CARD_WAIT_MS = 20_000;
const MENU_WAIT_MS = 3_000;
const LINK_WAIT_MS = 90_000;

type Walk = { appUrl: string; email: string; password: string; message: string; askFirst: boolean };

function readWalk(): Walk {
  const email = process.env.WALK_EMAIL;
  const passwordFile = process.env.WALK_PASSWORD_FILE;
  if (!email || !passwordFile) {
    throw new TypeError('Set WALK_EMAIL and WALK_PASSWORD_FILE (a private file holding the password).');
  }
  const password = readFileSync(passwordFile, 'utf8').trim();
  if (!password) {
    throw new TypeError('WALK_PASSWORD_FILE is empty.');
  }
  return {
    appUrl: (process.env.WALK_APP_URL ?? DEFAULT_APP_URL).replace(/\/$/, ''),
    email,
    password,
    message: process.env.WALK_MESSAGE ?? DEFAULT_MESSAGE,
    askFirst: process.env.WALK_ASK_FIRST === '1',
  };
}

async function signIn(page: Page, walk: Walk): Promise<void> {
  await page.goto(`${walk.appUrl}/sign-in`);
  await page.getByLabel('Email').fill(walk.email);
  await page.getByLabel('Password', { exact: true }).fill(walk.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard**', { timeout: FIRST_PAGE_TIMEOUT_MS });
}

/**
 * The composer's (+) menu holds how much this chat may do on its own. "Ask
 * first" sits under Autonomy, which is sometimes folded shut.
 * @param page - The chat page, with the composer showing.
 */
async function setAskFirst(page: Page): Promise<void> {
  await page.getByTestId('composer-attach').last().click();
  const askFirst = page.getByText('Ask first', { exact: true }).first();
  const showing = await askFirst.waitFor({ timeout: MENU_WAIT_MS }).then(() => true, () => false);
  if (!showing) {
    await page.getByText('Autonomy', { exact: true }).first().click();
  }
  await askFirst.click();
}

async function askForTicket(page: Page, walk: Walk): Promise<void> {
  await page.goto(`${walk.appUrl}/dashboard/chat?new=1`);
  const composer = page.locator('textarea[data-agent-composer]').last();
  await composer.waitFor({ timeout: FIRST_PAGE_TIMEOUT_MS });
  if (walk.askFirst) {
    await setAskFirst(page);
  }
  await composer.click();
  await composer.pressSequentially(walk.message, { delay: 5 });
  await page.getByRole('button', { name: 'Send message' }).last().click();
}

/**
 * When the workspace does not let the ticket run on its own, the chat asks
 * first. The card is answered the way its own hint says: a number picks the
 * option (Allow once is the first), Enter submits.
 * @param page - The chat page.
 * @returns Whether a card was answered.
 */
async function allowOnceIfAsked(page: Page): Promise<boolean> {
  const card = page.getByRole('dialog').filter({ hasText: 'Allow once' }).last();
  const asked = await card.waitFor({ timeout: CARD_WAIT_MS }).then(() => true, () => false);
  if (!asked) {
    return false;
  }
  await card.getByRole('listbox').focus();
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  return true;
}

async function main(): Promise<void> {
  const walk = readWalk();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await signIn(page, walk);
    await askForTicket(page, walk);
    const asked = await allowOnceIfAsked(page);
    if (walk.askFirst && !asked) {
      throw new Error('WALK_ASK_FIRST=1 was set, but no Allow once card showed.');
    }
    const link = page.locator(TICKET_LINK).last();
    await link.waitFor({ timeout: LINK_WAIT_MS });
    const label = ((await link.textContent()) ?? '').trim();
    const href = await link.getAttribute('href');
    if (!label.startsWith('Ticket #') || !href?.startsWith('https://')) {
      throw new Error(`The Done line's link reads "${label}" and points at "${href}", not at the ticket.`);
    }
    process.stdout.write(`${asked ? 'Allow once was pressed. ' : 'It ran without asking. '}The Done line links "${label}" to ${href}\n`);
  } finally {
    await browser.close();
  }
}

main().then(() => process.exit(0)).catch((error: unknown) => {
  // Says why, and never anything read from the password file.
  process.stderr.write(`The walkthrough did not reach a ticket link: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n`);
  process.exit(1);
});
