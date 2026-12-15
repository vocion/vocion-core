import type { Page } from '@playwright/test';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';

/**
 * CSV bulk import of sources, driven through the real dialog.
 *
 * Self-seeding, like the F1 tour: it needs a FRESH database (zero users),
 * creates the bootstrap admin with `src/scripts/create-local-user.ts` (the web
 * signup route is invite-only), then does the whole job an operator would —
 * download the template, upload files, read the preview, confirm.
 *
 * The uploads are held in memory rather than checked in as fixtures, so the
 * expected outcome for each file sits next to the file's own contents.
 *
 * Run from `packages/core`:
 *
 *   npx playwright test --project=bulk-import
 *
 * With :5432 and :3008 free, Playwright starts the fresh database and the app
 * itself. Otherwise start the app on :3008 against an empty, migrated database
 * and run with the same `DATABASE_URL`, as e2e/tour/README.md describes.
 */

/** The bootstrap admin — the only user on the fresh database. */
const ADMIN = {
  name: 'Import Operator',
  account: 'Import Co',
  email: 'operator@import.example',
  password: 'import-e2e-1',
};

/** The template's header row for the web connector. */
const WEB_HEADER = 'slug,url,crawl,max_depth,max_pages';

/**
 * Create the account, its default project and the admin straight in the
 * database — the same command an operator runs on a real box. The web route
 * cannot do it: accounts are invite-only and there is nobody to issue the
 * first invite on a fresh instance.
 */
function createBootstrapAdmin(): void {
  execFileSync(
    'npx',
    [
      'tsx',
      'src/scripts/create-local-user.ts',
      '--email',
      ADMIN.email,
      '--name',
      ADMIN.name,
      '--account',
      ADMIN.account,
      '--password',
      ADMIN.password,
      '--role',
      'admin',
    ],
    { stdio: 'inherit' },
  );
}

/**
 * A CSV upload, as Playwright's file chooser wants it.
 * @param name - Filename the browser reports.
 * @param rows - Body rows; the template's header is prepended.
 */
function csvUpload(name: string, rows: string[]) {
  return {
    name,
    mimeType: 'text/csv',
    buffer: Buffer.from([WEB_HEADER, ...rows].join('\n'), 'utf8'),
  };
}

/**
 * Sign the admin in and land on the Connectors page.
 * @param page - The test page.
 */
async function openConnectorsPage(page: Page): Promise<void> {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard/**');

  await page.goto('/dashboard/connectors');

  await expect(page.getByRole('searchbox', { name: 'Search connectors' })).toBeVisible({ timeout: 30_000 });
}

/**
 * Open a connector's dialog from the catalog, whether or not the workspace
 * already has a connection of that kind.
 * @param page - The test page.
 * @param connectorName - The catalog tile's name, e.g. `Web URL`.
 */
async function openConnectorDialog(page: Page, connectorName: string): Promise<void> {
  // A notification from the last import can sit over the catalog. Whether one
  // shows depends on whether this server runs a scheduler, so clear any first.
  // Always the first: closing one moves the rest up, so a list read up front
  // would point past its end.
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  for (let left = await dismiss.count(); left > 0; left -= 1) {
    await dismiss.first().click();
  }
  await page.getByRole('searchbox', { name: 'Search connectors' }).fill(connectorName);
  await page.getByRole('button', { name: new RegExp(`^(Connect ${connectorName}|Add another ${connectorName} connection)$`) }).click();
}

/**
 * Open a connector's dialog on its "Import many" tab.
 * @param page - The test page.
 * @param connectorName - The catalog tile's name, e.g. `Web URL`.
 */
async function openImportTab(page: Page, connectorName: string): Promise<void> {
  await openConnectorDialog(page, connectorName);
  await page.getByRole('tab', { name: 'Import many' }).click();
}

/**
 * The connected row that reads this URL.
 * @param page - The test page.
 * @param url - The URL the source was imported with.
 */
function connectedRowFor(page: Page, url: string) {
  return page.getByTestId('connected-section').getByText(`Crawl ${url} `, { exact: false });
}

test.beforeAll(() => {
  createBootstrapAdmin();
});

test.describe.configure({ mode: 'serial' });

test('a CSV of web URLs becomes one source per row, and a re-run changes nothing', async ({ page }) => {
  await openConnectorsPage(page);

  /* ── The import tab is offered for web, and hands out a template ── */

  await openImportTab(page, 'Web URL');

  const templateDownload = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download CSV template' }).click(),
  ]);
  const templateStream = await templateDownload[0].createReadStream();
  const templateText = (await templateStream.toArray()).join('');

  expect(templateDownload[0].suggestedFilename()).toBe('web-sources-template.csv');
  expect(templateText.split('\n')[0]).toBe(WEB_HEADER);

  /* ── Five URLs across two hosts: five sources ── */

  const fiveUrls = csvUpload('five.csv', [
    ',https://docs.example.com/guide/intro,,,',
    ',https://docs.example.com/guide/setup,,,',
    ',https://docs.example.com/guide/faq,,,',
    ',https://help.example.org/start,,,',
    ',https://help.example.org/billing,,,',
  ]);

  await page.getByLabel('CSV file').setInputFiles(fiveUrls);

  await expect(page.getByTestId('import-summary')).toHaveText('5 will be added (5 rows read)');
  await expect(page.getByTestId('import-row-ok')).toHaveCount(5);

  await page.getByRole('button', { name: 'Add 5 sources' }).click();

  await expect(page.getByText('Added 5 sources.', { exact: true })).toBeVisible();

  // Every row became its own source, three of them on one host: the whole point.
  for (const url of [
    'https://docs.example.com/guide/intro',
    'https://docs.example.com/guide/setup',
    'https://docs.example.com/guide/faq',
    'https://help.example.org/start',
    'https://help.example.org/billing',
  ]) {
    await expect(connectedRowFor(page, url)).toBeVisible();
  }

  /* ── The same file again: nothing is created, and it says so ── */

  await openImportTab(page, 'Web URL');
  await page.getByLabel('CSV file').setInputFiles(fiveUrls);

  await expect(page.getByTestId('import-summary')).toHaveText('0 will be added · 5 already configured (5 rows read)');
  await expect(page.getByRole('button', { name: 'Add sources' })).toBeDisabled();

  /* ── A file with problems: the good rows still import ── */

  await page.getByLabel('CSV file').setInputFiles(csvUpload('mixed.csv', [
    ',https://new.example.com/one,,,',
    ',,true,,',
    ',https://new.example.com/two,,,abc',
    ',https://new.example.com/three,,,',
    ',https://new.example.com/three,,,',
    ',https://docs.example.com/guide/intro,,,',
    ',not-a-url,false,,',
  ]));

  await expect(page.getByTestId('import-summary'))
    .toHaveText('2 will be added · 3 not valid · 1 duplicated in the file · 1 already configured (7 rows read)');
  // Each problem is named on its own row, by the column it is in — a bad URL
  // too, though with crawl off it lands in a list no column declares.
  await expect(page.getByText('"url" is required')).toBeVisible();
  await expect(page.getByText('"max_pages" must be a number, got "abc"')).toBeVisible();
  await expect(page.getByText(/"url" is not valid/)).toBeVisible();
  // A row rejected before it has a slug still says which source it was.
  await expect(page.getByTestId('import-row-malformed').filter({ hasText: 'https://new.example.com/two' })).toHaveCount(1);

  await page.getByRole('button', { name: 'Add 2 sources' }).click();

  await expect(page.getByText('Added 2 sources.', { exact: true })).toBeVisible();

  await expect(connectedRowFor(page, 'https://new.example.com/one')).toBeVisible();
  await expect(connectedRowFor(page, 'https://new.example.com/three')).toBeVisible();
  await expect(connectedRowFor(page, 'https://new.example.com/two')).toHaveCount(0);

  /* ── A file that is not a CSV at all is refused, not crashed on ── */

  await openImportTab(page, 'Web URL');
  await page.getByLabel('CSV file').setInputFiles({
    name: 'screenshot.png',
    mimeType: 'image/png',
    // A real PNG's first bytes: the signature, then the IHDR chunk's length and type.
    buffer: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52]),
  });

  // Scoped by its text rather than by role: Next's route announcer is also an
  // alert, so `getByRole('alert')` alone matches two elements.
  await expect(page.getByText('That file is not a CSV.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add sources' })).toBeDisabled();

  /* ── Both limits are refused with the limit named ── */

  await page.getByLabel('CSV file').setInputFiles(csvUpload('too-many.csv', Array.from({ length: 1001 }, (_, index) => `,https://bulk.example/p${index},,,`)));

  await expect(page.getByText('over the 1000-row limit')).toBeVisible();

  await page.getByLabel('CSV file').setInputFiles({
    name: 'huge.csv',
    mimeType: 'text/csv',
    buffer: Buffer.alloc(2 * 1_048_576, 'a'),
  });

  await expect(page.getByText('larger than the 1 MB limit')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add sources' })).toBeDisabled();
});

test('an import that left a row out shows what went in and what did not', async ({ page }) => {
  await openConnectorsPage(page);
  await openImportTab(page, 'Web URL');
  await page.getByLabel('CSV file').setInputFiles(csvUpload('race.csv', [
    ',https://race.example/kept-1,,,',
    ',https://race.example/taken,,,',
    ',https://race.example/kept-2,,,',
  ]));

  await expect(page.getByTestId('import-summary')).toHaveText('3 will be added (3 rows read)');

  // Between the check and the confirm, the same source is added in another tab.
  const other = await page.context().newPage();
  await other.goto('/dashboard/connectors');

  await expect(other.getByRole('searchbox', { name: 'Search connectors' })).toBeVisible({ timeout: 30_000 });

  await openImportTab(other, 'Web URL');
  await other.getByLabel('CSV file').setInputFiles(csvUpload('one.csv', [',https://race.example/taken,,,']));
  await other.getByRole('button', { name: 'Add 1 source' }).click();

  await expect(other.getByText('Added 1 source.', { exact: true })).toBeVisible();

  await other.close();

  await page.getByRole('button', { name: 'Add 3 sources' }).click();

  await expect(page.getByText('Added 2 sources. 1 row was not added: it changed since the check.', { exact: false })).toBeVisible();
  // What went in reads as done, not as still to come.
  await expect(page.getByTestId('import-summary')).toHaveText('2 added · 1 already configured (3 rows read)');
  await expect(page.getByTestId('import-row-ok')).toHaveCount(2);
  await expect(page.getByTestId('import-row-ok').filter({ hasText: 'Added' })).toHaveCount(2);
  await expect(page.getByText('Will be added')).toHaveCount(0);
  await expect(page.getByTestId('import-row-already-exists')).toContainText('https://race.example/taken');
  // Nothing is left to cancel or add again: one way out, and it closes.
  await expect(page.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Add (\d+ )?sources?$/ })).toHaveCount(0);

  await page.getByRole('button', { name: 'Done' }).click();

  await expect(page.getByTestId('import-summary')).toHaveCount(0);

  for (const url of ['https://race.example/kept-1', 'https://race.example/taken', 'https://race.example/kept-2']) {
    await expect(connectedRowFor(page, url)).toBeVisible();
  }
});

test('a connector that takes no import is not offered one', async ({ page }) => {
  await openConnectorsPage(page);
  await openConnectorDialog(page, 'Strapi');

  await expect(page.getByLabel(/Strapi URL/)).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Import many' })).toHaveCount(0);
});

test('on a phone, each row\'s outcome is on screen next to its name', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openConnectorsPage(page);
  await openImportTab(page, 'Web URL');
  await page.getByLabel('CSV file').setInputFiles(csvUpload('phone.csv', [
    // One long unbroken name, as real page URLs are: it is what pushed the
    // outcome column off a phone screen.
    ',https://northwindlibrary.example/whatsonthisseasonatthemainbranchreadingroom,,,abc',
  ]));

  const problem = page.getByText('"max_pages" must be a number, got "abc"');

  await expect(problem).toBeVisible();

  const box = await problem.boundingBox();

  expect(box).not.toBeNull();
  // Inside the 390-pixel viewport, so nobody has to scroll sideways to read it.
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
