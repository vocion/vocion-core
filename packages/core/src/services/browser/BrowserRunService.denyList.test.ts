/**
 * Browser runs and the grants deny lists, against PGlite with a stand-in for
 * Chrome: `browser` on a list refuses a run before a row is written, and a
 * denied service ends a run that opens one of its sites with the reason on the
 * run. The deny lists are stubbed; every site and name is fictional.
 */
import type { DenyLists } from '@/libs/actions/denyMatch';
import { Buffer } from 'node:buffer';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const loadDenyLists = vi.fn<(orgId: string, agentSlug: string | null) => Promise<DenyLists>>();
vi.mock('@/services/grants/denyLists', () => ({ loadDenyLists: (orgId: string, agentSlug: string | null) => loadDenyLists(orgId, agentSlug) }));

// One shared fake browser: the real `act` and `refuseDeniedSite`, no Chrome behind them.
const fakeBrowser = vi.hoisted(() => ({
  session: null as null | Record<string, unknown>,
}));

vi.mock('./browserEngine', async () => {
  const actual = await vi.importActual<typeof import('./browserEngine')>('./browserEngine');
  return {
    ...actual,
    openBrowserSession: async (_key: string, _deps: unknown, _restore: unknown, deny: DenyLists | null) => {
      fakeBrowser.session = { key: _key, deny, denial: null, busy: false, page: { url: () => 'about:blank', isClosed: () => false } };
      return fakeBrowser.session;
    },
    openWithSignIn: async () => fakeBrowser.session,
    existingSession: () => null,
    releaseBrowserSession: () => {},
    closeBrowserSession: async () => {},
    saveBrowser: async () => ({ storageState: { cookies: [], origins: [] }, url: 'about:blank' }),
    screenshot: async () => Buffer.from(''),
  };
});
vi.mock('./browserHost', () => ({ browserIsolation: async () => null }));
vi.mock('@/libs/llm', () => ({
  buildChatModelForOrg: async () => ({ bindTools: () => ({ invoke: async () => {
    throw new Error('the model must not be called');
  } }) }),
  resolvedModelId: () => 'fixture-model',
}));

const { db } = await import('@/libs/DB');
const { accountMembershipSchema, browserRunSchema, projectSchema, tenantAccountSchema, userSchema } = await import('@/models/Schema');
const { BrowserRunError, createBrowserRun } = await import('./BrowserRunService');

const ORG = 'org_browser_deny';
const USER = 'user_browser_deny';
const ACCOUNT = 'account_browser_deny';

function lists(workspace: string[], agent: string[] = [], agentSlug: string | null = null): DenyLists {
  return { workspace, agent, agentSlug };
}

function runInput(overrides: Record<string, unknown> = {}) {
  return { orgId: ORG, userId: USER, task: 'Read the open tickets', startUrl: null, proposedBy: 'person', start: true, ...overrides } as Parameters<typeof createBrowserRun>[0];
}

async function waitForEnd(id: number) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [row] = await db.select().from(browserRunSchema).where(eq(browserRunSchema.id, id));
    if (row && ['done', 'failed', 'stopped'].includes(row.status)) {
      return row;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('the run did not end');
}

beforeEach(async () => {
  loadDenyLists.mockReset();
  fakeBrowser.session = null;
  for (const table of [browserRunSchema, projectSchema, accountMembershipSchema, tenantAccountSchema, userSchema]) {
    await db.delete(table);
  }
  await db.insert(userSchema).values({ id: USER, email: 'runner@northwind.example' });
  await db.insert(tenantAccountSchema).values({ id: ACCOUNT, slug: ACCOUNT, name: 'Northwind' });
  await db.insert(projectSchema).values({ id: ORG, slug: ORG, name: ORG, accountId: ACCOUNT });
});

describe('a browser run and the deny lists', () => {
  it('is refused with the reason when the workspace denies browser, before any row is written', async () => {
    loadDenyLists.mockResolvedValue(lists(['browser']));

    await expect(createBrowserRun(runInput())).rejects.toThrow(BrowserRunError);
    await expect(createBrowserRun(runInput())).rejects.toThrow(/"browser" is on the workspace's deny list/);
    expect(await db.select().from(browserRunSchema)).toHaveLength(0);
    expect(fakeBrowser.session).toBeNull();
  });

  it('is refused when the acting agent denies browser, naming the agent, even as a suggestion', async () => {
    loadDenyLists.mockResolvedValue(lists([], ['browser'], 'northwind-support'));

    await expect(createBrowserRun(runInput({ agentSlug: 'northwind-support', start: false }))).rejects.toThrow(/northwind-support/);
    expect(loadDenyLists).toHaveBeenCalledWith(ORG, 'northwind-support');
  });

  it('reads only the workspace list for a run with no agent', async () => {
    loadDenyLists.mockResolvedValue(lists([]));
    const view = await createBrowserRun(runInput({ start: false }));

    expect(view.id).toBeGreaterThan(0);
    expect(loadDenyLists).toHaveBeenCalledWith(ORG, null);
  });

  it('ends failed with the reason on the run when it opens a site of a denied service', async () => {
    loadDenyLists.mockResolvedValue(lists(['gmail']));

    const view = await createBrowserRun(runInput({ startUrl: 'https://mail.google.com/mail/u/0/' }));
    const row = await waitForEnd(view.id);

    expect(row.status).toBe('failed');
    expect(row.summary).toContain('mail.google.com');
    expect(row.summary).toContain('"gmail" is on the workspace\'s deny list');
    expect(row.error).toBe(row.summary);
  });

  it('ends failed with the reason when browser is denied after the run was started, before a browser opens', async () => {
    // The lists allow the start (createBrowserRun reads them), then deny `browser` by the time drive reads them.
    loadDenyLists.mockResolvedValueOnce(lists([])).mockResolvedValue(lists(['browser']));

    const view = await createBrowserRun(runInput());
    const row = await waitForEnd(view.id);

    expect(loadDenyLists).toHaveBeenCalledTimes(2);
    expect(row.status).toBe('failed');
    expect(row.error).toContain('"browser" is on the workspace\'s deny list');
    expect(fakeBrowser.session).toBeNull();
  });
});
