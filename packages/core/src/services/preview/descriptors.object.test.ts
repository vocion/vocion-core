import { describe, expect, it, vi } from 'vitest';
import { recordPreviewParts } from './recordPreview';

vi.mock('@/libs/DB');
vi.mock('@/services/objects/recordHref', () => ({
  recordHref: async (_org: string, ref: { objectType: string | null; id: number }) => `/w/northwind/dashboard/objects/${ref.id}`,
}));

const { db } = await import('@/libs/DB');
const { businessObjectSchema, businessObjectTypeSchema } = await import('@/models/Schema');
await import('./descriptors');
const { resolvePreview } = await import('./registry');

const ORG = 'org_object_preview';

/** A proposal type, cut to the fields a preview reads. */
const PROPOSAL_SCHEMA = {
  type: 'object',
  properties: {
    title: { 'type': 'string', 'x-display': { hidden: true } },
    summary: { 'type': 'string', 'x-display': { label: 'Summary', role: 'prose', order: 0 } },
    approach: { 'type': 'string', 'x-display': { label: 'The approach', role: 'prose', order: 2 } },
    deliverables: { 'type': 'array', 'items': { type: 'object', properties: { statement: { type: 'string' } } }, 'x-display': { label: 'Deliverables', role: 'prose', format: 'steps', order: 5 } },
    stage: { 'type': 'string', 'enum': ['draft', 'sent', 'accepted'], 'x-display': { label: 'Stage', format: 'badge', group: 'Pipeline' } },
    client: { type: 'string' },
    budgetCents: { type: 'integer' },
  },
};

const META = {
  title: 'Catalogue refresh for Contoso Supply',
  summary: 'Rebuild the catalogue so a buyer finds a part in two clicks.',
  approach: 'Start from the ten most-searched parts and design the catalogue around them.',
  deliverables: [{ statement: 'A search box on every catalogue page.' }, { statement: 'One page per part family.', met: true }],
  stage: 'sent',
  client: 'contoso-supply',
  budgetCents: 400,
};

describe('a record\'s preview reads the record (journey 4, 2026-09-28: "No text was synced" over record #214)', () => {
  it('leads with the type\'s prose fields in order, a list field as a list, and the short facts badges first', () => {
    const parts = recordPreviewParts({ id: 1, title: META.title, status: 'approved', createdAt: null, meta: META }, PROPOSAL_SCHEMA);

    expect(parts.body).toBe([
      '**Summary**\n\nRebuild the catalogue so a buyer finds a part in two clicks.',
      '**The approach**\n\nStart from the ten most-searched parts and design the catalogue around them.',
      '**Deliverables**\n\n- A search box on every catalogue page.\n- One page per part family. — met',
    ].join('\n\n'));
    expect(parts.facts[0]).toEqual({ label: 'Stage', value: 'sent' });
    expect(parts.facts).toContainEqual({ label: 'Client', value: 'contoso-supply' });
    // Money and ids are the record page's job, not a glance.
    expect(parts.facts.map(f => f.label)).not.toContain('Budget cents');
  });

  it('reads a type that declares no prose from its long strings', () => {
    const long = 'A paragraph that is plainly words a person reads rather than a short fact, long enough to be one.';
    const parts = recordPreviewParts({ id: 1, title: 'x', status: null, createdAt: null, meta: { note: long } }, { properties: { note: { type: 'string' } } });

    expect(parts.body).toBe(`**Note**\n\n${long}`);
  });

  it('resolves an object ref to its record: title, summary, approach, deliverables, stage and its record view', async () => {
    const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'proposal', label: 'Proposal', schema: PROPOSAL_SCHEMA } as never).returning({ id: businessObjectTypeSchema.id });
    const [row] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: type!.id, title: META.title, status: 'approved', metadata: META } as never).returning({ id: businessObjectSchema.id });
    const doc = await resolvePreview({ type: 'object', id: String(row!.id) }, { orgId: ORG, userId: null });

    expect(doc.unresolved).toBeUndefined();
    expect(doc.title).toBe(META.title);
    expect(doc.sourceLabel).toBe('Proposal');
    expect(doc.body).toContain('**Summary**');
    expect(doc.body).toContain('**The approach**');
    expect(doc.body).toContain('- A search box on every catalogue page.');
    expect(doc.facts).toEqual(expect.arrayContaining([{ label: 'Stage', value: 'sent' }, { label: 'Status', value: 'approved' }]));
    // Its versions, the way an artifact's preview shows them (backlog 035).
    expect(doc.facts).toEqual(expect.arrayContaining([{ label: 'Version', value: 'v1' }]));
    // A first version has no history worth a link; the version fact says it.
    expect(doc.body).not.toContain('History —');
    expect(doc.href).toBe(`/w/northwind/dashboard/objects/${row!.id}`);
    // The header already offers "Open record": no second label.
    expect(doc.hrefLabel).toBeUndefined();
    // A proposal is not a thing owed: no verbs.
    expect(doc.lifecycle).toBeUndefined();
  });

  it('gives a thing owed its verbs and its age, and drops the bare "Open record" the header already offers (2026-10-23)', async () => {
    const schema = { 'type': 'object', 'x-owed': true, 'properties': { owed_action: { type: 'string', description: 'The touch owed' }, channel: { type: 'string' } } };
    const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'follow-up', label: 'Follow-Up', schema } as never).returning({ id: businessObjectTypeSchema.id });
    const [row] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: type!.id, title: 'Send a note to Dana at Kestrel Capital', status: 'active', metadata: { owed_action: 'A short note with the deck we promised and a 30-minute ask.', channel: 'email' }, createdAt: new Date('2026-07-16T12:00:00Z') } as never).returning({ id: businessObjectSchema.id });
    const doc = await resolvePreview({ type: 'object', id: String(row!.id) }, { orgId: ORG, userId: null });

    expect(doc.lifecycle).toEqual({ objectType: 'follow-up', status: 'active' });
    expect(doc.facts?.[0]?.label).toBe('Opened');
    expect(doc.facts?.[0]?.value).toMatch(/^opened on /);
    // The row's status is the verbs' to show, not a fact.
    expect(doc.facts?.map(f => f.label)).not.toContain('Status');
    expect(doc.hrefLabel).toBeUndefined();
    expect(doc.href).toBe(`/w/northwind/dashboard/objects/${row!.id}`);
  });

  it('offers no verbs on a type that did not say its records are owed', async () => {
    const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'company', label: 'Company', schema: { type: 'object', properties: { domain: { type: 'string' } } } } as never).returning({ id: businessObjectTypeSchema.id });
    const [row] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: type!.id, title: 'Contoso Supply', metadata: { domain: 'contoso.example' } } as never).returning({ id: businessObjectSchema.id });
    const doc = await resolvePreview({ type: 'object', id: String(row!.id) }, { orgId: ORG, userId: null });

    expect(doc.lifecycle).toBeUndefined();
  });
});
