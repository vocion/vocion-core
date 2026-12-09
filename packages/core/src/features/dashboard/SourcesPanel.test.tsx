import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render as renderBare } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import { __resetToasts, __toasts, Toaster } from '@/components/ui/toast';
import messages from '@/locales/en.json';
import { describeSyncResult, initialCredentialChoice, parseStrapiCollections, SourcesPanel } from './SourcesPanel';

/**
 * Render inside the intl provider the panel's copy reads from.
 * @param ui - What to render.
 */
function render(ui: React.ReactElement) {
  return renderBare(<NextIntlClientProvider locale="en" messages={messages}>{ui}</NextIntlClientProvider>);
}

const addConnector = vi.fn();
const revealPlatformKey = vi.fn();
vi.mock('@/libs/Orpc', () => ({
  client: {
    connect: { addConnector: (...args: unknown[]) => addConnector(...args) },
    apiTokens: { revealPlatformKey: (...args: unknown[]) => revealPlatformKey(...args) },
  },
  noStoreClient: { connect: { revealStoredCredential: vi.fn() } },
}));

beforeEach(() => {
  // The toast store outlives a test; a toast one test raised must not count
  // in the next.
  __resetToasts();
  revealPlatformKey.mockReset();
  addConnector.mockReset();
  addConnector.mockResolvedValue({ ok: true, sourceId: 1 });
});

/**
 * A connector's add box asks for its credential too (#1080): fill what Jira
 * needs so the test can get on with the settings it is about.
 */
async function fillJiraCredential() {
  await userEvent.fill(page.getByLabelText('Atlassian account email', { exact: true }), 'sam@acme.example');
  await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'jira-token-1');
}

const JIRA_CREDENTIAL = { values: { email: 'sam@acme.example', apiToken: 'jira-token-1' } };

/**
 * The Sources panel has two jobs a reviewer would notice being wrong: the
 * source-type picker has to stay usable as the connector registry grows (search
 * + a capped first page, one card per row), and picking a connector has to
 * offer the fields that connector's config schema actually requires — Strapi
 * asked for a crawl URL before LARK-235 and every submit failed validation.
 */

type ConnectorFixture = {
  slug: string;
  name: string;
  description: string;
  icon: string;
  authKind: 'none' | 'apikey' | 'oauth';
  credentialPlatform: string | null;
  syncless: boolean;
  inspectable: boolean;
};

function connector(slug: string, name: string, description: string): ConnectorFixture {
  return { slug, name, description, icon: name, authKind: 'apikey', credentialPlatform: null, syncless: false, inspectable: false };
}

const CONNECTORS: ConnectorFixture[] = [
  connector('web', 'Web', 'Crawl a site from one URL — same-origin BFS.'),
  connector('strapi', 'Strapi', 'Ingest entries from one or more Strapi CMS collections — incremental by updatedAt.'),
  connector('google-ads', 'Google Ads', 'Ingest Google Ads campaign performance by day.'),
  connector('hubspot', 'HubSpot', 'Ingest HubSpot CRM records (contacts, deals, companies).'),
];

type StrapiInspectionFixture = {
  reachable: boolean;
  authorized: boolean;
  detectedVersion: 4 | 5 | null;
  collections: string[] | null;
  enumerationNote: string | null;
  checks: { collection: string; status: string; entryCount: number | null; message: string | null }[];
  error: string | null;
};

/** The generic checklist every other inspectable connector returns. */
type ChecklistInspectionFixture = {
  reachable: boolean;
  authorized: boolean;
  checks: { key: string; label: string; ok: boolean; detail: string | null }[];
  note: string | null;
  error: string | null;
};

/** Strapi's bespoke payload is one of the two shapes the one route replies with. */
type Inspection = StrapiInspectionFixture;

/**
 * An inspect reply where the instance let us enumerate its collections.
 * @param collections
 */
function enumerated(collections: string[]): Inspection {
  return {
    reachable: true,
    authorized: true,
    detectedVersion: 5,
    collections,
    enumerationNote: null,
    checks: [],
    error: null,
  };
}

/**
 * An inspect reply from an instance that keeps its content-type list admin-only.
 * @param checks
 */
function notEnumerable(checks: Inspection['checks']): Inspection {
  return {
    reachable: checks.length > 0,
    authorized: checks.some(check => check.status === 'ok'),
    detectedVersion: checks.some(check => check.status === 'ok') ? 5 : null,
    collections: null,
    enumerationNote: 'Nothing wrong with your token — Strapi keeps the list of collections behind its admin API (403), which no API token can reach whatever its scope. Type the plural ids below instead and each one will be checked against this instance.',
    checks,
    error: null,
  };
}

/**
 * Stand in for the endpoints the panel talks to, recording what it posts.
 * @param connectors - Tiles the picker should offer.
 * @param inspections - Replies for successive /rpc/connectors/strapi/inspect calls; the last repeats.
 * @param options - `inspectRejection` makes every inspect call fail with that message, as the route does for a URL with no scheme; `storedToken` and `storedBaseUrl` are what the credential read returns; `available` is what the workspace already holds for the platform, and `linkedCredentialId` which of those the install points at.
 * @param options.inspectRejection
 */
type SourceFixture = {
  id: number;
  slug: string;
  kind: string;
  config: Record<string, unknown>;
  lastSyncedAt: string | null;
  enabled: string;
  createdAt: string;
  authKind: 'none' | 'apikey' | 'oauth';
  objectType: string | null;
  documentCount: number;
  credentialConnected: boolean;
  credentialUpdatedAt: string | null;
  credentialBroken: 'revoked' | 'expired' | 'missing' | null;
  syncless: boolean;
  inspectable: boolean;
  inspectNote: string | null;
  sync: {
    status: 'running' | 'completed' | 'failed' | 'superseded' | 'abandoned';
    startedAt: string;
    completedAt: string | null;
    error: string | null;
    counts: Record<string, number>;
  } | null;
};

/**
 * One configured source row as /rpc/sources returns it.
 * @param sync - The latest sync run to report, or null for a source never synced.
 */
function sourceRow(sync: SourceFixture['sync']): SourceFixture {
  return {
    id: 1,
    slug: 'strapi-cms',
    kind: 'strapi',
    config: { baseUrl: 'https://cms.partner.org', collections: ['events'] },
    lastSyncedAt: null,
    enabled: 'true',
    createdAt: '2026-08-01T00:00:00.000Z',
    authKind: 'apikey',
    objectType: null,
    documentCount: 0,
    credentialConnected: true,
    credentialUpdatedAt: '2026-08-01T00:00:00.000Z',
    credentialBroken: null,
    syncless: false,
    inspectable: false,
    inspectNote: null,
    sync,
  };
}

function stubSourcesApi(
  connectors: ConnectorFixture[],
  inspections: (Inspection | ChecklistInspectionFixture)[] = [],
  options: {
    inspectRejection?: string;
    sources?: SourceFixture[];
    storedToken?: string;
    /** Instance URL held in the credential, alongside its token. */
    storedBaseUrl?: string;
    /** The stored credential the install points at, when it points at one. */
    linkedCredentialId?: string;
    /** Credentials the workspace already holds for this platform. */
    available?: { id: string; name: string; keyHint: string | null; expiresAt: string | null; obtainedVia?: 'paste' | 'login' }[];
    /** The vendor-login option the credential read reports, when the connector has one. */
    connect?: Record<string, unknown>;
    /** The error a credential save answers with, when it is refused. */
    credentialRejection?: string;
    /** A credential save never reaches the server, as when the network drops. */
    credentialSaveFails?: boolean;
    /** Leave the field list out of the credential read, as a server that could not describe it does. */
    omitFields?: boolean;
  } = {},
) {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  let inspectCall = 0;
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input);
    if (url === '/rpc/sources' && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ sources: options.sources ?? [], connectors }), { status: 200 });
    }
    if (url === '/rpc/sources' && init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ source: { id: 7 } }), { status: 200 });
    }
    if (/^\/rpc\/connectors\/[\w-]+\/inspect$/.test(url) && init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      if (options.inspectRejection) {
        return new Response(JSON.stringify({ error: options.inspectRejection }), { status: 400 });
      }
      const reply = inspections[Math.min(inspectCall, inspections.length - 1)];
      inspectCall += 1;
      if (!reply) {
        return new Response(JSON.stringify({ error: 'no inspection stubbed' }), { status: 502 });
      }
      return new Response(JSON.stringify({ inspection: reply }), { status: 200 });
    }
    if (/^\/rpc\/sources\/\d+\/credentials$/.test(url) && (init?.method ?? 'GET') === 'GET') {
      posts.push({ url: `GET ${url}`, body: {} });
      const stored = options.storedToken === undefined
        ? null
        : {
            token: options.storedToken,
            ...(options.storedBaseUrl === undefined ? {} : { baseUrl: options.storedBaseUrl }),
          };
      return new Response(
        JSON.stringify({
          credentials: stored,
          available: options.available ?? [],
          linkedCredentialId: options.linkedCredentialId ?? null,
          ...(options.connect === undefined ? {} : { connect: options.connect }),
          platform: 'strapi',
          platformLabel: 'Strapi',
          helpText: 'A Strapi API token.',
          ...(options.omitFields
            ? {}
            : {
                fields: [
                  { name: 'baseUrl', label: 'Instance URL', shapeHint: 'starts with http:// or https://', secret: false },
                  { name: 'token', label: 'API token', shapeHint: 'is any non-empty token', secret: true, help: 'Settings, then API Tokens, in the Strapi admin.' },
                ],
              }),
        }),
        { status: 200 },
      );
    }
    if (/^\/rpc\/sources\/\d+\/sync$/.test(url) && init?.method === 'POST') {
      posts.push({ url, body: {} });
      return new Response(
        JSON.stringify({ result: { created: 1, updated: 0, unchanged: 0, tombstoned: 0, errors: 0, firstError: null } }),
        { status: 200 },
      );
    }
    if (/^\/rpc\/sources\/\d+$/.test(url) && (init?.method === 'PATCH' || init?.method === 'DELETE')) {
      posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ source: { id: 1 }, documentsDeleted: 0 }), { status: 200 });
    }
    if (/^\/rpc\/sources\/\d+\/credentials$/.test(url) && init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      if (options.credentialSaveFails) {
        throw new TypeError('Failed to fetch');
      }
      return options.credentialRejection === undefined
        ? new Response(JSON.stringify({ credentialId: 'cred-1' }), { status: 200 })
        : new Response(JSON.stringify({ error: options.credentialRejection }), { status: 400 });
    }
    if (/^\/rpc\/sources\/\d+\/pause$/.test(url) && init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (/^\/rpc\/sources\/\d+\/start-syncing$/.test(url) && init?.method === 'POST') {
      posts.push({ url, body: {} });
      return new Response(JSON.stringify({ firstSync: 'started' }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: `unstubbed ${init?.method ?? 'GET'} ${url}` }), { status: 500 });
  });
  vi.stubGlobal('fetch', fetchStub);
  return posts;
}

/** Open the picker, choose Strapi, and fill in the connection details. */
async function openStrapiForm() {
  await openPicker();
  await page.getByRole('button', { name: 'Connect Strapi' }).click();

  await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');
  await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');
}

/**
 * Open a connection's Manage panel (the row itself opens it) and press one of
 * its actions — Change settings, Sync now, Test connection.
 * @param name - The action.
 */
async function openManageAction(name: string) {
  await expect.element(page.getByTestId('connected-section')).toBeVisible();

  const toggle = page.getByTestId('connected-section').element().querySelector('button[aria-expanded]') as HTMLButtonElement;
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    toggle.click();
  }
  await page.getByTestId('manage-panel').getByRole('button', { name }).click();
}

/** Open the catalog of every connector, wherever the page has folded it. */
async function openPicker() {
  await expect.element(page.getByRole('searchbox', { name: 'Search connectors' })).toBeVisible();

  const browse = page.getByRole('button', { name: 'Browse all connectors' });
  if (browse.query()) {
    await browse.click();
  }
}

/**
 * Render the panel inside the intl provider its locale-aware links need.
 * Only tests that render a configured source row reach one.
 */
function renderPanel() {
  return render(<SourcesPanel />);
}

describe('parseStrapiCollections', () => {
  it('splits on commas and newlines and drops blanks', () => {
    expect(parseStrapiCollections('events, venues')).toEqual(['events', 'venues']);
    expect(parseStrapiCollections('events\nvenues\n')).toEqual(['events', 'venues']);
    expect(parseStrapiCollections('events,,  ,venues,')).toEqual(['events', 'venues']);
  });

  it('is empty for an empty or whitespace-only list', () => {
    expect(parseStrapiCollections('')).toEqual([]);
    expect(parseStrapiCollections('  \n ')).toEqual([]);
  });
});

describe('connector picker', () => {
  it('narrows the list as you type', async () => {
    stubSourcesApi(CONNECTORS);
    render(<SourcesPanel />);
    await openPicker();

    await expect.element(page.getByRole('button', { name: 'Connect HubSpot' })).toBeVisible();

    await userEvent.fill(page.getByRole('searchbox', { name: 'Search connectors' }), 'strapi');

    await expect.element(page.getByRole('button', { name: 'Connect Strapi' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Connect HubSpot' })).not.toBeInTheDocument();
  });

  it('tells the operator when nothing matches instead of showing an empty list', async () => {
    stubSourcesApi(CONNECTORS);
    render(<SourcesPanel />);
    await openPicker();

    await userEvent.fill(page.getByRole('searchbox', { name: 'Search connectors' }), 'salesforce');

    await expect.element(page.getByText(/No connector matches/)).toBeVisible();
  });
});

describe('add Strapi source', () => {
  it('says what is needed before collections can be loaded', async () => {
    stubSourcesApi(CONNECTORS, [notEnumerable([])]);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    await expect.element(page.getByText(/fill in the instance URL and an API token/)).toBeVisible();
    await expect.element(page.getByText('Add the instance URL and an API token above and the collections load themselves.')).toBeVisible();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');
    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');

    await expect.element(page.getByText(/Reading this instance|Ready — reading this instance/)).toBeVisible();
  });

  it('loads the collections on its own once the URL and the token are both filled', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events', 'venues'])]);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');
    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');

    // No click on Load collections — pasting both halves is the whole instruction.
    await expect.element(page.getByRole('checkbox', { name: /events/ })).toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: /venues/ })).toBeVisible();

    const inspects = posts.filter(post => post.url === '/rpc/connectors/strapi/inspect');

    expect(inspects.length).toBe(1);
  });

  it('leaves the load button clickable while a read is in flight, so it acts as a refresh', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await expect.element(page.getByRole('checkbox', { name: /events/ })).toBeVisible();

    const reload = page.getByRole('button', { name: 'Reload collections' });

    await expect.element(reload).toBeEnabled();

    await reload.click();

    await expect.element(page.getByRole('checkbox', { name: /events/ })).toBeVisible();
  });

  it('shows a rejected URL in the footer, beside the buttons, so it is visible without scrolling', async () => {
    stubSourcesApi(CONNECTORS, [], { inspectRejection: 'The base URL must start with http:// or https://' });
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'cms.partner.org');
    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');

    const alert = page.getByRole('alert');

    await expect.element(alert).toHaveTextContent('The base URL must start with http:// or https://');

    // The alert has to live in the pinned footer next to Cancel, not in the
    // scrolling field list where a long form can push it out of sight.
    const footer = alert.element().parentElement;

    expect(footer?.querySelector('button')?.textContent).toContain('Cancel');
  });

  it('shows the API token in the clear when the eye is clicked, and hides it again', async () => {
    stubSourcesApi(CONNECTORS, [notEnumerable([])]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await expect.element(page.getByLabelText(/API token/)).toHaveAttribute('type', 'password');

    await page.getByRole('button', { name: 'Show token' }).click();

    await expect.element(page.getByLabelText(/API token/)).toHaveAttribute('type', 'text');

    await page.getByRole('button', { name: 'Hide token' }).click();

    await expect.element(page.getByLabelText(/API token/)).toHaveAttribute('type', 'password');
  });

  it('puts each collection\'s entry count on its own row in the list', async () => {
    stubSourcesApi(CONNECTORS, [{
      ...enumerated(['events', 'venues']),
      checks: [
        { collection: 'events', status: 'ok', entryCount: 855, message: null },
        { collection: 'venues', status: 'ok', entryCount: 1, message: null },
      ],
    }]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await page.getByRole('button', { name: 'Load collections' }).click();

    // The count rides the checkbox's own label, so the row reads as one thing.
    await expect.element(page.getByRole('checkbox', { name: /events.*855 entries/ })).toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: /venues.*1 entry/ })).toBeVisible();
  });

  it('lists the instance\'s collections to tick when the instance can be enumerated', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events', 'venues'])]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByText('Connected — Strapi v5, token accepted.')).toBeVisible();
    await expect.element(page.getByText(/2 collections on this instance/)).toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: 'events' })).toBeVisible();
  });

  it('posts only the ticked collections, then stores the token against the new source, and only then starts its first sync', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events', 'venues', 'organizers'])]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByRole('checkbox', { name: 'events' })).toBeVisible();

    await page.getByRole('checkbox', { name: 'events' }).click();
    await page.getByRole('checkbox', { name: 'organizers' }).click();
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources')).toHaveLength(1));

    const create = posts.find(post => post.url === '/rpc/sources')!;

    // No `baseUrl` in the config: a Strapi token only works against the
    // instance that issued it, so the URL is part of the credential.
    expect(create.body).toEqual({
      kind: 'strapi',
      configJson: {
        collections: ['events', 'organizers'],
        populate: '*',
        pageSize: 100,
      },
      startSyncing: false,
    });

    const credential = posts.find(post => post.url === '/rpc/sources/7/credentials')!;

    expect(credential.body).toEqual({
      credentials: { baseUrl: 'https://cms.partner.org', token: 'tok-123' },
    });

    // Started after the token, so the first sync never runs without it.
    await vi.waitFor(() => expect(posts.map(post => post.url)).toContain('/rpc/sources/7/start-syncing'));

    expect(posts.map(post => post.url).indexOf('/rpc/sources/7/start-syncing')).toBeGreaterThan(posts.indexOf(credential));
  });

  it('takes a new source back when its token is refused, so trying again makes one source, and starts no sync', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], { credentialRejection: 'That token does not work against this instance' });
    render(<SourcesPanel />);
    await openStrapiForm();
    await page.getByRole('button', { name: 'Load collections' }).click();
    await page.getByRole('checkbox', { name: 'events' }).click();
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await expect.element(page.getByText('That token does not work against this instance')).toBeVisible();

    const urls = posts.map(post => post.url);

    expect(urls).toContain('/rpc/sources/7');
    expect(urls).not.toContain('/rpc/sources/7/start-syncing');
  });

  it('keeps the typed list and reports on each name when the instance cannot be enumerated', async () => {
    stubSourcesApi(CONNECTORS, [
      notEnumerable([]),
      notEnumerable([
        { collection: 'events', status: 'ok', entryCount: 855, message: null },
        { collection: 'venue', status: 'not-found', entryCount: null, message: 'No such collection on this instance.' },
      ]),
    ]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByText(/keeps the list of collections behind its admin API/)).toBeVisible();

    await userEvent.fill(page.getByLabelText('Collections'), 'events, venue');
    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByText(/events.*855 entries/)).toBeVisible();
    await expect.element(page.getByText('venueNo such collection')).toBeVisible();
  });

  it('names what is still missing, in the order the form is filled', async () => {
    stubSourcesApi(CONNECTORS, [notEnumerable([])]);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    await expect.element(page.getByText('Still needed: the Strapi instance URL')).toBeVisible();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');

    await expect.element(page.getByText('Still needed: an API token')).toBeVisible();

    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');

    // The one that was never obvious: a collection has to be chosen.
    await expect.element(page.getByText(/Still needed: at least one collection/)).toBeVisible();

    await userEvent.fill(page.getByLabelText('Collections'), 'events');

    await expect.element(page.getByText(/Still needed/)).not.toBeInTheDocument();
  });

  it('puts the same reason on the disabled button as a hover tooltip', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await expect.element(page.getByRole('checkbox', { name: /events/ })).toBeVisible();

    // A disabled button swallows hover, so the tooltip has to sit on its wrapper.
    const wrapper = page.getByRole('button', { name: 'Connect', exact: true }).last().element().parentElement;

    expect(wrapper?.getAttribute('title')).toContain('at least one collection');

    await page.getByRole('checkbox', { name: /events/ }).click();

    expect(wrapper?.getAttribute('title')).toBeNull();
  });

  it('refuses to add a collection the instance could not read, and says which one', async () => {
    const posts = stubSourcesApi(CONNECTORS, [
      notEnumerable([
        { collection: 'events', status: 'ok', entryCount: 855, message: null },
        { collection: 'venue', status: 'not-found', entryCount: null, message: 'No such collection on this instance.' },
      ]),
    ]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await userEvent.fill(page.getByLabelText('Collections'), 'events, venue');
    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByText('venueNo such collection')).toBeVisible();

    const submit = page.getByRole('button', { name: 'Connect', exact: true }).last();

    await expect.element(submit).toBeDisabled();
    await expect.element(page.getByText(/Still needed: a fix for venue \(no such collection\)/)).toBeVisible();

    // Dropping the bad name is enough — the good one still checks out.
    await userEvent.fill(page.getByLabelText('Collections'), 'events');

    await expect.element(submit).toBeEnabled();

    await submit.click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources')).toHaveLength(1));

    const created = posts.find(post => post.url === '/rpc/sources')!;

    expect((created.body.configJson as { collections: string[] }).collections).toEqual(['events']);
  });

  it('lists a collection the instance rejected but will not let it be ticked', async () => {
    stubSourcesApi(CONNECTORS, [
      {
        ...enumerated(['events', 'venues']),
        checks: [
          { collection: 'events', status: 'ok', entryCount: 855, message: null },
          { collection: 'venues', status: 'forbidden', entryCount: null, message: 'The token has no read permission for this collection.' },
        ],
      },
    ]);
    render(<SourcesPanel />);
    await openStrapiForm();

    // Still listed — hiding it would leave "where is my collection?" unanswered.
    await expect.element(page.getByRole('checkbox', { name: /venues/ })).toBeVisible();
    await expect.element(page.getByText('venuesNo read permission')).toBeVisible();
    await expect.element(page.getByRole('checkbox', { name: /venues/ })).toBeDisabled();
    await expect.element(page.getByRole('checkbox', { name: /events/ })).toBeEnabled();
  });

  it('still submits typed collections that have never been checked', async () => {
    stubSourcesApi(CONNECTORS, [notEnumerable([])]);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');
    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');
    await userEvent.fill(page.getByLabelText('Collections'), 'events');

    await expect.element(page.getByRole('button', { name: 'Connect', exact: true }).last()).toBeEnabled();
  });

  it('keeps submit disabled until the URL, the token and a collection are all given', async () => {
    stubSourcesApi(CONNECTORS, [notEnumerable([])]);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    const submit = page.getByRole('button', { name: 'Connect', exact: true }).last();

    await expect.element(submit).toBeDisabled();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');

    await expect.element(submit).toBeDisabled();

    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');

    await expect.element(submit).toBeDisabled();

    await userEvent.fill(page.getByLabelText('Collections'), 'events');

    await expect.element(submit).toBeEnabled();
  });

  it('cannot load collections before both the URL and the token are given', async () => {
    stubSourcesApi(CONNECTORS, [notEnumerable([])]);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Strapi/ }).click();

    await expect.element(page.getByRole('button', { name: 'Load collections' })).toBeDisabled();

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.partner.org');
    await userEvent.fill(page.getByLabelText(/API token/), 'tok-123');

    await expect.element(page.getByRole('button', { name: 'Load collections' })).toBeEnabled();
  });

  it('warns in place, not as a failure, when the instance is reachable but the token is unproven', async () => {
    const unproven = {
      ...notEnumerable([{ collection: 'events', status: 'ok', entryCount: 855, message: null }]),
      authorized: false,
      error: 'These collections are readable without a credential, so the token could not be confirmed here. The sync still sends it.',
    };
    stubSourcesApi(CONNECTORS, [unproven]);
    render(<SourcesPanel />);
    await openStrapiForm();

    await userEvent.fill(page.getByLabelText('Collections'), 'events');
    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByText(/could not be confirmed here/)).toBeVisible();
    // Reachable, so submit is still allowed — the operator decides.
    await expect.element(page.getByRole('button', { name: 'Connect', exact: true }).last()).toBeEnabled();
  });

  it('surfaces an unreachable instance instead of closing the dialog', async () => {
    stubSourcesApi(CONNECTORS, []);
    render(<SourcesPanel />);
    await openStrapiForm();

    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByText('no inspection stubbed')).toBeVisible();
  });

  it('surfaces the create error and does not store a token when the source is rejected', async () => {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url === '/rpc/sources' && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ sources: [], connectors: CONNECTORS }), { status: 200 });
      }
      if (url === '/rpc/connectors/strapi/inspect') {
        return new Response(JSON.stringify({ inspection: enumerated(['events']) }), { status: 200 });
      }
      posts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ error: 'Unreachable host' }), { status: 400 });
    }));
    render(<SourcesPanel />);
    await openStrapiForm();

    await page.getByRole('button', { name: 'Load collections' }).click();

    await expect.element(page.getByRole('checkbox', { name: 'events' })).toBeVisible();

    await page.getByRole('checkbox', { name: 'events' }).click();
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await expect.element(page.getByText('Unreachable host')).toBeVisible();
    expect(posts.filter(post => post.url.endsWith('/credentials'))).toEqual([]);
  });

  it('still offers the crawl form for the web connector', async () => {
    const posts = stubSourcesApi(CONNECTORS);
    render(<SourcesPanel />);
    await openPicker();
    await page.getByRole('button', { name: /Web/ }).click();

    await userEvent.fill(page.getByLabelText('URL'), 'https://example.com/docs');
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await vi.waitFor(() => expect(posts).toHaveLength(1));

    expect(posts[0]!.body).toEqual({
      kind: 'web',
      configJson: { crawl: { startUrl: 'https://example.com/docs', maxDepth: 1, maxPages: 20 } },
      startSyncing: true,
    });
  });
});

describe('describeSyncResult', () => {
  it('names the reason when documents could not be saved', () => {
    const outcome = describeSyncResult({
      created: 0,
      updated: 0,
      unchanged: 0,
      tombstoned: 0,
      errors: 43,
      firstError: 'OPENAI_API_KEY is not set — embeddings require an OpenAI key.',
    });

    expect(outcome.hadErrors).toBe(true);
    expect(outcome.message).toContain('43 document(s) it could not save');
    expect(outcome.message).toContain('OPENAI_API_KEY is not set');
  });

  it('reports a partial run as errors, not as a success', () => {
    const outcome = describeSyncResult({
      created: 5,
      updated: 0,
      unchanged: 0,
      tombstoned: 0,
      errors: 2,
      firstError: 'rate limited',
    });

    expect(outcome.hadErrors).toBe(true);
    expect(outcome.message).toContain('2 document(s) it could not save');
    expect(outcome.message).toContain('5 saved');
  });

  it('sums the counts into one sentence for a clean run', () => {
    const outcome = describeSyncResult({
      created: 3,
      updated: 1,
      unchanged: 9,
      tombstoned: 2,
      errors: 0,
      firstError: null,
    });

    expect(outcome.hadErrors).toBe(false);
    expect(outcome.message).toBe('Sync finished: 3 added, 1 updated, 9 unchanged, 2 removed.');
  });

  it('says so plainly when a clean run changed nothing', () => {
    const outcome = describeSyncResult({
      created: 0,
      updated: 0,
      unchanged: 0,
      tombstoned: 0,
      errors: 0,
      firstError: null,
    });

    expect(outcome).toEqual({ message: 'Sync finished: nothing changed.', hadErrors: false });
  });

  it('does not claim success when the server said nothing at all', () => {
    expect(describeSyncResult(undefined).hadErrors).toBe(true);
  });
});

describe('a sync started somewhere else', () => {
  it('shows the source as syncing and blocks Sync now, with the 409 wording on hover', async () => {
    stubSourcesApi(CONNECTORS, [], {
      sources: [sourceRow({
        status: 'running',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        completedAt: null,
        error: null,
        counts: {},
      })],
    });
    renderPanel();

    await expect.element(page.getByTestId('connected-section').getByText(/Syncing now/)).toBeVisible();

    await page.getByRole('button', { name: /^Strapi/ }).click();

    await expect.element(page.getByTestId('manage-panel').getByRole('button', { name: 'Syncing now' })).toBeDisabled();
  });

  it('keeps a failed run visible after a reload, with its reason', async () => {
    stubSourcesApi(CONNECTORS, [], {
      sources: [sourceRow({
        status: 'failed',
        startedAt: '2026-08-31T18:52:00.000Z',
        completedAt: '2026-08-31T18:53:00.000Z',
        error: 'all 43 document(s) failed, so nothing was saved. First failure: OPENAI_API_KEY is not set',
        counts: { errors: 43 },
      })],
    });
    renderPanel();

    await expect.element(page.getByText('Needs attention: last sync failed')).toBeVisible();
    // The vendor's own words wait in Details, one move away.
    await expect.element(page.getByText(/OPENAI_API_KEY is not set/)).not.toBeInTheDocument();

    await page.getByRole('button', { name: /^Strapi/ }).click();
    await page.getByText('Details').click();

    await expect.element(page.getByText(/OPENAI_API_KEY is not set/)).toBeVisible();
  });

  it('says a run that never finished can be taken over', async () => {
    stubSourcesApi(CONNECTORS, [], {
      sources: [sourceRow({
        status: 'abandoned',
        startedAt: '2026-08-31T10:00:00.000Z',
        completedAt: null,
        error: null,
        counts: {},
      })],
    });
    renderPanel();

    await expect.element(page.getByText('Needs attention: a sync stopped partway')).toBeVisible();
    // Takeover is allowed, so the fix must not be stuck disabled.
    await expect.element(page.getByRole('button', { name: 'Try again Strapi' })).toBeEnabled();
  });

  it('flags a finished run that dropped documents', async () => {
    stubSourcesApi(CONNECTORS, [], {
      sources: [sourceRow({
        status: 'completed',
        startedAt: '2026-08-31T18:52:00.000Z',
        completedAt: '2026-08-31T18:53:00.000Z',
        error: null,
        counts: { created: 10, errors: 2 },
      })],
    });
    renderPanel();

    await expect.element(page.getByText('Needs attention: some items couldn\'t be saved')).toBeVisible();
  });
});

describe('editing and deleting a source', () => {
  it('opens the same form prefilled, and PATCHes instead of creating', async () => {
    const posts = stubSourcesApi(CONNECTORS, [], { sources: [sourceRow(null)] });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByText('Strapi settings')).toBeVisible();
    await expect.element(page.getByLabelText(/Strapi URL/)).toHaveValue('https://cms.partner.org');
    await expect.element(page.getByLabelText('Collections')).toHaveValue('events');

    // A stored token counts as present, so nothing is "still needed".
    await expect.element(page.getByText(/Still needed/)).not.toBeInTheDocument();

    await userEvent.fill(page.getByLabelText('Collections'), 'events, venues');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1')).toHaveLength(1));

    const patch = posts.find(post => post.url === '/rpc/sources/1')!;

    expect((patch.body.configJson as { collections: string[] }).collections).toEqual(['events', 'venues']);
    // No new source, and no credential write when the token field was left alone.
    expect(posts.filter(post => post.url === '/rpc/sources')).toHaveLength(0);
    // The GET that loads the stored token is recorded as "GET …", so this is
    // the write specifically.
    expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(0);

    // New settings, new picture: a fresh run starts on its own.
    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/sync')).toHaveLength(1));
  });

  it('warns before saving that the edit restarts the sync', async () => {
    stubSourcesApi(CONNECTORS, [], { sources: [sourceRow(null)] });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByText(/Saving restarts this connector's sync/)).toBeVisible();
  });

  it('says a run stopped because the settings changed', async () => {
    stubSourcesApi(CONNECTORS, [], {
      sources: [sourceRow({
        status: 'superseded',
        startedAt: '2026-08-31T18:52:00.000Z',
        completedAt: '2026-08-31T18:53:00.000Z',
        error: 'This sync stopped because the source\'s settings changed.',
        counts: {},
      })],
    });
    renderPanel();

    await page.getByRole('button', { name: /^Strapi/ }).click();
    await page.getByText('Details').click();

    await expect.element(page.getByText(/stopped because the source's settings changed/)).toBeVisible();
  });

  it('writes a new token only when one is typed', async () => {
    const posts = stubSourcesApi(CONNECTORS, [], { sources: [sourceRow(null)] });
    renderPanel();

    await openManageAction('Change settings');
    await userEvent.fill(page.getByLabelText(/API token/), 'fresh-token');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));
  });

  it('disconnects at once with Undo, and deletes only once Undo has lapsed', async () => {
    const posts = stubSourcesApi(CONNECTORS, [], { sources: [sourceRow(null)] });
    render(
      <>
        <SourcesPanel />
        <Toaster />
      </>,
    );
    const disconnect = async () => {
      await page.getByRole('button', { name: 'More for Strapi' }).click();
      await page.getByRole('menuitem', { name: 'Disconnect' }).click();
    };

    await disconnect();

    await expect.element(page.getByTestId('connected-section')).not.toBeInTheDocument();

    await page.getByRole('button', { name: 'Undo' }).click();

    await expect.element(page.getByTestId('connected-section')).toBeVisible();
    expect(posts.filter(post => post.url === '/rpc/sources/1')).toHaveLength(0);

    await disconnect();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1')).toHaveLength(1), { timeout: 12_000 });
  }, 20_000);

  it('pauses and resumes from the menu', async () => {
    const posts = stubSourcesApi(CONNECTORS, [], { sources: [sourceRow(null)] });
    renderPanel();

    await page.getByRole('button', { name: 'More for Strapi' }).click();
    await page.getByRole('menuitem', { name: 'Pause' }).click();

    await vi.waitFor(() => expect(posts.find(post => post.url === '/rpc/sources/1/pause')?.body).toEqual({ paused: true }));
  });

  it('offers Connect only while nothing is stored', async () => {
    const unconnected = { ...sourceRow(null), credentialConnected: false };
    stubSourcesApi(CONNECTORS, [], { sources: [unconnected] });
    renderPanel();

    await expect.element(page.getByRole('button', { name: 'Connect Strapi', exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Reconnect Strapi' })).not.toBeInTheDocument();
  });
});

describe('the stored token on an edit', () => {
  it('loads it into the field instead of showing an empty box', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [sourceRow(null)],
      storedToken: 'stored-tok-123',
    });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('stored-tok-123');
  });

  it('writes no new credential when the loaded credential is left alone', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [sourceRow(null)],
      storedToken: 'stored-tok-123',
      storedBaseUrl: 'https://cms.partner.org',
      linkedCredentialId: 'cred_a',
    });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('stored-tok-123');

    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1')).toHaveLength(1));

    expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(0);
  });

  it('writes one when the loaded token is replaced', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [sourceRow(null)],
      storedToken: 'stored-tok-123',
    });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('stored-tok-123');

    await userEvent.fill(page.getByLabelText(/API token/), 'replacement-tok');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));
  });

  it('rotates the credential the install points at instead of adding another', async () => {
    // The row id has to survive: every install pointing at this credential
    // resolves through that id, so storing a second row would leave them all
    // on the old key and pile up a Strapi credential per edit.
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [sourceRow(null)],
      storedToken: 'stored-tok-123',
      storedBaseUrl: 'https://cms.partner.org',
      linkedCredentialId: 'cred_a',
    });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('stored-tok-123');

    await userEvent.fill(page.getByLabelText(/API token/), 'replacement-tok');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    const credential = posts.find(post => post.url === '/rpc/sources/1/credentials')!;

    expect(credential.body).toEqual({
      apiTokenId: 'cred_a',
      credentials: { baseUrl: 'https://cms.partner.org', token: 'replacement-tok' },
    });
  });

  it('writes the credential when the instance URL changes and the token does not', async () => {
    // The URL is half of the same credential — a token that moved instance is
    // a new credential even if the secret is unchanged.
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [sourceRow(null)],
      storedToken: 'stored-tok-123',
      storedBaseUrl: 'https://cms.partner.org',
      linkedCredentialId: 'cred_a',
    });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('stored-tok-123');

    await userEvent.fill(page.getByLabelText(/Strapi URL/), 'https://cms.moved.example');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    const credential = posts.find(post => post.url === '/rpc/sources/1/credentials')!;

    expect(credential.body).toMatchObject({
      credentials: { baseUrl: 'https://cms.moved.example' },
    });
  });

  it('says so rather than showing an empty field when the stored token cannot be read', async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url === '/rpc/sources' && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ sources: [sourceRow(null)], connectors: CONNECTORS }), { status: 200 });
      }
      if (/^\/rpc\/sources\/\d+\/credentials$/.test(url)) {
        return new Response(
          JSON.stringify({ error: 'The stored credential could not be decrypted with the current vault key.' }),
          { status: 500 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchStub);
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByRole('alert')).toHaveTextContent(/could not be decrypted/);
  });
});

describe('connecting a connector to a stored credential', () => {
  /** A source with no credential yet, so the row offers Connect. */
  function unconnectedSource(): SourceFixture {
    return { ...sourceRow(null), credentialConnected: false };
  }

  it('offers the credentials the workspace already holds', async () => {
    // The point of the ticket: a key typed once under API credentials is
    // offered here rather than asked for a second time.
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [unconnectedSource()],
      available: [{ id: 'cred_a', name: 'Strapi — prod', keyHint: '…aaaa', expiresAt: null }],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();

    await expect.element(page.getByText('Strapi — prod')).toBeVisible();
    await expect.element(page.getByText('…aaaa')).toBeVisible();
  });

  it('links the picked credential without pasting anything', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [unconnectedSource()],
      available: [{ id: 'cred_a', name: 'Strapi — prod', keyHint: '…aaaa', expiresAt: null }],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Use this credential' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    const post = posts.find(post => post.url === '/rpc/sources/1/credentials')!;

    expect(post.body).toEqual({ apiTokenId: 'cred_a' });
  });

  it('stores a supplied credential under a name, so the next connector can reuse it', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [unconnectedSource()],
      available: [{ id: 'cred_a', name: 'Strapi — prod', keyHint: '…aaaa', expiresAt: null }],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('radio', { name: 'Add a new credential' }).click();

    await userEvent.fill(page.getByLabelText('Credential name'), 'Strapi — staging');
    await userEvent.fill(page.getByLabelText('Instance URL'), 'https://cms.staging.example');
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'staging-token');
    await page.getByRole('button', { name: 'Save credential' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    const post = posts.find(post => post.url === '/rpc/sources/1/credentials')!;

    expect(post.body).toEqual({
      credentials: { baseUrl: 'https://cms.staging.example', token: 'staging-token' },
      credentialName: 'Strapi — staging',
    });
  });

  it('leaves a non-secret field readable while it is typed', async () => {
    // Masking an instance URL only makes a typo harder to see.
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [unconnectedSource()],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();

    await expect.element(page.getByLabelText('Instance URL')).toHaveAttribute('type', 'text');
    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveAttribute('type', 'password');
  });
});

/** Two stored Strapi credentials the dialog can pick between. */
const TWO_STORED = [
  { id: 'cred_a', name: 'Strapi — prod', keyHint: '…aaaa', expiresAt: null, obtainedVia: 'paste' as const },
  { id: 'cred_b', name: 'Strapi — staging', keyHint: '…bbbb', expiresAt: null, obtainedVia: 'paste' as const },
];

/** What the logged reveal answers for `cred_a`, the credential the dialog opens on. */
const PROD_VALUES = { baseUrl: 'https://cms.example.com', token: 'prod-token-aaaa' };

/**
 * A promise held open until the test answers it, for a reveal whose timing the
 * test controls.
 */
function heldAnswer(): { promise: Promise<unknown>; answer: (value: unknown) => void } {
  let answer: (value: unknown) => void = () => {};
  const promise = new Promise((resolve) => {
    answer = resolve;
  });
  return { promise, answer };
}

/**
 * Open the connect dialog on `cred_a` and click Edit this credential.
 * @param options - Extra stub options.
 * @param options.omitFields - Serve no field list, as a server that could not describe it.
 */
async function openEdit(options: { omitFields?: boolean } = {}) {
  const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
    sources: [{ ...sourceRow(null), credentialConnected: false }],
    available: TWO_STORED,
    ...options,
  });
  renderPanel();
  await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
  await page.getByRole('button', { name: 'Edit this credential' }).click();
  return posts;
}

/**
 * The body of the one credential save the dialog made.
 * @param posts - What the stub recorded.
 */
async function savedBody(posts: { url: string; body: Record<string, unknown> }[]) {
  await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));
  return posts.find(post => post.url === '/rpc/sources/1/credentials')?.body;
}

describe('editing the picked credential in the connect dialog', () => {
  it('opens the edit with the stored values filled in, read through the logged reveal, secrets masked', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    await openEdit();

    expect(revealPlatformKey).toHaveBeenCalledWith({ tokenId: 'cred_a' });
    await expect.element(page.getByLabelText('Instance URL')).toHaveValue('https://cms.example.com');
    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveValue('prod-token-aaaa');
    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveAttribute('type', 'password');

    // Strapi has no optional field, so there is nothing to say about clearing one.
    await expect.element(page.getByText('These are the stored values. Change what you need.', { exact: true })).toBeVisible();
    // The field's own help, the same as the API credentials screen shows.
    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveAccessibleDescription('Settings, then API Tokens, in the Strapi admin.');

    await page.getByRole('button', { name: 'Show API token' }).click();

    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveAttribute('type', 'text');
  });

  it('sends only the field that changed, and says the save also connects', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    const posts = await openEdit();

    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'rotated-token');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect(savedBody(posts)).resolves.toEqual({ apiTokenId: 'cred_a', credentials: { token: 'rotated-token' } });
  });

  it('sends an emptied field as empty, which is how the server knows to clear it', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    const posts = await openEdit();

    await userEvent.fill(page.getByLabelText('Instance URL'), '');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect(savedBody(posts)).resolves.toEqual({ apiTokenId: 'cred_a', credentials: { baseUrl: '' } });
  });

  it('links without editing when a field was changed and put back as it was', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    const posts = await openEdit();

    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'something-else');
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'prod-token-aaaa');
    await page.getByRole('button', { name: 'Use this credential' }).click();

    await expect(savedBody(posts)).resolves.toEqual({ apiTokenId: 'cred_a' });
  });

  it('Cancel edit closes the form, drops what was changed in it, and hands focus back to Edit', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    const posts = await openEdit();

    // The button that opened the edit is gone, so the first field takes focus.
    await expect.element(page.getByLabelText('Instance URL')).toHaveFocus();

    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'not-meant');
    await page.getByRole('button', { name: 'Cancel edit' }).click();

    await expect.element(page.getByRole('button', { name: 'Edit this credential' })).toHaveFocus();

    // Opened again, it starts from what is stored, not from what was abandoned.
    await page.getByRole('button', { name: 'Edit this credential' }).click();

    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveValue('prod-token-aaaa');

    await page.getByRole('button', { name: 'Use this credential' }).click();

    await expect(savedBody(posts)).resolves.toEqual({ apiTokenId: 'cred_a' });
  });

  it('says why and offers no fields when the stored values cannot be read', async () => {
    // Without the stored values the form cannot tell a change from a clear,
    // so it must not offer inputs that would send one.
    revealPlatformKey.mockResolvedValue({ status: 'not-found' });
    await openEdit();

    await expect.element(page.getByRole('alert')).toHaveTextContent('This credential no longer exists. Reload the page.');
    // That sentence has its own next step: a retry would get the same answer.
    await expect.element(page.getByRole('alert')).not.toHaveTextContent('Cancel the edit, then open it again to retry.');
    expect(page.getByLabelText('API token', { exact: true }).elements()).toHaveLength(0);
    // Save stays enabled here (the picked credential can still be linked
    // as it is), and only a refused save moves focus to it.
    await expect.element(page.getByRole('button', { name: 'Use this credential' })).toBeEnabled();
    await expect.element(page.getByRole('button', { name: 'Use this credential' })).not.toHaveFocus();
    // The Edit button that had focus is gone and no field came: Cancel edit,
    // the one way out, holds focus rather than the page.
    await expect.element(page.getByRole('button', { name: 'Cancel edit' })).toHaveFocus();
  });

  it('offers a retry in the dialog when the stored values could not be read for no stated reason', async () => {
    revealPlatformKey.mockRejectedValue(new TypeError('Failed to fetch'));
    await openEdit();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not read that key.');
    await expect.element(page.getByRole('alert')).toHaveTextContent('Cancel the edit, then open it again to retry.');
  });

  it('shows why the server refused the edit and puts focus back on Save', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
      credentialRejection: 'Enter the API token.',
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Edit this credential' }).click();
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), '');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Enter the API token.');
    await expect.element(page.getByRole('button', { name: 'Save changes and connect' })).toHaveFocus();

    // The refusal named the edit; once the edit is dropped, so is the refusal.
    await page.getByRole('button', { name: 'Cancel edit' }).click();

    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  it('drops the error of an edit save that never reached the server once the edit is cancelled', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
      credentialSaveFails: true,
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Edit this credential' }).click();
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'prod-token-cccc');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Failed to fetch');

    // The failed save carried the edit, the same as a refused one: dropping
    // the edit drops its error.
    await page.getByRole('button', { name: 'Cancel edit' }).click();

    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  it('drops a refused save\'s sentence when another credential is picked', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
      credentialRejection: 'Enter the API token.',
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Edit this credential' }).click();
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), '');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Enter the API token.');

    await page.getByRole('radio', { name: /Strapi — staging/ }).click();

    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps focus on Show values while the values load', async () => {
    let answer: (value: unknown) => void = () => {};
    revealPlatformKey.mockReturnValueOnce(new Promise((resolve) => {
      answer = resolve;
    }));
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Show values' }).click();

    // A disabled button would drop the keyboard user's focus to the page.
    const busy = page.getByRole('button', { name: 'Showing values…' });

    await expect.element(busy).toHaveAttribute('aria-disabled', 'true');
    await expect.element(busy).toHaveFocus();

    // A second click while the first is on its way reads (and logs) nothing
    // more. Dispatched on the element itself: the test driver will not click
    // a control marked aria-disabled, though a person still can.
    (busy.element() as HTMLButtonElement).click();

    expect(revealPlatformKey).toHaveBeenCalledTimes(1);

    answer({ status: 'ok', values: PROD_VALUES });

    // The words stay "Show values": aria-expanded says the values are out, and
    // "Hide values, expanded" contradicted itself to a screen reader.
    await expect.element(page.getByRole('button', { name: 'Show values' })).toHaveFocus();
    await expect.element(page.getByRole('button', { name: 'Show values' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('says the credential was updated when the dialog saves an edit', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
    });
    render(
      <>
        <SourcesPanel />
        <Toaster />
      </>,
    );
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Edit this credential' }).click();
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'prod-token-cccc');
    await page.getByRole('button', { name: 'Save changes and connect' }).click();

    await expect.element(page.getByText('Credential updated')).toBeVisible();
  });

  it('says nothing about an update when the dialog only links a stored credential, which changed nothing', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Use this credential' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    // The dialog closes after any toast is raised, so by now one would be in
    // the store. Read the store, not the screen: a toast on screen lapses on a
    // timer, and a check for its absence would pass once it had.
    await expect.element(page.getByRole('button', { name: 'Use this credential' })).not.toBeInTheDocument();

    expect(__toasts().map(raised => raised.title)).not.toContain('Credential updated');
  });

  it('says nothing about an update when the dialog stores a new credential, which updated none', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('radio', { name: 'Add a new credential' }).click();
    await userEvent.fill(page.getByLabelText('Instance URL'), 'https://cms.staging.example');
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'staging-token');
    await page.getByRole('button', { name: 'Save credential' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    await expect.element(page.getByRole('button', { name: 'Save credential' })).not.toBeInTheDocument();

    expect(__toasts().map(raised => raised.title)).not.toContain('Credential updated');
  });

  it('keeps a refused link on screen after Cancel edit, since the next Save links the same credential', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
      credentialRejection: 'The strapi-staging connector already uses that credential.',
    });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Edit this credential' }).click();

    await expect.element(page.getByLabelText('API token', { exact: true })).toBeVisible();

    // Nothing changed, so Save only links.
    await page.getByRole('button', { name: 'Use this credential' }).click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('already uses that credential');

    await page.getByRole('button', { name: 'Cancel edit' }).click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('already uses that credential');
  });

  it('reads the stored values afresh when the edit opens again, never showing the last ones while it loads', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    await openEdit();

    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveValue('prod-token-aaaa');

    await page.getByRole('button', { name: 'Cancel edit' }).click();
    const second = heldAnswer();
    revealPlatformKey.mockReturnValueOnce(second.promise);

    await page.getByRole('button', { name: 'Edit this credential' }).click();

    await expect.element(page.getByText('Loading the stored values…')).toBeVisible();
    expect(page.getByLabelText('API token', { exact: true }).elements()).toHaveLength(0);

    second.answer({ status: 'ok', values: { ...PROD_VALUES, token: 'prod-token-rotated' } });

    await expect.element(page.getByLabelText('API token', { exact: true })).toHaveValue('prod-token-rotated');
    expect(revealPlatformKey).toHaveBeenCalledTimes(2);
  });

  it('ignores stored values that arrive after their edit was closed', async () => {
    // Values read for an edit that is gone must not stand in for the next
    // edit's, which may be of a credential changed in between.
    const first = heldAnswer();
    revealPlatformKey.mockReturnValueOnce(first.promise);
    await openEdit();
    await page.getByRole('button', { name: 'Cancel edit' }).click();
    first.answer({ status: 'ok', values: PROD_VALUES });
    revealPlatformKey.mockReturnValueOnce(heldAnswer().promise);

    await page.getByRole('button', { name: 'Edit this credential' }).click();

    await expect.element(page.getByText('Loading the stored values…')).toBeVisible();
    expect(page.getByLabelText('API token', { exact: true }).elements()).toHaveLength(0);
  });

  it('offers neither Edit nor Show when the field list did not load, since the fallback names are not the platform\'s', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
      omitFields: true,
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();

    await expect.element(page.getByRole('button', { name: 'Use this credential' })).toBeVisible();
    expect(page.getByRole('button', { name: 'Edit this credential' }).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'Show values' }).elements()).toHaveLength(0);
  });

  it('never sends a value typed against one credential as an edit of another', async () => {
    const posts = stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
    });
    renderPanel();

    revealPlatformKey.mockResolvedValue({ status: 'ok', values: PROD_VALUES });
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Edit this credential' }).click();
    await userEvent.fill(page.getByLabelText('API token', { exact: true }), 'meant-for-prod');
    await page.getByRole('radio', { name: /Strapi — staging/ }).click();
    await page.getByRole('button', { name: 'Use this credential' }).click();

    await vi.waitFor(() => expect(posts.filter(post => post.url === '/rpc/sources/1/credentials')).toHaveLength(1));

    expect(posts.find(post => post.url === '/rpc/sources/1/credentials')?.body).toEqual({ apiTokenId: 'cred_b' });
  });

  it('shows an admin the picked credential\'s values, labelled, through the logged reveal', async () => {
    revealPlatformKey.mockResolvedValue({ status: 'ok', values: { baseUrl: 'https://cms.example.com', token: 'prod-token-aaaa' } });
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: TWO_STORED,
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();
    await page.getByRole('button', { name: 'Show values' }).click();

    expect(revealPlatformKey).toHaveBeenCalledWith({ tokenId: 'cred_a' });
    await expect.element(page.getByTestId('stored-credential-show')).toHaveTextContent('API token: prod-token-aaaa');

    // Another pick starts hidden, never showing prod's values under staging's name.
    await page.getByRole('radio', { name: /Strapi — staging/ }).click();

    await expect.element(page.getByText('prod-token-aaaa')).not.toBeInTheDocument();
  });

  it('offers neither Edit nor Show on a login, whose tokens are the provider\'s', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false }],
      available: [{ id: 'cred_login', name: 'Strapi login', keyHint: 'login', expiresAt: null, obtainedVia: 'login' }],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();

    await expect.element(page.getByText(/This credential is a login/)).toBeVisible();
    expect(page.getByRole('button', { name: 'Edit this credential' }).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'Show values' }).elements()).toHaveLength(0);
  });
});

describe('a credential that cannot be used', () => {
  it('says the credential was revoked rather than asking for one', async () => {
    // Three states, not two: this connector does not need a key pasted, it
    // needs the key it already names put back in service.
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false, credentialBroken: 'revoked' }],
    });
    renderPanel();

    await expect.element(page.getByText('Needs attention: access was revoked')).toBeVisible();
  });

  it('says expired when that is what happened', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false, credentialBroken: 'expired' }],
    });
    renderPanel();

    await expect.element(page.getByText('Needs attention: sign-in expired')).toBeVisible();
  });

  it('still asks for a credential when nobody has connected the source', async () => {
    stubSourcesApi(CONNECTORS, [enumerated(['events'])], {
      sources: [{ ...sourceRow(null), credentialConnected: false, credentialBroken: null }],
    });
    renderPanel();

    await expect.element(page.getByText('Needs attention: not signed in yet')).toBeVisible();
  });
});

/**
 * The rename, checked against what a person actually sees rather than against
 * a list of strings somebody remembered to update.
 *
 * Written after a Playwright walkthrough found three survivors this file's
 * other tests were happy with: the panel's own description, the "Add source"
 * button and the loading line. Scanning the rendered text is the only version
 * of this test that cannot go stale as copy is added.
 */
describe('the rename, as rendered', () => {
  it('never shows the word "source" on the panel', async () => {
    stubSourcesApi(CONNECTORS, [], { sources: [sourceRow(null)] });
    renderPanel();

    await expect.element(page.getByTestId('connected-section')).toBeVisible();

    // `innerText` rather than `textContent`: it keeps the line breaks a person
    // sees, and `textContent` would run adjacent nodes together — turning
    // "connectors" + "Source" into one word with no boundary for the check
    // below to catch.
    // eslint-disable-next-line unicorn/prefer-dom-node-text-content
    const rendered = document.body.innerText;
    const strays = rendered.match(/\bsources?\b/gi) ?? [];

    expect(strays).toEqual([]);
  });

  it('never shows it in the connector picker either', async () => {
    stubSourcesApi(CONNECTORS);
    render(<SourcesPanel />);
    await openPicker();

    // eslint-disable-next-line unicorn/prefer-dom-node-text-content
    const rendered = document.body.innerText;
    const strays = rendered.match(/\bsources?\b/gi) ?? [];

    expect(strays).toEqual([]);
  });
});

/**
 * Which credential the dialog opens on.
 *
 * The revoked case is the one worth pinning. A connector whose credential was
 * revoked still names it, and opening on it showed "nothing to change here"
 * above a form with no fields and a button that fails — a dead end in exactly
 * the situation the broken-credential work exists for.
 */
describe('initialCredentialChoice', () => {
  const offered = [
    { id: 'cred_a', name: 'Strapi — prod', keyHint: '…aaaa', expiresAt: null },
    { id: 'cred_b', name: 'Strapi — staging', keyHint: '…bbbb', expiresAt: null },
  ];

  it('opens on the credential the connector names', () => {
    expect(initialCredentialChoice('cred_b', offered)).toBe('cred_b');
  });

  it('opens on the empty form when the named credential is no longer offered', () => {
    expect(initialCredentialChoice('cred_revoked', offered)).toBeNull();
  });

  it('opens on the empty form when the named credential is the only one and it is gone', () => {
    expect(initialCredentialChoice('cred_revoked', [])).toBeNull();
  });

  it('opens on the newest credential when the connector names none', () => {
    expect(initialCredentialChoice(null, offered)).toBe('cred_a');
  });

  it('opens on the empty form when the workspace holds none', () => {
    expect(initialCredentialChoice(null, [])).toBeNull();
  });
});

describe('a connector whose credential was revoked', () => {
  it('offers the fields rather than a preselected credential that cannot be used', async () => {
    // The whole dialog, not just the helper: the person must see somewhere to
    // type, because supplying a new credential is the only fix.
    stubSourcesApi(CONNECTORS, [], {
      // Revoked reads as not connected, which is what puts Connect on the row.
      sources: [{ ...sourceRow(null), credentialConnected: false, credentialBroken: 'revoked' }],
      linkedCredentialId: 'cred_revoked',
      available: [],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Reconnect Strapi' }).click();

    await expect.element(page.getByLabelText('Instance URL')).toBeVisible();
    await expect.element(page.getByText(/nothing to change here/)).not.toBeInTheDocument();
  });

  it('still lets another credential be picked when the workspace holds one', async () => {
    stubSourcesApi(CONNECTORS, [], {
      sources: [{ ...sourceRow(null), credentialConnected: false, credentialBroken: 'revoked' }],
      linkedCredentialId: 'cred_revoked',
      available: [{ id: 'cred_spare', name: 'Strapi — spare', keyHint: '…cccc', expiresAt: null }],
    });
    renderPanel();

    await page.getByRole('button', { name: 'Reconnect Strapi' }).click();

    await expect.element(page.getByText('Strapi — spare')).toBeVisible();
    await expect.element(page.getByLabelText('Instance URL')).toBeVisible();
  });
});

/**
 * What happens to a Strapi connector that existed before the instance URL
 * moved out of its config.
 *
 * This is the upgrade path, and the only one where a working connector could
 * be taken offline by the release: its config holds the URL, its token sits in
 * the vault, and saving an edit replaces the whole config. Dropping the URL
 * without putting it in a credential would leave it in neither place, and
 * every sync would refuse.
 */
describe('editing a connector set up before the URL moved', () => {
  /** A Strapi row whose instance URL still lives in its config. */
  function legacyStrapiRow(): SourceFixture {
    return {
      ...sourceRow(null),
      config: { _connector: 'strapi', baseUrl: 'https://cms.partner.org', collections: ['events'] },
    };
  }

  it('stores the credential before replacing the config', async () => {
    // Order is the whole point. The config write is what drops the legacy
    // URL, so it must not happen until the credential holding it is safe.
    const posts = stubSourcesApi(CONNECTORS, [], {
      sources: [legacyStrapiRow()],
      storedToken: 'tok-legacy',
    });
    renderPanel();
    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('tok-legacy');

    await userEvent.fill(page.getByLabelText(/API token/), 'tok-rotated');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => {
      // Relative order, not the exact list. Saving an edit also restarts the
      // sync, and asserting every call would fail on a request this test is
      // not about.
      const writes = posts.filter(post => !post.url.startsWith('GET ')).map(post => post.url);
      const credentialWrite = writes.indexOf('/rpc/sources/1/credentials');
      const configWrite = writes.indexOf('/rpc/sources/1');

      expect(credentialWrite).toBeGreaterThanOrEqual(0);
      expect(configWrite).toBeGreaterThan(credentialWrite);
    });
  });

  it('puts the instance URL in the credential it writes', async () => {
    const posts = stubSourcesApi(CONNECTORS, [], {
      sources: [legacyStrapiRow()],
      storedToken: 'tok-legacy',
    });
    renderPanel();
    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('tok-legacy');

    await userEvent.fill(page.getByLabelText(/API token/), 'tok-rotated');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => {
      const credentialWrite = posts.find(post => post.url === '/rpc/sources/1/credentials' && !post.url.startsWith('GET '));

      expect(credentialWrite?.body).toMatchObject({
        credentials: { baseUrl: 'https://cms.partner.org', token: 'tok-rotated' },
      });
    });
  });

  it('keeps the URL in the config when no credential is written for it', async () => {
    // The token could not be read — a vault key problem, say — so the field is
    // empty and nothing will hold the URL. It has to stay where it is, or a
    // connector that was syncing stops.
    const posts = stubSourcesApi(CONNECTORS, [], { sources: [legacyStrapiRow()] });
    renderPanel();
    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/Strapi URL/)).toHaveValue('https://cms.partner.org');

    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => {
      const configWrite = posts.find(post => post.url === '/rpc/sources/1');

      expect(configWrite?.body).toMatchObject({
        configJson: { baseUrl: 'https://cms.partner.org', collections: ['events'] },
      });
    });
  });

  it('leaves the URL out of the config once a credential holds it', async () => {
    // The migrated shape: one place claims which instance the token is for.
    const posts = stubSourcesApi(CONNECTORS, [], {
      sources: [legacyStrapiRow()],
      storedToken: 'tok-legacy',
      storedBaseUrl: 'https://cms.partner.org',
    });
    renderPanel();
    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/API token/)).toHaveValue('tok-legacy');

    await userEvent.fill(page.getByLabelText(/API token/), 'tok-rotated');
    await page.getByRole('button', { name: 'Save changes' }).click();

    await vi.waitFor(() => {
      const configWrite = posts.find(post => post.url === '/rpc/sources/1');

      expect(configWrite?.body.configJson).not.toHaveProperty('baseUrl');
    });
  });
});

/**
 * Before this, every connector but Strapi was handed the web crawler's form: a
 * URL box, a crawl checkbox and a page count, none of which Jira, HubSpot or S3
 * read. What was typed was thrown away and the submit failed server-side. These
 * tests hold each connector to the fields its own config schema declares.
 */
describe('a form built from the connector\'s own fields', () => {
  const SCHEMA_DRIVEN_CONNECTORS: ConnectorFixture[] = [
    connector('web', 'Web', 'Crawl a site from one URL — same-origin BFS.'),
    connector('jira', 'Jira', 'Ingest Jira issues and projects.'),
    connector('hubspot', 'HubSpot', 'Ingest HubSpot CRM records (contacts, deals, companies).'),
    connector('s3', 'S3', 'Ingest objects from an S3 bucket.'),
  ];

  /**
   * Open the picker and choose one connector by its tile.
   * @param name - The connector's name, as the tile shows it.
   */
  async function openConnectorForm(name: string) {
    await openPicker();
    await page.getByRole('button', { name: new RegExp(name) }).click();
  }

  it('asks Jira for its own settings, not the crawler\'s', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await expect.element(page.getByLabelText(/Site URL/)).toBeVisible();
    await expect.element(page.getByLabelText(/Project keys/)).toBeVisible();
    await expect.element(page.getByLabelText(/Keep finished issues for/)).toBeVisible();
    await expect.element(page.getByLabelText(/Include the issue description/)).toBeVisible();
    expect(await page.getByText('Crawl linked pages on the same origin').elements()).toHaveLength(0);
  });

  it('still gives the web connector its crawl form', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Web');

    await expect.element(page.getByText('Crawl linked pages on the same origin')).toBeVisible();
  });

  it('sends what was typed, shaped the way the connector schema expects', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await fillJiraCredential();
    await userEvent.fill(page.getByLabelText(/Site URL/), 'https://acme.atlassian.net');
    await userEvent.fill(page.getByLabelText(/Project keys/), 'ENG, OPS');
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await vi.waitFor(() => expect(addConnector).toHaveBeenCalledTimes(1));

    expect(addConnector).toHaveBeenCalledWith({
      connector: 'jira',
      config: {
        baseUrl: 'https://acme.atlassian.net',
        projectKeys: ['ENG', 'OPS'],
        doneWindowDays: 90,
        includeDescription: true,
      },
      credential: JIRA_CREDENTIAL,
    });
  });

  it('names the fields still to fill in instead of a submit button that only greys out', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await expect.element(page.getByText(/Still needed:.*api token.*site url and project keys/i)).toBeVisible();

    await fillJiraCredential();
    await userEvent.fill(page.getByLabelText(/Site URL/), 'https://acme.atlassian.net');

    await expect.element(page.getByText(/Still needed: project keys/i)).toBeVisible();
  });

  it('offers HubSpot its record types as a choice rather than a free-text box', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('HubSpot');

    const recordType = page.getByLabelText(/Records to sync/);

    await expect.element(recordType).toBeVisible();

    await recordType.selectOptions('deals');
    await userEvent.fill(page.getByLabelText('Private-app token', { exact: true }), 'pat-na1-test');
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await vi.waitFor(() => expect(addConnector).toHaveBeenCalledTimes(1));

    expect(addConnector).toHaveBeenCalledWith({ connector: 'hubspot', config: { objectType: 'deals', baseUrl: 'https://api.hubapi.com' }, credential: { values: { token: 'pat-na1-test' } } });
  });

  it('keeps base-URL overrides out of the way until they are asked for', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('S3');

    expect(await page.getByLabelText(/API base URL|Filename pattern/).elements()).toHaveLength(0);

    await page.getByRole('button', { name: 'Advanced settings' }).click();

    await expect.element(page.getByLabelText(/Filename pattern/)).toBeVisible();
  });

  it('shows the error and stops spinning when the save cannot reach the server', async () => {
    // Before this the submit had no catch: a network failure left the dialog on
    // a spinner that never resolved and said nothing.
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    addConnector.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await fillJiraCredential();
    await userEvent.fill(page.getByLabelText(/Site URL/), 'https://acme.atlassian.net');
    await userEvent.fill(page.getByLabelText(/Project keys/), 'ENG');
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await expect.element(page.getByText(/Failed to fetch/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Connect', exact: true }).last()).toBeEnabled();
  });

  it('sends what a checkbox and a number box were changed to', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await fillJiraCredential();
    await userEvent.fill(page.getByLabelText(/Site URL/), 'https://acme.atlassian.net');
    await userEvent.fill(page.getByLabelText(/Project keys/), 'ENG');
    await page.getByLabelText(/Include the issue description/).click();
    await userEvent.fill(page.getByLabelText(/Keep finished issues for/), '14');
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    await vi.waitFor(() => expect(addConnector).toHaveBeenCalledTimes(1));

    expect(addConnector.mock.calls[0]![0].config).toMatchObject({ includeDescription: false, doneWindowDays: 14 });
  });

  it('refuses to submit a number below the field\'s floor', async () => {
    // The bound is on the input, so the browser stops the submit before the
    // server ever sees a zero. `buildConfigFromFields` clamps as well, for the
    // paths that do not go through a form.
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await fillJiraCredential();
    await userEvent.fill(page.getByLabelText(/Site URL/), 'https://acme.atlassian.net');
    await userEvent.fill(page.getByLabelText(/Project keys/), 'ENG');
    await userEvent.fill(page.getByLabelText(/Keep finished issues for/), '0');
    await page.getByRole('button', { name: 'Connect', exact: true }).last().click();

    expect(addConnector).not.toHaveBeenCalled();
    await expect.element(page.getByLabelText(/Keep finished issues for/)).toBeInvalid();
  });

  it('closes Advanced settings again when it is clicked twice', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('S3');

    const toggle = page.getByRole('button', { name: 'Advanced settings' });

    await toggle.click();

    await expect.element(page.getByLabelText(/Filename pattern/)).toBeVisible();

    await toggle.click();

    expect(await page.getByLabelText(/Filename pattern/).elements()).toHaveLength(0);
  });

  it('marks a required field required, not only with an asterisk', async () => {
    // The asterisk is `aria-hidden`, so it is the input's own `required` that a
    // screen reader has to carry.
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS);
    render(<SourcesPanel />);
    await openConnectorForm('Jira');

    await expect.element(page.getByLabelText(/Site URL/)).toBeRequired();
    await expect.element(page.getByLabelText(/Statuses that do not mean finish/)).not.toBeRequired();
  });

  it('shows the saved settings when editing, not the connector defaults', async () => {
    stubSourcesApi(SCHEMA_DRIVEN_CONNECTORS, [], {
      sources: [{
        ...sourceRow(null),
        id: 4,
        slug: 'jira-acme',
        kind: 'jira',
        config: { baseUrl: 'https://acme.atlassian.net', projectKeys: ['ENG'], doneWindowDays: 14 },
      }],
    });
    renderPanel();

    await openManageAction('Change settings');

    await expect.element(page.getByLabelText(/Site URL/)).toHaveValue('https://acme.atlassian.net');
    await expect.element(page.getByLabelText(/Project keys/)).toHaveValue('ENG');
    await expect.element(page.getByLabelText(/Keep finished issues for/)).toHaveValue(14);
  });
});

/**
 * Test connection: the affordance every inspectable connector gets, and the
 * one Apollo uses first. The point of each test below is a rule the flow only
 * has if the UI holds it — the key is checked BEFORE anything is saved, the
 * cost is stated BEFORE the button is pressed, and a re-test needs no re-paste.
 */
const APOLLO_CONNECTORS: ConnectorFixture[] = [
  { ...connector('apollo', 'Apollo', 'Prospecting and contact enrichment, queried live.'), syncless: true, inspectable: true },
];

const APOLLO_PROBE = {
  reachable: true,
  authorized: true,
  checks: [
    { key: 'auth', label: 'API key accepted', ok: true, detail: 'Apollo accepted the key.' },
    { key: 'people_search', label: 'People search (0 credits)', ok: true, detail: 'The api_search path is open on this plan.' },
    { key: 'company_search', label: 'Company search (spends 1 credit)', ok: false, detail: 'Apollo refused company search (403). That endpoint is paid-tier only.' },
    { key: 'usage_stats', label: 'Usage stats (master key only)', ok: false, detail: 'Apollo refused the usage-stats endpoint (403).' },
    { key: 'rate_limit_headers', label: 'Rate-limit headers observed', ok: true, detail: 'Apollo returned: x-rate-limit-minute.' },
  ],
  note: 'Nothing was saved by this test: no source row, no credential, no vault write.',
  error: null,
};

/**
 * A connected Apollo row, as /rpc/sources returns one.
 * @param over - Fields to override.
 */
function apolloRow(over: Partial<SourceFixture> = {}): SourceFixture {
  return {
    ...sourceRow(null),
    slug: 'apollo',
    kind: 'apollo',
    config: { _connector: 'apollo' },
    syncless: true,
    inspectable: true,
    inspectNote: 'Runs five checks against Apollo and reports what this key opens. It spends 1 Apollo credit, on the company-search check; the other four are free. Nothing is saved.',
    ...over,
  };
}

describe('testing a connection', () => {
  it('offers Test connection where a syncing source offers Sync now', async () => {
    stubSourcesApi(APOLLO_CONNECTORS, [], { sources: [apolloRow()] });
    renderPanel();

    await page.getByRole('button', { name: /^Apollo/ }).click();

    await expect.element(page.getByTestId('manage-panel').getByRole('button', { name: 'Test connection' })).toBeVisible();
    expect(page.getByRole('button', { name: /Sync now/ }).elements()).toHaveLength(0);
  });

  it('offers Test connection beside Sync now on a source that syncs and can check itself', async () => {
    stubSourcesApi([{ ...APOLLO_CONNECTORS[0]!, syncless: false }], [], { sources: [apolloRow({ syncless: false })] });
    renderPanel();

    await page.getByRole('button', { name: /^Apollo/ }).click();
    const panel = page.getByTestId('manage-panel');

    await expect.element(panel.getByRole('button', { name: 'Sync now' })).toBeVisible();
    await expect.element(panel.getByRole('button', { name: 'Test connection' })).toBeVisible();
  });

  it('re-tests a connected source on the vaulted credential, with nothing re-pasted', async () => {
    const posts = stubSourcesApi(APOLLO_CONNECTORS, [APOLLO_PROBE], { sources: [apolloRow()] });
    renderPanel();

    await openManageAction('Test connection');
    await page.getByRole('button', { name: /^Test connection$/ }).last().click();

    await expect.element(page.getByText(/API key accepted/)).toBeVisible();

    const inspect = posts.find(post => post.url === '/rpc/connectors/apollo/inspect');

    expect(inspect?.body).toEqual({ sourceId: 1 });
  });

  it('reports each check separately, so a closed plan tier reads as a plan tier', async () => {
    stubSourcesApi(APOLLO_CONNECTORS, [APOLLO_PROBE], { sources: [apolloRow()] });
    renderPanel();

    await openManageAction('Test connection');
    await page.getByRole('button', { name: /^Test connection$/ }).last().click();

    await expect.element(page.getByText(/paid-tier only/)).toBeVisible();
    await expect.element(page.getByText(/The api_search path is open/)).toBeVisible();
    await expect.element(page.getByText(/no source row, no credential, no vault write/)).toBeVisible();
  });

  it('states the credit the test spends before the button is pressed', async () => {
    stubSourcesApi(APOLLO_CONNECTORS, [APOLLO_PROBE], { sources: [apolloRow()] });
    renderPanel();

    await openManageAction('Test connection');

    await expect.element(page.getByText(/spends 1 Apollo credit/)).toBeVisible();
  });

  it('tests the key as typed, before anything is saved', async () => {
    const posts = stubSourcesApi(
      APOLLO_CONNECTORS,
      [APOLLO_PROBE],
      { sources: [apolloRow({ credentialConnected: false })] },
    );
    renderPanel();

    await page.getByRole('button', { name: 'Connect Apollo', exact: true }).click();
    await userEvent.fill(page.getByLabelText(/Instance URL/), 'https://api.apollo.io');
    await userEvent.fill(page.getByLabelText(/API token/), 'apollo-key-1');
    await page.getByRole('button', { name: /Test connection/ }).last().click();

    await expect.element(page.getByText(/API key accepted/)).toBeVisible();

    const inspect = posts.find(post => post.url === '/rpc/connectors/apollo/inspect');

    expect(inspect?.body).toMatchObject({ credentials: { token: 'apollo-key-1' } });
    // The whole point of testing first: nothing was stored to find this out.
    expect(posts.some(post => post.url.endsWith('/credentials') && post.url !== 'GET /rpc/sources/1/credentials')).toBe(false);
  });

  it('shows the server\'s own refusal rather than a generic failure', async () => {
    stubSourcesApi(APOLLO_CONNECTORS, [], {
      sources: [apolloRow()],
      inspectRejection: 'An Apollo API key is required.',
    });
    renderPanel();

    await openManageAction('Test connection');
    await page.getByRole('button', { name: /^Test connection$/ }).last().click();

    await expect.element(page.getByText('An Apollo API key is required.')).toBeVisible();
  });
});

describe('the unconfigured vendor login line in the connect dialog', () => {
  const UNCONFIGURED_LOGIN = {
    provider: 'slack',
    label: 'Slack',
    configured: false,
    requiredEnv: ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET'],
  };

  /**
   * Open the connect dialog for an unconnected source whose credential read reports `connect`.
   * @param connect - The vendor-login option the read returns.
   */
  async function openEditWithConnect(connect: Record<string, unknown>) {
    stubSourcesApi(CONNECTORS, [], { sources: [{ ...sourceRow(null), credentialConnected: false }], connect });
    renderPanel();
    await page.getByRole('button', { name: 'Connect Strapi', exact: true }).click();

    await expect.element(page.getByText('Connect Strapi', { exact: true })).toBeVisible();

    await page.getByTestId('login-unavailable').getByText('Details').click();
  }

  it('points an admin at the Developers page when a workspace may bring its own app', async () => {
    await openEditWithConnect({ ...UNCONFIGURED_LOGIN, bringYourOwnApp: true });

    await expect.element(page.getByText(/or a Slack login app an admin saves on the Developers page/)).toBeVisible();
    await expect.element(page.getByText(/SLACK_CLIENT_ID, SLACK_CLIENT_SECRET/)).toBeVisible();
  });

  it('does not offer a login app when the provider cannot take one', async () => {
    await openEditWithConnect({ ...UNCONFIGURED_LOGIN, bringYourOwnApp: false });

    await expect.element(page.getByText(/Signing in with Slack isn't set up on this server/)).toBeVisible();
    await expect.element(page.getByText(/login app an admin saves/)).not.toBeInTheDocument();
  });

  it('does not offer a login app when an older server omits the flag', async () => {
    await openEditWithConnect(UNCONFIGURED_LOGIN);

    await expect.element(page.getByText(/login app an admin saves/)).not.toBeInTheDocument();
  });
});
