import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
// The org's slug is not under test: records open on the bare record path.
vi.mock('@/services/objects/recordHref', async () => {
  const { genericRecordLinker, BARE_RECORD_LINKS } = await import('@/libs/workspace/recordHref');
  // The codes the fixture types declare; any other type derives its own.
  const codes = new Map([['proposal', 'PRP'], ['brief', 'BR'], ['job', 'JOB'], ['invoice', 'INV'], ['client', 'CLI'], ['codebase', 'CODE'], ['deployment', 'DEP']]);
  return { recordLinkerForOrg: async () => genericRecordLinker, recordLinksForOrg: async () => ({ ...BARE_RECORD_LINKS, codes }) };
});

const { db } = await import('@/libs/DB');
const { actionRunSchema, artifactSchema, businessObjectSchema, businessObjectTypeSchema, conversationSchema, userSchema, workerRunSchema } = await import('@/models/Schema');
const { recordOrigins, relatedOf } = await import('./related');
const { createBusinessObject } = await import('@/services/BusinessObjectService');
const { runRelatedItems } = await import('@/libs/worker/runLog');

/**
 * RELATED (Chris, 2026-09-30): what a record is connected to, read from what
 * the records already say and driven by what its type declares. Fixture
 * workspace — Northwind's portal — fictional.
 */

const ORG = 'org_related';

// What the fixture types declare: an agency's proposal, the brief and jobs
// that serve it, and the invoices that bill it.
const PROPOSAL_RELATED = [
  { key: 'client', label: 'Client', from: 'links', field: 'client', type: 'client', match: 'slug' },
  { key: 'briefs', label: 'Brief', from: 'backlinks', type: 'brief', field: 'proposalId' },
  { key: 'jobs', label: 'Jobs', from: 'backlinks', type: 'job', field: 'proposalId' },
  { key: 'runs', label: 'Runs', from: 'runs', of: 'jobs' },
  { key: 'pulls', label: 'Pull requests', from: 'url', field: 'prUrl', of: 'jobs' },
  { key: 'invoices', label: 'Invoices', from: 'backlinks', type: 'invoice', field: 'proposalIds' },
];
const CLIENT_RELATED = [
  { key: 'codebases', label: 'Codebases', from: 'backlinks', type: 'codebase', field: 'client', match: 'slug' },
];

async function clear() {
  await db.delete(workerRunSchema);
  await db.delete(artifactSchema);
  await db.delete(actionRunSchema);
  await db.delete(businessObjectSchema);
  await db.delete(businessObjectTypeSchema);
  await db.delete(conversationSchema);
  await db.delete(userSchema).where((await import('drizzle-orm')).eq(userSchema.id, 'user_dana'));
}

async function types(schemaOf: Record<string, unknown> = {}) {
  const slugs = ['proposal', 'brief', 'job', 'invoice', 'client', 'codebase', 'deployment', 'field_note'];
  const rows = await db.insert(businessObjectTypeSchema).values(slugs.map(slug => ({ orgId: ORG, slug, label: slug, schema: (schemaOf[slug] ?? null) as never }))).returning({ id: businessObjectTypeSchema.id, slug: businessObjectTypeSchema.slug });
  return Object.fromEntries(rows.map(r => [r.slug, r.id])) as Record<string, number>;
}

beforeEach(clear);

afterAll(clear);

describe('what a proposal is connected to', () => {
  it('the chat that started it first, then what its type declares, then its artifacts', async () => {
    const t = await types({ proposal: { 'x-related': PROPOSAL_RELATED } });
    await db.insert(userSchema).values({ id: 'user_dana', email: 'dana@northwind.example', name: 'Dana Reyes' }).onConflictDoNothing();
    const [convo] = await db.insert(conversationSchema).values({ orgId: ORG, title: 'Share menu PDF export', agentSlug: 'account-lead' } as never).returning({ id: conversationSchema.id });
    await db.insert(businessObjectSchema).values([
      { id: 300, orgId: ORG, typeId: t.client!, title: 'Northwind Portal', metadata: { slug: 'portal' } },
      { id: 301, orgId: ORG, typeId: t.proposal!, title: 'Room PDF export', metadata: { client: 'portal', origin: { conversationId: convo!.id, userId: 'user_dana', at: '2026-09-30T08:00:00.000Z' } } },
      { id: 302, orgId: ORG, typeId: t.brief!, title: 'Render the room to PDF', metadata: { proposalId: 301 } },
      { id: 303, orgId: ORG, typeId: t.job!, title: 'Room PDF export job', status: 'abandoned', metadata: { proposalId: 301, prUrl: 'https://github.com/example/northwind-portal/pull/26' } },
      { id: 304, orgId: ORG, typeId: t.job!, title: 'Room PDF export job', metadata: { proposalId: '301', prUrl: 'https://github.com/example/northwind-portal/pull/27' } },
      { id: 305, orgId: ORG, typeId: t.invoice!, title: 'Portal 2026-09-30', metadata: { proposalIds: [301, 299] } },
      // Another proposal's job: not this one's.
      { id: 306, orgId: ORG, typeId: t.job!, title: 'Something else', metadata: { proposalId: 999 } },
    ]);
    const [run] = await db.insert(workerRunSchema).values({ orgId: ORG, agentSlug: 'engineer', status: 'running', input: { record: { id: 304, type: 'job' } } }).returning({ id: workerRunSchema.id });
    await db.insert(artifactSchema).values({ orgId: ORG, kind: 'file', title: 'share-menu.png', recordType: 'object', recordId: '301', recordRole: 'reported' } as never);

    const items = await relatedOf(ORG, 301);

    expect(items.map(i => [i.relation, i.title])).toEqual([
      ['origin', 'Share menu PDF export'],
      ['client', 'CLI-300 Northwind Portal'],
      ['briefs', 'BR-302 Render the room to PDF'],
      ['jobs', 'JOB-303 Room PDF export job'],
      ['jobs', 'JOB-304 Room PDF export job'],
      ['runs', `RUN-${run!.id}`],
      ['pulls', 'PR #26'],
      ['pulls', 'PR #27'],
      ['invoices', 'INV-305 Portal 2026-09-30'],
      ['artifacts', 'share-menu.png'],
    ]);

    const origin = items[0]!;

    expect(origin).toMatchObject({ label: 'Started in chat', kind: 'conversation', note: 'Dana Reyes', href: `/dashboard/chat?c=${convo!.id}`, preview: { type: 'conversation', id: String(convo!.id) } });
    expect(items.find(i => i.relation === 'pulls')).toMatchObject({ external: true, preview: null, href: 'https://github.com/example/northwind-portal/pull/26' });
    expect(items.find(i => i.relation === 'briefs')).toMatchObject({ href: '/dashboard/objects/302', preview: { type: 'object', id: '302' } });
  });

  it('an older record finds its chat through the action run that filed it', async () => {
    const t = await types();
    const [convo] = await db.insert(conversationSchema).values({ orgId: ORG, title: 'Header overflows on a phone', agentSlug: 'account-lead' } as never).returning({ id: conversationSchema.id });
    await db.insert(businessObjectSchema).values({ id: 310, orgId: ORG, typeId: t.proposal!, title: 'Fix the header width', metadata: {} });
    await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'objects.propose_candidate', status: 'done', input: {}, proposal: { origin: { conversationId: convo!.id, userId: 'user_dana', byPerson: true } }, result: { objectId: 310 } } as never);

    const items = await relatedOf(ORG, 310);

    expect(items[0]).toMatchObject({ relation: 'origin', title: 'Header overflows on a phone' });

    const origins = await recordOrigins(ORG, [{ id: 310, meta: {} }]);

    expect(origins.get(310)).toMatchObject({ conversationId: convo!.id, title: 'Header overflows on a phone' });
  });
});

describe('what a client is connected to', () => {
  it('the codebases that name it by its slug', async () => {
    const t = await types({ client: { 'x-related': CLIENT_RELATED } });
    await db.insert(businessObjectSchema).values([
      { id: 320, orgId: ORG, typeId: t.client!, title: 'Northwind Portal', metadata: { slug: 'portal' } },
      { id: 321, orgId: ORG, typeId: t.codebase!, title: 'northwind-portal', metadata: { client: 'portal' } },
      { id: 322, orgId: ORG, typeId: t.codebase!, title: 'kestrel-desk', metadata: { client: 'desk' } },
    ]);

    expect((await relatedOf(ORG, 320)).map(i => [i.relation, i.title])).toEqual([['codebases', 'CODE-321 northwind-portal']]);
  });
});

describe('the wiki pages about a client (Chris, 2026-10-01)', () => {
  it('the page its field names, then pages tagged with its slug or named after it, each with its first lines and date', async () => {
    const t = await types({ client: { 'x-related': [{ key: 'wiki', label: 'Wiki', from: 'wiki', field: 'capabilitiesPage', match: 'slug' }] } });
    await db.insert(businessObjectSchema).values({ id: 330, orgId: ORG, typeId: t.client!, title: 'Northwind Portal', metadata: { slug: 'portal', capabilitiesPage: 'what-portal-does' } });
    // Wiki pages as the wiki stores them: markdown artifacts in its folder, newest first.
    const page = (slug: string, title: string, md: string, at: string, tags?: string[]) => ({ orgId: ORG, kind: 'markdown', title, recordType: 'wiki', recordId: slug, recordRole: 'page', spec: { md, title, ...(tags ? { seed: { tags } } : {}) }, updatedAt: new Date(at), createdAt: new Date(at) });
    await db.insert(artifactSchema).values([
      page('what-portal-does', 'What the portal already does', 'Clients sign in and see their invoices.', '2026-09-20T00:00:00Z'),
      page('portal-standards', 'Portal standards', 'Every page loads in under a second.', '2026-09-22T00:00:00Z'),
      page('how-it-ships', 'How the portal ships', 'Merges deploy on green.', '2026-09-23T00:00:00Z', ['Portal', 'deploy']),
      page('voice', 'Voice', 'Plain words.', '2026-09-24T00:00:00Z'),
      page('portalish', 'Not about it', 'A different thing.', '2026-09-25T00:00:00Z'),
    ]);

    const items = await relatedOf(ORG, 330);

    expect(items.map(i => [i.relation, i.kind, i.title])).toEqual([
      ['wiki', 'page', 'What the portal already does'],
      ['wiki', 'page', 'How the portal ships'],
      ['wiki', 'page', 'Portal standards'],
    ]);

    const first = items[0]!;

    expect(first.details).toEqual(['Clients sign in and see their invoices.']);
    expect(first.preview?.type).toBe('artifact');
    expect(first.at).toBe('2026-09-20T00:00:00.000Z');
  });
});

describe('a relation a plugin declares', () => {
  it('shows with no core change: the type names it, core reads it', async () => {
    const t = await types({
      field_note: { 'x-related': [{ key: 'site', label: 'Site visited', from: 'links', field: 'siteId' }] },
    });
    await db.insert(businessObjectSchema).values([
      { id: 330, orgId: ORG, typeId: t.client!, title: 'Bellwater Hall', metadata: {} },
      { id: 331, orgId: ORG, typeId: t.field_note!, title: 'Walkthrough notes', metadata: { siteId: 330 } },
    ]);

    expect((await relatedOf(ORG, 331)).map(i => [i.label, i.title])).toEqual([['Site visited', 'CLI-330 Bellwater Hall']]);
  });

  it('a type that declares nothing is connected to what its link fields name', async () => {
    const t = await types({ field_note: { properties: { siteId: { 'x-display': { label: 'Site', to: 'client' } } } } });
    await db.insert(businessObjectSchema).values([
      { id: 340, orgId: ORG, typeId: t.client!, title: 'Contoso Supply depot', metadata: {} },
      { id: 341, orgId: ORG, typeId: t.field_note!, title: 'Depot notes', metadata: { siteId: 340 } },
    ]);

    expect((await relatedOf(ORG, 341)).map(i => [i.label, i.title])).toEqual([['Site', 'CLI-340 Contoso Supply depot']]);
  });
});

describe('what a run is connected to', () => {
  const header = (prUrl: string | null) => ({
    kind: 'worker' as const,
    ref: '435',
    id: 435,
    title: 'Room PDF export',
    objective: null,
    status: 'running',
    attempt: 1,
    startedAt: null,
    endedAt: null,
    cents: null,
    model: null,
    prUrl,
    error: null,
    summary: null,
    links: [],
    logLinks: { stream: null, stderr: null, checks: {} },
    attach: null,
    progress: { phase: null, note: null, log: [] },
    checks: [],
    failures: [],
  });

  it('the pull request it opened, and nothing when it opened none', () => {
    expect(runRelatedItems(header('https://github.com/example/northwind-portal/pull/27')).map(i => [i.label, i.title, i.href, i.external, i.preview])).toEqual([
      ['Pull request', 'PR #27', 'https://github.com/example/northwind-portal/pull/27', true, null],
    ]);
    expect(runRelatedItems(header(null))).toEqual([]);
  });
});

describe('where a record came from, kept on it', () => {
  it('a record created from a conversation carries its origin', async () => {
    await types();
    const obj = await createBusinessObject({ typeSlug: 'proposal', title: 'Export the ledger as CSV', metadata: {} }, ORG, 'user_dana', { source: 'proposal', conversationId: 77, actor: 'user_dana' });

    expect(obj!.metadata).toMatchObject({ origin: { conversationId: 77, userId: 'user_dana' } });
  });
});

// A client type that reads its live urls and its repositories from the
// deployment and codebase records that name it, rather than keeping its own.
const CLIENT_SCHEMA = {
  'type': 'object',
  'x-related': [
    {
      key: 'deployments',
      label: 'Deployments',
      from: 'backlinks',
      type: 'deployment',
      field: 'client',
      match: 'slug',
      details: [
        { field: 'url' },
        { field: 'stage' },
        { field: 'surface' },
        { field: 'lastDeployedSha', format: 'sha', label: 'deployed' },
        { field: 'lastDeployedAt', format: 'relative' },
        { field: 'lastHealth', label: 'health' },
        { field: 'qaLoginCredentialId', format: 'present', present: 'QA sign-in stored', absent: 'no QA sign-in' },
      ],
    },
    {
      key: 'codebases',
      label: 'Codebases',
      from: 'backlinks',
      type: 'codebase',
      field: 'client',
      match: 'slug',
      details: [
        { field: 'url' },
        { field: 'defaultBranch', label: 'branch' },
        { field: 'checks', format: 'count', label: 'checks' },
        { field: 'clientPaths', pick: 'slug', label: 'paths' },
        { field: 'url', format: 'present', present: 'connected', absent: 'no repository URL' },
      ],
    },
  ],
  'x-derived': {
    urls: { relation: 'deployments', value: 'url', keyBy: 'surface', where: { stage: 'production' }, keys: { site: 'marketing', app: 'web', api: 'api' } },
    repos: { relation: 'codebases', value: 'slug' },
  },
  'properties': { slug: { type: 'string' } },
};

describe('a client\'s deployments and codebases are the one source (Chris, 2026-09-30)', () => {
  it('lists them as the client type declares, derives its urls and repos from them, and says where the stored ones drift', async () => {
    const t = await types({ client: CLIENT_SCHEMA });
    const deployed = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await db.insert(businessObjectSchema).values([
      { id: 350, orgId: ORG, typeId: t.client!, title: 'Northwind Portal', metadata: { slug: 'portal', urls: { app: 'https://portal-guess.example', api: 'https://api.portal.northwind.example' }, repos: ['portal-old'] } },
      { id: 351, orgId: ORG, typeId: t.deployment!, title: 'portal-web-production', metadata: { client: 'portal', surface: 'web', stage: 'production', url: 'https://portal.northwind.example', lastDeployedSha: '4f1c2d9a8b7e', lastDeployedAt: deployed, lastHealth: 'ok', qaLoginCredentialId: 'cred_12' } },
      { id: 352, orgId: ORG, typeId: t.deployment!, title: 'portal-api-production', metadata: { client: 'portal', surface: 'api', stage: 'production', url: 'https://api.portal.northwind.example' } },
      { id: 353, orgId: ORG, typeId: t.deployment!, title: 'portal-web-staging', metadata: { client: 'portal', surface: 'web', stage: 'staging', url: 'https://staging.portal.northwind.example' } },
      { id: 354, orgId: ORG, typeId: t.codebase!, title: 'northwind/portal', metadata: { client: 'portal', slug: 'portal', url: 'https://github.com/example/northwind-portal', defaultBranch: 'main', checks: [{ name: 'unit' }, { name: 'typecheck' }], clientPaths: { portal: ['apps/web/**', 'packages/api/**'] } } },
    ]);

    const items = await relatedOf(ORG, 350);
    const dep351 = items.find(i => i.key === 'deployments:object:351')!;

    expect(dep351.details).toEqual(['https://portal.northwind.example', 'production', 'web', 'deployed 4f1c2d9', '3h ago', 'health ok', 'QA sign-in stored']);
    expect(items.find(i => i.key === 'deployments:object:352')!.details).toContain('no QA sign-in');
    expect(items.find(i => i.key === 'codebases:object:354')!.details).toEqual(['https://github.com/example/northwind-portal', 'branch main', '2 checks', 'paths apps/web/**, packages/api/**', 'connected']);
    // The stored values that disagree, under the rows they are read from.
    expect(items.filter(i => i.kind === 'drift').map(i => [i.relation, i.title])).toEqual([
      ['deployments', 'Stored urls.app is https://portal-guess.example; the record says https://portal.northwind.example.'],
      ['codebases', 'Stored repos says portal-old; the records say portal.'],
    ]);

    const { derivedFieldsOf } = await import('./related');
    const derived = await derivedFieldsOf(ORG, 350);

    // Production only, keyed as the client names them (`app: web`).
    expect(derived.values).toEqual({ urls: { app: 'https://portal.northwind.example', api: 'https://api.portal.northwind.example' }, repos: ['portal'] });
    expect(Object.keys(derived.drift)).toEqual(['urls', 'repos']);
  });

  it('shows the writes to them on the client\'s Activity, with who made them', async () => {
    const t = await types({ client: { 'x-related': [{ key: 'deployments', label: 'Deployments', from: 'backlinks', type: 'deployment', field: 'client', match: 'slug' }] } });
    await db.insert(businessObjectSchema).values([
      { id: 360, orgId: ORG, typeId: t.client!, title: 'Northwind Portal', metadata: { slug: 'portal' } },
      { id: 361, orgId: ORG, typeId: t.deployment!, title: 'portal-web-production', metadata: { client: 'portal' } },
    ]);
    await db.insert(actionRunSchema).values([
      { orgId: ORG, actionId: 'objects.update_meta', status: 'done', input: { id: 361 }, result: { objectId: 361 }, invokedBy: 'agent:ops-engineer' },
      { orgId: ORG, actionId: 'objects.update_meta', status: 'done', input: { id: 999 }, result: { objectId: 999 }, invokedBy: 'agent:ops-engineer' },
      // A pipeline move says what it did, in its own line.
      { orgId: ORG, actionId: 'repo.dispatch_pipeline', status: 'done', input: { recordId: 361 }, result: { objectId: 361, line: 'Started deploy.yml on main for feed000 (run #52).' }, invokedBy: 'agent:ops-engineer' },
    ] as never);
    const { relatedWrites } = await import('./related');

    const writes = await relatedWrites(ORG, 360);

    expect(writes.map(w => [w.by, w.title, w.preview, w.line])).toEqual([
      ['ops-engineer', 'portal-web-production', { type: 'record_history', id: '361' }, 'Started deploy.yml on main for feed000 (run #52).'],
      ['ops-engineer', 'portal-web-production', { type: 'record_history', id: '361' }, null],
    ]);
    // Each carries its Undo when its action has one and it has not been taken back.
    expect(writes.map(w => [w.undoable, w.undone])).toEqual([[true, false], [true, false]]);
  });
});
