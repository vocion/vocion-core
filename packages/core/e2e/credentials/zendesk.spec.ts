/**
 * A Zendesk OAuth client, end to end against the real app: the credential form
 * asks for the three values a client credentials grant needs and masks only
 * the secret, a value that could point the server at another host is refused
 * before anything is stored, a saved client never shows its secret again, the
 * four third-party live chat fields (a Conversations API key and the webhook secret) are
 * optional with both secrets masked and never shown once saved, a
 * Zendesk source is added with no settings, Test connection answers an
 * unusable subdomain with a sentence rather than a call, and editing a saved
 * credential (on API credentials, or in a source's credential dialog) opens
 * with the stored values filled in, saves only the fields changed, keeps the
 * client secret, and clears an optional field that was emptied.
 *
 * Nothing here reaches Zendesk. A Test connection that passes needs a real
 * account, so that path is covered against a fake Zendesk in
 * `src/libs/sources/zendesk.test.ts` and the inspect route's own test.
 *
 * Self-seeding like the other credentials specs: it bootstraps its own admin
 * and workspace, and revokes the client a previous run saved, so it can be
 * run again on the same database.
 * Run with: npx playwright test --project=credentials e2e/credentials/zendesk.spec.ts
 */
import type { Locator, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { tolerateExistingUser } from '../../tests/TestUtils';

const ADMIN = {
  name: 'Zendesk Tester',
  account: 'Zendesk Credential Co',
  email: 'zendesk-creds@example.test',
  password: 'zendesk-credentials-e2e-1',
};

const CREDENTIAL_NAME = 'Zendesk Credential Co support';
const THIRD_PARTY_LIVE_CHAT_CREDENTIAL_NAME = 'Zendesk Credential Co third-party live chat';
const EDITED_CREDENTIAL_NAME = 'Zendesk Credential Co edited';

/** Fixture values only: no Zendesk account has this client. */
const CLIENT = {
  subdomain: 'acme',
  clientId: 'vocion-e2e-client',
  clientSecret: 'zd-fixture-secret-not-real-7f3a',
};

/** Fixture values only: no Zendesk account has this Conversations API key or webhook. */
const THIRD_PARTY_LIVE_CHAT = {
  appId: 'app_e2e0001',
  keyId: 'key_e2e0001',
  keySecret: 'zd-conversations-fixture-not-real-91c2',
  webhookSecret: 'zd-webhook-fixture-not-real-4d8e',
};

/** Make this spec's admin and workspace, or keep the ones an earlier run made. */
function createBootstrapAdmin(): void {
  try {
    // Through `dotenv -c` so the script sees .env.local — it is run outside the
    // Next process, which is the only thing that loads that file on its own.
    execFileSync(
      'npx',
      [
        'dotenv',
        '-c',
        '--',
        'npx',
        'tsx',
        'tests/support/create-e2e-user.ts',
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
      { stdio: ['ignore', 'inherit', 'pipe'] },
    );
  } catch (error) {
    tolerateExistingUser(error, '[zendesk credential spec]');
  }
}

/**
 * Revoke a client an earlier run of this spec saved, so "Save key" is offered again.
 * @param name - The credential's name.
 */
function revokeEarlierRunsClient(name: string): void {
  execFileSync(
    'npx',
    [
      'dotenv',
      '-c',
      '--',
      'npx',
      'tsx',
      'e2e/credentials/support/revoke-stored-credentials.ts',
      '--platform',
      'zendesk',
      '--name',
      name,
    ],
    { stdio: ['ignore', 'inherit', 'pipe'] },
  );
}

/**
 * One try at opening the create form: true once its Platform select shows.
 *
 * On a cold server the Add credential button can paint before React wires its
 * handler, so a click can land and do nothing. That is why the caller polls
 * this rather than clicking once. A click that fails outright (the button
 * re-rendered under it) counts as "not open yet" for the next poll, rather
 * than failing the test.
 * @param addButton - The Add credential button.
 * @param platformSelect - The form's Platform select.
 */
async function tryOpeningCreateForm(addButton: Locator, platformSelect: Locator): Promise<boolean> {
  if (await platformSelect.isVisible()) {
    return true;
  }
  if (await addButton.isVisible()) {
    const clicked = await addButton.click({ timeout: 2_000 }).then(() => true, () => false);
    if (!clicked) {
      return false;
    }
  }
  return platformSelect.isVisible();
}

/**
 * Open the create form with Zendesk chosen.
 * @param page - The signed-in page, already on the credentials screen.
 */
async function openZendeskForm(page: Page): Promise<void> {
  const addButton = page.getByRole('button', { name: 'Add credential' });
  const platformSelect = page.getByLabel('Platform', { exact: true });

  await expect
    .poll(() => tryOpeningCreateForm(addButton, platformSelect), { timeout: 30_000, message: 'the create form never opened' })
    .toBe(true);

  await platformSelect.selectOption('zendesk');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  createBootstrapAdmin();
  revokeEarlierRunsClient(CREDENTIAL_NAME);
  revokeEarlierRunsClient(THIRD_PARTY_LIVE_CHAT_CREDENTIAL_NAME);
  revokeEarlierRunsClient(EDITED_CREDENTIAL_NAME);
});

test.beforeEach(async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/dashboard**');
  await page.goto('/dashboard/api-tokens');

  await expect(page.getByText('API credentials', { exact: true })).toBeVisible();
});

test.describe('a Zendesk OAuth client', () => {
  test('is asked for as a subdomain, a client ID and a secret, with only the secret masked', async ({ page }) => {
    await openZendeskForm(page);

    await expect(page.getByLabel('Subdomain')).toHaveAttribute('type', 'text');
    await expect(page.getByLabel('Client ID')).toHaveAttribute('type', 'text');
    await expect(page.getByLabel('Client secret')).toHaveAttribute('type', 'password');
  });

  test('is refused when the subdomain is not one zendesk.com account, so the secret cannot be sent elsewhere', async ({ page }) => {
    await openZendeskForm(page);
    await page.getByLabel('Name').fill('Elsewhere');
    await page.getByLabel('Subdomain').fill('evil.com');
    await page.getByLabel('Client ID').fill(CLIENT.clientId);
    await page.getByLabel('Client secret').fill(CLIENT.clientSecret);
    await page.getByRole('button', { name: 'Save key' }).click();

    await expect(page.getByRole('main').getByText(/does not look like a valid Subdomain/)).toBeVisible();
    await expect(page.getByRole('row', { name: /Elsewhere/ })).toHaveCount(0);
  });

  test('is saved with its secret masked, and the secret is never shown again', async ({ page }) => {
    await openZendeskForm(page);
    await page.getByLabel('Name').fill(CREDENTIAL_NAME);
    await page.getByLabel('Subdomain').fill('https://acme.zendesk.com/');
    await page.getByLabel('Client ID').fill(CLIENT.clientId);
    await page.getByLabel('Client secret').fill(CLIENT.clientSecret);
    await page.getByRole('button', { name: 'Save key' }).click();

    const row = page.getByRole('row', { name: new RegExp(CREDENTIAL_NAME) });

    await expect(row).toContainText('Zendesk');
    await expect(row).toContainText('…7f3a');
    await expect(row).toContainText('Active');
    await expect(page.locator('body')).not.toContainText(CLIENT.clientSecret);

    await page.reload();

    await expect(page.getByRole('row', { name: new RegExp(CREDENTIAL_NAME) })).toContainText('…7f3a');
    await expect(page.locator('body')).not.toContainText(CLIENT.clientSecret);
  });
});

test.describe('a Zendesk credential for third-party live chat', () => {
  test('asks for a Conversations API key and the webhook secret as optional fields, with only the two secrets masked', async ({ page }) => {
    await openZendeskForm(page);

    await expect(page.getByLabel('Conversations API app ID')).toHaveAttribute('type', 'text');
    await expect(page.getByLabel('Conversations API key ID')).toHaveAttribute('type', 'text');
    await expect(page.getByLabel('Conversations API key secret')).toHaveAttribute('type', 'password');
    await expect(page.getByLabel('Conversations webhook secret')).toHaveAttribute('type', 'password');
  });

  test('is saved with the third-party live chat key and webhook secret, and neither secret is shown again', async ({ page }) => {
    await openZendeskForm(page);
    await page.getByLabel('Name').fill(THIRD_PARTY_LIVE_CHAT_CREDENTIAL_NAME);
    await page.getByLabel('Subdomain').fill(CLIENT.subdomain);
    await page.getByLabel('Client ID').fill(CLIENT.clientId);
    await page.getByLabel('Client secret').fill(CLIENT.clientSecret);
    await page.getByLabel('Conversations API app ID').fill(THIRD_PARTY_LIVE_CHAT.appId);
    await page.getByLabel('Conversations API key ID').fill(THIRD_PARTY_LIVE_CHAT.keyId);
    await page.getByLabel('Conversations API key secret').fill(THIRD_PARTY_LIVE_CHAT.keySecret);
    await page.getByLabel('Conversations webhook secret').fill(THIRD_PARTY_LIVE_CHAT.webhookSecret);
    // A workspace holds one Zendesk key, so after the OAuth client above this saves as a replacement, which asks first.
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: /^(Save|Replace) key$/ }).click();

    const row = page.getByRole('row', { name: new RegExp(THIRD_PARTY_LIVE_CHAT_CREDENTIAL_NAME) });

    await expect(row).toContainText('Active');

    await page.reload();

    await expect(page.getByRole('row', { name: new RegExp(THIRD_PARTY_LIVE_CHAT_CREDENTIAL_NAME) })).toContainText('Active');
    await expect(page.locator('body')).not.toContainText(THIRD_PARTY_LIVE_CHAT.keySecret);
    await expect(page.locator('body')).not.toContainText(THIRD_PARTY_LIVE_CHAT.webhookSecret);
  });

  test('is refused when the app ID could not be a Conversations app, before anything is stored', async ({ page }) => {
    await openZendeskForm(page);
    await page.getByLabel('Name').fill('Bad app id');
    await page.getByLabel('Subdomain').fill(CLIENT.subdomain);
    await page.getByLabel('Client ID').fill(CLIENT.clientId);
    await page.getByLabel('Client secret').fill(CLIENT.clientSecret);
    await page.getByLabel('Conversations API app ID').fill('app 0001/../x');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: /^(Save|Replace) key$/ }).click();

    await expect(page.getByRole('main').getByText(/does not look like a valid Conversations API app ID/)).toBeVisible();
    await expect(page.getByRole('row', { name: /Bad app id/ })).toHaveCount(0);
  });
});

test.describe('a Zendesk source', () => {
  test('is added with no settings, because the credential names the account', async ({ page }) => {
    const added = await page.request.post('/rpc/sources', { data: { kind: 'zendesk', configJson: {} } });

    expect(added.status()).toBe(200);

    const sources = await (await page.request.get('/rpc/sources')).json() as { sources: Array<{ kind: string }> };

    expect(sources.sources.some(source => source.kind === 'zendesk')).toBe(true);
  });

  test('answers Test connection for an unusable subdomain with a sentence the person can act on', async ({ page }) => {
    const tested = await page.request.post('/rpc/connectors/zendesk/inspect', {
      data: { config: {}, credentials: { ...CLIENT, subdomain: 'support.acme.com' } },
    });

    expect(tested.status()).toBe(400);
    await expect(tested.json()).resolves.toEqual({ error: expect.stringMatching(/before \.zendesk\.com.*Custom domains are not supported/) });
  });
});

/** What the source credential route reports, read here for what it stored. */
type SourceCredentialRead = {
  credentials: Record<string, string> | null;
  linkedCredentialId: string | null;
  available: Array<{ id: string; name: string }>;
};

test.describe('editing a saved Zendesk credential', () => {
  test('on API credentials opens with the stored values, adds a third-party live chat field and keeps the client secret, which Zendesk shows only once', async ({ page }) => {
    await openZendeskForm(page);
    await page.getByLabel('Name').fill(EDITED_CREDENTIAL_NAME);
    await page.getByLabel('Subdomain').fill(CLIENT.subdomain);
    await page.getByLabel('Client ID').fill(CLIENT.clientId);
    await page.getByLabel('Client secret', { exact: true }).fill(CLIENT.clientSecret);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: /^(Save|Replace) key$/ }).click();

    const row = page.getByRole('row', { name: new RegExp(EDITED_CREDENTIAL_NAME) });

    await expect(row).toContainText('Active');

    await row.getByRole('button', { name: `Edit ${EDITED_CREDENTIAL_NAME}` }).click();

    // The stored values, read through the logged reveal; the secret masked.
    await expect(page.getByLabel('Subdomain')).toHaveValue(CLIENT.subdomain);
    await expect(page.getByLabel('Client secret', { exact: true })).toHaveValue(CLIENT.clientSecret);
    await expect(page.getByLabel('Client secret', { exact: true })).toHaveAttribute('type', 'password');

    await page.getByLabel('Conversations API app ID').fill(THIRD_PARTY_LIVE_CHAT.appId);
    await page.getByRole('button', { name: 'Save changes' }).click();

    await expect(page.getByText('Credential updated', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);

    await row.getByRole('button', { name: 'Show key' }).click();

    await expect(row).toContainText(`Client secret: ${CLIENT.clientSecret}`);
    await expect(row).toContainText(`Conversations API app ID: ${THIRD_PARTY_LIVE_CHAT.appId}`);
    await expect(row).toContainText(`Subdomain: ${CLIENT.subdomain}`);
  });

  test('in a source\'s credential dialog changes only the field typed in, on the row the source names', async ({ page }) => {
    const added = await page.request.post('/rpc/sources', { data: { kind: 'zendesk', configJson: {} } });

    expect(added.status()).toBe(200);

    const sourceId = (await added.json() as { source: { id: number } }).source.id;
    const listed = await (await page.request.get('/rpc/sources')).json() as { sources: Array<{ id: number; slug: string }> };
    const slug = listed.sources.find(source => source.id === sourceId)?.slug;

    expect(slug).toBeTruthy();

    await page.goto('/dashboard/connectors');
    const sourceRow = page.locator(`[data-connection="${slug}"]`);
    await sourceRow.getByRole('button', { name: /^(Connect|Reconnect) Zendesk$/ }).click();

    await expect(page.getByText('Connect Zendesk', { exact: true })).toBeVisible();

    // The workspace's one live Zendesk credential is offered. Picked by hand:
    // on a database an earlier run used, the source still names that run's
    // revoked credential, so the dialog opens on "Add a new credential".
    const offered = page.getByRole('radio', { name: new RegExp(EDITED_CREDENTIAL_NAME) });
    await offered.check();

    await expect(offered).toBeChecked();

    await page.getByRole('button', { name: 'Edit this credential' }).click();

    // Filled in with what the previous test stored.
    await expect(page.getByLabel('Subdomain')).toHaveValue(CLIENT.subdomain);
    await expect(page.getByLabel('Conversations API app ID')).toHaveValue(THIRD_PARTY_LIVE_CHAT.appId);

    // One field changed, one optional field emptied, which clears it.
    await page.getByLabel('Conversations API key ID').fill(THIRD_PARTY_LIVE_CHAT.keyId);
    await page.getByLabel('Conversations API app ID').fill('');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect(page.getByText('Connect Zendesk', { exact: true })).toHaveCount(0);

    // What was stored: the same row, still the only live one, holding the
    // fields from before, the one just typed, and not the one emptied.
    const read = await (await page.request.get(`/rpc/sources/${sourceId}/credentials`)).json() as SourceCredentialRead;
    const editedRow = read.available.find(credential => credential.name === EDITED_CREDENTIAL_NAME);

    expect(read.available).toHaveLength(1);
    expect(read.linkedCredentialId).toBe(editedRow?.id);
    expect(read.credentials).toEqual({
      subdomain: CLIENT.subdomain,
      clientId: CLIENT.clientId,
      clientSecret: CLIENT.clientSecret,
      conversationsKeyId: THIRD_PARTY_LIVE_CHAT.keyId,
    });

    // And on screen: the credential's row under API credentials shows the
    // same thing. (A connected source offers no Connect to reopen the dialog.)
    await page.goto('/dashboard/api-tokens');
    const row = page.getByRole('row', { name: new RegExp(EDITED_CREDENTIAL_NAME) });
    await row.getByRole('button', { name: 'Show key' }).click();

    await expect(row).toContainText(`Conversations API key ID: ${THIRD_PARTY_LIVE_CHAT.keyId}`);
    await expect(row).toContainText(`Client secret: ${CLIENT.clientSecret}`);
    await expect(row).not.toContainText(THIRD_PARTY_LIVE_CHAT.appId);
  });
});
