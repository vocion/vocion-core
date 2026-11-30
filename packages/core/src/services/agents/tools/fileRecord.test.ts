/**
 * file_<type>: a record filed through a tool whose arguments ARE the type.
 *
 * Conversation 353 (2026-09-28): the product manager filed a feature request
 * through propose_action with the fields it guessed — `description`,
 * `requestedBy`, a product NAME, no `dedupOn` — was refused twice, and filed
 * nothing. These tests hold the typed tool to a fictional `feature` type
 * (`fileRecord.fixture.ts`, loaded from a workspace, gates and all), against
 * a real database, with a scripted model driving a real deepagents graph.
 */
import type { RuntimeContext } from '../types';
import type { FilingType } from './fileRecord';
import { rmSync } from 'node:fs';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { storedFeatureType } from './fileRecord.fixture';

vi.mock('@/libs/DB');

// What setup still needs, as the plugin declares it (services/plugins/setupState.ts).
// Nothing by default; one test makes a connector step undone.
const setup = vi.hoisted(() => ({ value: [] as Array<{ plugin: string; name: string; complete: boolean; steps: Array<{ key: string; kind: 'connector' | 'records'; slug: string; label: string; done: boolean }> }> }));
vi.mock('@/services/plugins/setupState', () => ({ setupStateForOrg: async () => setup.value }));

const { db } = await import('@/libs/DB');
const { businessObjectSchema, businessObjectTypeSchema, trustRuleSchema, userSchema } = await import('@/models/Schema');
const { and, eq } = await import('drizzle-orm');
const { filingTypeOf, loadFilingTypes, filingSchema } = await import('./fileRecord');
const { buildDomainTools } = await import('./registry');

const ORG = 'org_file_record';

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

/** A JSON Schema property, read loosely. */
type Js = { type?: string; enum?: string[]; required?: string[]; minItems?: number; properties?: Record<string, Js>; items?: Js; description?: string };

/** The shape of conversation 353's ask, in the feature type's own terms (fictional offering). */
const ASK_353 = {
  title: 'A sender can see who opened a shared file, and when',
  offering: 'send',
  kind: 'idea',
  outcome: 'Allow a sender to see which recipients opened a shared file, and when they opened it.',
  story: 'As a founder who just sent a deck to an investor, I want to know whether they opened it, so I follow up at the right moment instead of guessing.',
  body: 'File a feature request for Send: senders want to see who opened the file and when.',
  acceptance: [
    { statement: 'The file detail page lists each recipient with the time they first opened the file.' },
    { statement: 'A recipient who has not opened the file reads "Not opened yet".' },
    { statement: 'The list updates within a minute of a recipient opening the file.' },
  ],
  mainRisk: 'Open tracking touches the public viewer route every recipient loads.',
  visuals: { surfaceUrl: 'https://send.example/files/demo' },
  whyNote: 'Checked the file detail page on send.example: it shows the recipients but no open times.',
  // What already ships, checked before filing (#226, 2026-09-29).
  gapCheck: { finding: 'add', how: 'The capabilities page lists sharing and expiry, no open tracking.', checkedAt: '2026-09-28T12:00:00Z', sources: ['wiki:send-capabilities'] },
  why: ['user_request'],
  sizeClass: 'minor',
  confidence: 0.9,
  rationale: 'The person asked for this feature request in chat, for Send.',
};

describe('the feature type\'s filing tool schema', () => {
  const spec = filingTypeOf(storedFeatureType(dirs), { offering: ['ledger', 'send'] })!;
  const schema = toJsonSchema(filingSchema(spec) as never) as Js;

  it('requires what the proposal-ready bar demands, with story, outcome and acceptance among them', () => {
    expect(spec.toolName).toBe('file_feature');
    expect(schema.required).toEqual(expect.arrayContaining(['title', 'offering', 'story', 'outcome', 'acceptance', 'mainRisk', 'visuals', 'whyNote']));
    expect(schema.properties!.acceptance!.minItems).toBe(3);
    expect(schema.properties!.visuals!.required).toEqual(['surfaceUrl']);
  });

  it('names the offering by the workspace\'s own slugs, never by a free string', () => {
    expect(schema.properties!.offering!.enum).toEqual(['ledger', 'send']);
    expect(schema.properties!.offering!.description).toContain('by slug: ledger, send');
  });

  it('types the arrays: acceptance is [{statement}] and why is the closed list', () => {
    const item = schema.properties!.acceptance!.items!;

    expect(item.type).toBe('object');
    expect(Object.keys(item.properties!)).toEqual(['statement']);
    expect(item.required).toEqual(['statement']);
    expect(schema.properties!.why!.items!.enum).toEqual(expect.arrayContaining(['user_request', 'production_bug']));
  });

  it('carries the type\'s own descriptions, and leaves dedup, rollups and state out of the model\'s hands', () => {
    expect(schema.properties!.outcome!.description).toContain('WHAT A PERSON CAN DO AFTERWARDS');
    expect(schema.properties!.story!.description).toContain('Required to file:');

    for (const hidden of ['dedupOn', 'dedupeKey', 'state', 'actualCents', 'priority', 'recommendationState']) {
      expect(schema.properties).not.toHaveProperty(hidden);
    }

    expect(spec.dedupOn).toEqual(['offering', 'title']);
  });

  it('is plain JSON Schema a provider accepts: no x- keywords anywhere', () => {
    expect(JSON.stringify(schema)).not.toMatch(/"x-/);
  });
});

describe('the filing types an agent gets', () => {
  it('resolves reference enums from live records only, and skips types that do not opt in', async () => {
    const feature = storedFeatureType(dirs);
    await db.insert(businessObjectTypeSchema).values([
      { orgId: ORG, slug: 'feature', label: feature.label, schema: feature.schema },
      { orgId: ORG, slug: 'note', label: 'Note', schema: { type: 'object', properties: { title: { type: 'string' } } } },
    ]);
    const [offeringType] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'offering', label: 'Offering', schema: { type: 'object' } }).returning();
    await db.insert(businessObjectSchema).values([
      { orgId: ORG, typeId: offeringType!.id, title: 'Send', metadata: { slug: 'send' } },
      { orgId: ORG, typeId: offeringType!.id, title: 'Ledger', metadata: { slug: 'ledger' }, status: 'active' },
      { orgId: ORG, typeId: offeringType!.id, title: 'Not yet an offering', metadata: { slug: 'maybe' }, status: 'candidate' },
    ]);

    const types = await loadFilingTypes(ORG, ['feature', 'note']);

    expect(types.map(t => t.slug)).toEqual(['feature']);
    expect(types[0]!.properties.offering!.enum).toEqual(['ledger', 'send']);
  });
});

describe('filing a feature from chat, end to end', () => {
  it('a scripted model calls file_feature with conversation 353\'s ask, and a feature is filed with its link', async () => {
    await db.insert(trustRuleSchema).values({ orgId: ORG, actionId: 'objects.propose_candidate.feature', threshold: 0.5, enabled: 'true' } as never);
    const filingTypes: FilingType[] = await loadFilingTypes(ORG, ['feature']);
    const events: Array<{ type: string; record?: { href?: string } }> = [];
    const ctx = {
      orgId: ORG,
      userId: 'user_owner',
      agentSlug: 'product-manager',
      conversationId: 353,
      connectorSources: [],
      objectTypeSlugs: ['feature'],
      filingTypes,
      searchConfig: {},
      harnessConfig: {},
      citationSeq: { current: 0 },
      delegations: new Map(),
      emit: (e: never) => events.push(e),
    } as unknown as RuntimeContext;
    const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;

    expect(fileFeature).toBeDefined();

    // The person on the turn is the asker, whatever the model wrote (2026-10-05).
    await db.insert(userSchema).values({ id: 'user_owner', name: 'QA Documents', email: 'qa-documents@northwind.example' } as never).onConflictDoNothing();

    const { ScriptedChatModel, ScriptSchema } = await import('@/libs/llm/scripted');
    const { createDeepAgent } = await import('deepagents');
    const script = ScriptSchema.parse({
      turns: [{ match: 'file a feature for send', steps: [{ tool: 'file_feature', args: ASK_353 }], reply: 'Filed.' }],
    });
    const graph = createDeepAgent({ model: new ScriptedChatModel({ script }) as never, tools: [fileFeature] as never });
    const out = await graph.invoke({ messages: [{ role: 'user', content: 'File a feature for Send: senders want to see who opened the file and when.' }] } as never) as { messages: Array<{ getType: () => string; content: unknown; name?: string }> };
    const toolAnswer = out.messages.filter(m => m.getType() === 'tool').map(m => String(m.content)).join('\n');

    expect(toolAnswer).toMatch(/is DONE: filed as [A-Z]{2,5}-\d+\./);

    const [row] = await db
      .select()
      .from(businessObjectSchema)
      .innerJoin(businessObjectTypeSchema, eq(businessObjectTypeSchema.id, businessObjectSchema.typeId))
      .where(and(eq(businessObjectSchema.orgId, ORG), eq(businessObjectTypeSchema.slug, 'feature')));

    expect(row!.business_object.status).toBe('approved');
    expect(row!.business_object.title).toBe(ASK_353.title);
    expect(row!.business_object.metadata).toMatchObject({ offering: 'send', title: ASK_353.title, story: ASK_353.story, acceptance: ASK_353.acceptance });
    expect(row!.business_object.metadata).not.toHaveProperty('confidence');
    expect(row!.business_object.metadata).toMatchObject({ askedBy: { name: 'QA Documents', email: 'qa-documents@northwind.example', userId: 'user_owner' } });
    expect(toolAnswer).toMatch(new RegExp(`[A-Z]{2,5}-${row!.business_object.id}\\b`));
    expect(events.find(e => e.type === 'record_created')?.record?.href).toContain(String(row!.business_object.id));
  });

  it('an offering that is not one of the workspace\'s is refused by the schema before anything runs', async () => {
    const filingTypes = await loadFilingTypes(ORG, ['feature']);
    const ctx = { orgId: ORG, agentSlug: 'product-manager', connectorSources: [], objectTypeSlugs: ['feature'], filingTypes, searchConfig: {}, harnessConfig: {}, citationSeq: { current: 0 }, delegations: new Map(), emit: () => {} } as unknown as RuntimeContext;
    const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;
    const answer = await fileFeature.invoke({ type: 'tool_call', id: 'c1', name: 'file_feature', args: { ...ASK_353, offering: 'Orbit' } } as never) as { content: unknown };

    expect(String(answer.content)).toMatch(/^Not recorded: invalid arguments for file_feature/);
  });
});

describe('the generic propose_action path beside it', () => {
  it('still files a well-formed candidate, and a refused one of a typed type names file_feature', async () => {
    const filingTypes = await loadFilingTypes(ORG, ['feature']);
    const ctx = { orgId: ORG, agentSlug: 'product-manager', connectorSources: [], objectTypeSlugs: ['feature'], filingTypes, searchConfig: {}, harnessConfig: {}, citationSeq: { current: 0 }, delegations: new Map(), emit: () => {} } as unknown as RuntimeContext;
    const propose = buildDomainTools(ctx).find(t => t.name === 'propose_action')!;
    const envelope = { confidence: 0.9, rationale: 'Asked for in chat.', suggested_decision: 'approve', suggested_decision_reason: 'The person asked for it.' };

    expect(propose.description).toContain('feature → file_feature');

    // Conversation 353's call, as sent: free-form fields, an offering name, no story.
    const guessed = await propose.invoke({
      ...envelope,
      action_id: 'objects.propose_candidate',
      action_input: { objectType: 'feature', title: 'Openers list', dedupOn: ['title'], fields: { why: 'user_request', kind: 'idea', offering: 'Send', description: 'Who opened the file', requestedBy: 'owner' } },
    }) as string;

    expect(guessed).toMatch(/^Proposal refused \(.+\): Not proposed: this feature fails the "proposal-ready" bar/);
    expect(guessed).toContain('Call file_feature instead');

    const { title, confidence: _c, rationale: _r, ...fields } = ASK_353;
    const filed = await propose.invoke({
      ...envelope,
      action_id: 'objects.propose_candidate',
      action_input: { objectType: 'feature', title: `${title} (generic path)`, dedupOn: ['offering', 'title'], fields: { ...fields, title: `${title} (generic path)` } },
    }) as string;

    expect(filed).toMatch(/^objects\.propose_candidate is DONE: filed as [A-Z]{2,5}-\d+/);
  });
});

describe('file_feature reads the offering\'s capabilities page itself, structurally (2026-09-29: ask_workspace\'s PM called file_feature twice, never called read_wiki_page, and nothing was filed)', () => {
  const OFFERING = 'beacon';
  const PAGE_SLUG = 'beacon-capabilities';
  const PAGE_MD = '- A shared link expires after 7 days.\n- A sender can revoke a link at any time (Kill).';

  const BASE = {
    offering: OFFERING,
    kind: 'gap',
    outcome: 'A sender can revoke access to a shared file without deleting it.',
    story: 'As a sender who shared a link, I want to revoke it, so a mistaken share stops working.',
    acceptance: [{ statement: 'a' }, { statement: 'b' }, { statement: 'c' }],
    mainRisk: 'Revoking mid-download confuses the recipient.',
    visuals: { surfaceUrl: 'https://beacon.example/files/1' },
    whyNote: 'Checked the file detail page on beacon.example: no revoke control is shown.',
    why: ['user_request'],
    sizeClass: 'minor',
    confidence: 0.9,
    rationale: 'Asked for in chat.',
  };

  /** Seeds Beacon with a capabilities page, once. */
  async function seed(): Promise<FilingType[]> {
    const [existing] = await db.select().from(businessObjectTypeSchema).where(and(eq(businessObjectTypeSchema.orgId, ORG), eq(businessObjectTypeSchema.slug, 'offering')));
    const offeringType = existing ?? (await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'offering', label: 'Offering', schema: { type: 'object' } }).returning())[0];
    await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: offeringType!.id, title: 'Beacon', status: 'active', metadata: { slug: OFFERING, capabilitiesPage: PAGE_SLUG } });
    const { writeWikiPage } = await import('@/services/wiki/WikiService');
    await writeWikiPage(ORG, { slug: PAGE_SLUG, title: 'What Beacon already does', md: PAGE_MD, author: { kind: 'human', id: 'usr_owner' }, reason: 'seed' });
    return loadFilingTypes(ORG, ['feature']);
  }

  function ctxFor(filingTypes: FilingType[], conversationId: number): RuntimeContext {
    return {
      orgId: ORG,
      userId: 'user_owner',
      agentSlug: 'product-manager',
      conversationId,
      connectorSources: [],
      objectTypeSlugs: ['feature'],
      filingTypes,
      searchConfig: {},
      harnessConfig: {},
      citationSeq: { current: 0 },
      delegations: new Map(),
      emit: () => {},
    } as unknown as RuntimeContext;
  }

  it('a first call with no gapCheck is not filed — the refusal carries the page\'s own words, and the read is recorded durably', async () => {
    const filingTypes = await seed();
    const ctx1 = ctxFor(filingTypes, 910);
    const fileFeature1 = buildDomainTools(ctx1).find(t => t.name === 'file_feature')!;

    const answer = String(await fileFeature1.invoke({ ...BASE, title: 'Let a sender revoke a shared link' }));

    expect(answer).toMatch(/^Not filed yet: here is what Beacon already ships \(from wiki:beacon-capabilities\):/);
    expect(answer).toContain('revoke a link at any time (Kill)');
    expect(answer).toContain('call file_feature again with gapCheck.sources ["wiki:beacon-capabilities"]');

    // A brand-new context on the SAME conversation — proving the read landed
    // as a tool_call row, not only on ctx1's own in-memory turnReads.
    const { readsThisTurn } = await import('@/services/gates/turnReads');
    const ctx2 = ctxFor(filingTypes, 910);

    expect(await readsThisTurn(ctx2)).toContain('wiki:beacon-capabilities');
  });

  it('on the person\'s word it files at once, and hands back what already ships as the check still owed (2026-09-29: "don\'t block me")', async () => {
    const filingTypes = await loadFilingTypes(ORG, ['feature']);
    const { NO_INTENT } = await import('../turnJudge');
    const ctx = { ...ctxFor(filingTypes, 911), turnIntent: Promise.resolve({ ...NO_INTENT, record_type: 'feature', asks: 'file' }) } as RuntimeContext;
    const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;

    const answer = String(await fileFeature.invoke({ ...BASE, title: 'Let a sender revoke a shared link (the PM asked)' }));

    expect(answer).toMatch(/is DONE: filed as [A-Z]{2,5}-\d+/);
    expect(answer).toContain('Filed on the person\'s word, before these checks were done');
    expect(answer).toContain('revoke a link at any time (Kill)');
    expect(answer).toContain('do not refile it');
  });

  it('a second call, citing the page with a real gap, files it', async () => {
    const filingTypes = await loadFilingTypes(ORG, ['feature']);
    const ctx = ctxFor(filingTypes, 910);
    const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;

    const answer = String(await fileFeature.invoke({
      ...BASE,
      title: 'Let a sender revoke a shared link (cites the page)',
      gapCheck: { finding: 'add', how: 'Read the capabilities page: it lists expiry, not revoke.', checkedAt: '2026-09-29T04:00:00Z', sources: ['wiki:beacon-capabilities'] },
    }));

    expect(answer).toMatch(/is DONE: filed as [A-Z]{2,5}-\d+/);
  });

  it('citing the page with a finding of none is refused with what already ships, not our new message', async () => {
    const filingTypes = await loadFilingTypes(ORG, ['feature']);
    const ctx = ctxFor(filingTypes, 910);
    const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;

    const answer = String(await fileFeature.invoke({
      ...BASE,
      title: 'Let a sender revoke a shared link (already ships)',
      gapCheck: { finding: 'none', how: 'Revoke exists today as Kill.', checkedAt: '2026-09-29T04:00:00Z', sources: ['wiki:beacon-capabilities'] },
    }));

    expect(answer).not.toMatch(/^Not filed yet: here is what/);
    expect(answer).toMatch(/already ships: Revoke exists today as Kill\.+ Nothing was filed/);
  });
});

describe('one run, one filing (#234)', () => {
  it('refuses a different filing in a run whose automation requires one, and lets its own through', async () => {
    const { automationSchema, missionRunSchema } = await import('@/models/Schema');
    const { wrongFilingForRun } = await import('./fileRecord');
    await db.insert(automationSchema).values({ orgId: 'org_onejob', slug: 'weekly-plan', name: 'Plan', status: 'active', whenConfig: { event: 'plan.requested' } as never, doConfig: { checkMission: 'close-the-gap', requireTool: 'file_plan' } as never });
    const [run] = await db.insert(missionRunSchema).values({ orgId: 'org_onejob', title: 'weekly-plan: Close the gap', brief: 'Plan it.', goal: 'Plan it.', team: [], createdBy: 'scheduled', status: 'running', causedBy: [{ automationSlug: 'weekly-plan', automationRunId: 1 }] } as never).returning({ id: missionRunSchema.id });
    const ctx = { orgId: 'org_onejob', missionRunId: run!.id } as RuntimeContext;

    expect(await wrongFilingForRun(ctx, 'file_feature')).toMatch(/exists to call file_plan/);
    expect(await wrongFilingForRun(ctx, 'file_plan')).toBeUndefined();
    expect(await wrongFilingForRun({ orgId: 'org_onejob' } as RuntimeContext, 'file_feature')).toBeUndefined();
  });
});

describe('a record setup produces waits for setup\'s connector (2026-10-07: a record was filed from a wiki page before GitHub was connected)', () => {
  it('is not filed while a connector the plugin names is unconnected, and the reply says to offer the connection', async () => {
    setup.value = [{ plugin: 'feature-desk', name: 'Feature desk', complete: false, steps: [
      { key: 'connector:github', kind: 'connector', slug: 'github', label: 'Connect github', done: false },
      { key: 'records:feature', kind: 'records', slug: 'feature', label: 'Create the first feature record', done: false },
    ] }];
    try {
      const filingTypes: FilingType[] = await loadFilingTypes(ORG, ['feature']);
      const ctx = {
        orgId: ORG,
        userId: 'user_owner',
        agentSlug: 'product-manager',
        conversationId: 354,
        connectorSources: [],
        objectTypeSlugs: ['feature'],
        filingTypes,
        searchConfig: {},
        harnessConfig: {},
        citationSeq: { current: 0 },
        delegations: new Map(),
        emit: () => {},
      } as unknown as RuntimeContext;
      const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;
      const before = (await db.select({ id: businessObjectSchema.id }).from(businessObjectSchema).where(eq(businessObjectSchema.orgId, ORG))).length;

      const out = String(await fileFeature.invoke(ASK_353));

      expect(out).toMatch(/^Not filed: a feature is read from github, which is not connected yet/);
      expect(out).toContain('offer_connection');

      const after = (await db.select({ id: businessObjectSchema.id }).from(businessObjectSchema).where(eq(businessObjectSchema.orgId, ORG))).length;

      expect(after).toBe(before);
    } finally {
      setup.value = [];
    }
  });

  it('files on the person\'s own word, with the gap written on the record as advice (checks inform, never hard-stop a person)', async () => {
    setup.value = [{ plugin: 'feature-desk', name: 'Feature desk', complete: false, steps: [
      { key: 'connector:github', kind: 'connector', slug: 'github', label: 'Connect github', done: false },
      { key: 'records:feature', kind: 'records', slug: 'feature', label: 'Create the first feature record', done: false },
    ] }];
    try {
      const filingTypes: FilingType[] = await loadFilingTypes(ORG, ['feature']);
      // The person asked for the filing: the turn's intent reads `file`.
      const ctx = { orgId: ORG, userId: 'user_owner', agentSlug: 'product-manager', conversationId: 356, connectorSources: [], objectTypeSlugs: ['feature'], filingTypes, searchConfig: {}, harnessConfig: {}, citationSeq: { current: 0 }, delegations: new Map(), turnIntent: Promise.resolve({ asks: 'file' }), emit: () => {} } as unknown as RuntimeContext;
      const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;

      const out = String(await fileFeature.invoke({ ...ASK_353, title: 'Filed on the person\'s word with GitHub down' }));

      expect(out).not.toMatch(/^Not filed/);
    } finally {
      setup.value = [];
    }
  });

  it('files as before once the connector is connected', async () => {
    setup.value = [{ plugin: 'feature-desk', name: 'Feature desk', complete: false, steps: [
      { key: 'connector:github', kind: 'connector', slug: 'github', label: 'Connect github', done: true },
      { key: 'records:feature', kind: 'records', slug: 'feature', label: 'Create the first feature record', done: false },
    ] }];
    try {
      const filingTypes: FilingType[] = await loadFilingTypes(ORG, ['feature']);
      const ctx = { orgId: ORG, userId: 'user_owner', agentSlug: 'product-manager', conversationId: 355, connectorSources: [], objectTypeSlugs: ['feature'], filingTypes, searchConfig: {}, harnessConfig: {}, citationSeq: { current: 0 }, delegations: new Map(), emit: () => {} } as unknown as RuntimeContext;
      const fileFeature = buildDomainTools(ctx).find(t => t.name === 'file_feature')!;

      const out = String(await fileFeature.invoke(ASK_353));

      expect(out).not.toMatch(/^Not filed: a feature is read from/);
    } finally {
      setup.value = [];
    }
  });
});
