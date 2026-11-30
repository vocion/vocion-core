/**
 * A record is born under the reference the person named (2026-10-01, run 2).
 *
 * Two records were filed under one offering when the person named another;
 * the read after filing moved the reference, but the story kept the wrong
 * name. A typed filing tool now reads the person's words before it writes: a
 * confident read naming another record files nothing yet and tells the filer
 * which, so its next call writes the record, story and all, under the right
 * one. Against PGlite, the fictional `feature` type of `fileRecord.fixture.ts`
 * (its `x-reference-read` on `offering`), and an injected judge. Every name
 * is invented.
 */
import type { RuntimeContext } from '../types';
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { storedFeatureType } from './fileRecord.fixture';

vi.mock('@/libs/DB');

const verdict = vi.hoisted(() => ({ current: { match: null as string | null, confidence: 0, quote: '' }, asked: [] as string[] }));

vi.mock('@/libs/llm', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    ...real,
    buildChatModelForOrg: async () => ({
      bindTools: () => ({
        invoke: async (messages: Array<{ content: string }>) => {
          verdict.asked.push(String(messages[1]?.content ?? ''));
          return { tool_calls: [{ name: 'report_reference', args: verdict.current }] };
        },
      }),
    }),
  };
});
vi.mock('@/services/budget/chargeModelCall', () => ({ chargeModelCall: async () => undefined }));

const { db } = await import('@/libs/DB');
const { businessObjectSchema, businessObjectTypeSchema, conversationMessageSchema, conversationSchema, trustRuleSchema } = await import('@/models/Schema');
const { and, eq } = await import('drizzle-orm');
const { loadFilingTypes, namesOf } = await import('./fileRecord');
const { buildDomainTools } = await import('./registry');

const ORG = 'org_file_reference';
const dirs: string[] = [];
let conversationId = 0;

beforeAll(async () => {
  const feature = storedFeatureType(dirs);
  await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'feature', label: feature.label, schema: feature.schema });
  const [offering] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'offering', label: 'Offering', schema: { type: 'object' } }).returning();
  await db.insert(businessObjectSchema).values([
    { orgId: ORG, typeId: offering!.id, title: 'HarborSend', status: 'active', metadata: { slug: 'harbor', name: 'HarborSend', aliases: ['Harbor', 'Harbor Docs'] } },
    { orgId: ORG, typeId: offering!.id, title: 'Lantern', status: 'active', metadata: { slug: 'lantern', name: 'Lantern' } },
  ]);
  await db.insert(trustRuleSchema).values({ orgId: ORG, actionId: 'objects.propose_candidate.feature', threshold: 0.5, enabled: 'true' } as never);
  const [conv] = await db.insert(conversationSchema).values({ orgId: ORG, agentSlug: 'product-manager', title: 'View count', createdBy: 'usr_owner' } as never).returning({ id: conversationSchema.id });
  conversationId = conv!.id;
  await db.insert(conversationMessageSchema).values({ conversationId, role: 'user', content: 'On Harbor\'s document page, show how many times the document has been viewed, next to its title.' } as never);
});

afterAll(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

const ASK = {
  kind: 'gap',
  outcome: 'A sender sees how many times a document was viewed, beside its title.',
  story: 'As someone who shared a document, I want to see how often it was viewed, so I know it was read.',
  body: 'Show the view count next to the document title.',
  acceptance: [{ statement: 'a' }, { statement: 'b' }, { statement: 'c' }],
  mainRisk: 'Counting views on the public viewer route.',
  visuals: { surfaceUrl: 'https://harbor.example/documents/1' },
  whyNote: 'The document page shows no view count today.',
  gapCheck: { finding: 'add', how: 'The document page shows the title and no count.', checkedAt: '2026-10-01T14:00:00Z', sources: ['https://harbor.example/documents/1'] },
  why: ['user_request'],
  sizeClass: 'minor',
  confidence: 0.9,
  rationale: 'Asked for in chat.',
};

async function fileFeatureTool() {
  const filingTypes = await loadFilingTypes(ORG, ['feature']);
  const ctx = {
    orgId: ORG,
    userId: 'usr_owner',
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
  return buildDomainTools(ctx).find(t => t.name === 'file_feature')!;
}

async function featureTitled(title: string) {
  const rows = await db
    .select({ metadata: businessObjectSchema.metadata })
    .from(businessObjectSchema)
    .innerJoin(businessObjectTypeSchema, eq(businessObjectTypeSchema.id, businessObjectSchema.typeId))
    .where(and(eq(businessObjectSchema.orgId, ORG), eq(businessObjectTypeSchema.slug, 'feature'), eq(businessObjectSchema.title, title)));
  return rows[0]?.metadata as Record<string, unknown> | undefined;
}

describe('the offering a filer picks from is named, not a bare slug', () => {
  it('lists each offering with what it is called, so the first call is the right one', async () => {
    const filingTypes = await loadFilingTypes(ORG, ['feature']);
    const offering = filingTypes[0]!.properties.offering!;

    expect(offering.enum).toEqual(['harbor', 'lantern']);
    expect(offering.description).toContain('by slug: harbor (HarborSend, also Harbor Docs), lantern.');
  });

  it('names a record by its title and short names, each once, never its own slug again, and leaves long text out', () => {
    expect(namesOf('send', 'HarborSend', { name: 'HarborSend', aliases: ['Harbor', 'harbor.example'], tagline: 'x'.repeat(80) }, ['name', 'aliases', 'tagline'])).toBe('HarborSend, also Harbor, harbor.example');
    expect(namesOf('lantern', 'Lantern', {}, ['name'])).toBeNull();
    expect(namesOf('slate', 'slate', {}, [])).toBeNull();
  });
});

describe('file_feature reads the person\'s words before it writes', () => {
  it('files nothing under the wrong offering, says which one they named, and the next call is born right', async () => {
    verdict.current = { match: 'harbor', confidence: 0.95, quote: 'On Harbor\'s document page' };
    const tool = await fileFeatureTool();

    const first = String(await tool.invoke({ ...ASK, title: 'View count next to the title', offering: 'lantern' }));

    expect(first).toBe('Not filed yet: the person\'s words name HarborSend (offering: harbor), not Lantern (lantern), as the one this is for. They said: "On Harbor\'s document page". Call file_feature again with offering: harbor, and write the title and story for HarborSend. If you are sure they meant another, call it again as it was and it is filed.');
    expect(await featureTitled('View count next to the title')).toBeUndefined();
    expect(verdict.asked.at(-1)).toContain('> On Harbor\'s document page');

    const second = String(await tool.invoke({ ...ASK, title: 'View count next to the title', offering: 'harbor' }));

    expect(second).toMatch(/is DONE: filed as [A-Z]{2,5}-\d+/);
    expect(await featureTitled('View count next to the title')).toMatchObject({ offering: 'harbor' });
  });

  it('files at once when the read agrees, is unsure, or the filer was already told this turn', async () => {
    verdict.current = { match: 'harbor', confidence: 0.95, quote: 'Harbor' };

    expect(String(await (await fileFeatureTool()).invoke({ ...ASK, title: 'Agrees', offering: 'harbor' }))).toMatch(/is DONE/);

    verdict.current = { match: 'harbor', confidence: 0.5, quote: '' };

    expect(String(await (await fileFeatureTool()).invoke({ ...ASK, title: 'Unsure', offering: 'lantern' }))).toMatch(/is DONE/);

    verdict.current = { match: 'harbor', confidence: 0.95, quote: 'Harbor' };
    const tool = await fileFeatureTool();

    expect(String(await tool.invoke({ ...ASK, title: 'Insists', offering: 'lantern' }))).toMatch(/^Not filed yet/);
    expect(String(await tool.invoke({ ...ASK, title: 'Insists', offering: 'lantern' }))).toMatch(/is DONE/);
    expect(await featureTitled('Insists')).toMatchObject({ offering: 'lantern' });
  });
});
