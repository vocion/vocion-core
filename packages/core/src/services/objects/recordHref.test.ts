import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { businessObjectTypeSchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { recordCodeFrom } = await import('@/libs/workspace/recordHref');
const { recordHref, recordLinkerForOrg, recordLinksForOrg } = await import('./recordHref');

const ORG = 'proj_record_href';

beforeAll(async () => {
  await db.insert(tenantAccountSchema).values({ id: 'acct-record-href', name: 'Northwind', slug: 'northwind-links' });
  await db.insert(projectSchema).values({ id: ORG, accountId: 'acct-record-href', slug: 'Northwind-Ops', name: 'Northwind Ops' });
  await db.insert(businessObjectTypeSchema).values({ orgId: ORG, projectId: ORG, slug: 'incident', label: 'Incident', schema: { 'x-code': 'INC' } });
});

describe('recordHref (server)', () => {
  it('reads the org\'s slug: every record opens the record view, in the workspace', async () => {
    expect(await recordHref(ORG, { objectType: 'incident', id: 12 })).toBe('/w/northwind-ops/dashboard/objects/12');
    expect(await recordHref(ORG, { objectType: null, id: 52 })).toBe('/w/northwind-ops/dashboard/objects/52');

    const link = await recordLinkerForOrg(ORG);

    expect(link({ objectType: 'deal', id: 41 })).toBe('/w/northwind-ops/dashboard/objects/41');
  });

  it('reads the org\'s type codes, so the same links name a record by its code', async () => {
    const links = await recordLinksForOrg(ORG);

    expect(links.workspaceSlug).toBe('Northwind-Ops');
    expect(recordCodeFrom(links, { objectType: 'incident', id: 7 })).toBe('INC-7');
  });

  it('leaves the link bare for an org it cannot find', async () => {
    expect(await recordHref('proj_missing', { objectType: 'incident', id: 12 })).toBe('/dashboard/objects/12');
  });
});
