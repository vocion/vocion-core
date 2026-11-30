import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
// A workspace whose incidents read by their own code.
vi.mock('@/services/objects/recordHref', async () => {
  const { recordLinker } = await import('@/libs/workspace/recordHref');
  const links = { workspaceSlug: null, codes: new Map([['incident', 'INC']]) };
  return { recordLinkerForOrg: async () => recordLinker(links), recordLinksForOrg: async () => links };
});

const { db } = await import('@/libs/DB');
const { askSchema, businessObjectSchema, businessObjectTypeSchema, workerRunSchema } = await import('@/models/Schema');
const { followStateOf, followStatuses } = await import('./followStatus');

const ORG = 'org_follow_status';

async function clear() {
  await db.delete(workerRunSchema);
  await db.delete(askSchema);
  await db.delete(businessObjectSchema);
  await db.delete(businessObjectTypeSchema);
}

beforeEach(clear);

afterAll(clear);

describe('where each thing a turn set moving stands (Chris, 2026-09-29)', () => {
  it('names a question without exposing another workspace and preserves its decision status', async () => {
    const rows = await db.insert(askSchema).values([
      { orgId: ORG, kind: 'approval', title: 'Approve this profile?', status: 'approved' },
      { orgId: ORG, kind: 'approval', title: 'Reject this change?', status: 'rejected' },
      { orgId: 'other_workspace', kind: 'input', title: 'Private question', status: 'open' },
    ]).returning({ id: askSchema.id });
    const out = await followStatuses(ORG, rows.map(r => ({ type: 'ask', id: String(r.id) })));

    expect(out[`ask:${rows[0]!.id}`]).toEqual({ state: 'done', label: 'approved', name: 'Approve this profile?' });
    expect(out[`ask:${rows[1]!.id}`]).toEqual({ state: 'failed', label: 'rejected', name: 'Reject this change?' });
    expect(out[`ask:${rows[2]!.id}`]).toBeUndefined();
  });

  it.each([
    ['input', 'awaiting answer'],
    ['approval', 'awaiting approval'],
    ['ruling', 'awaiting decision'],
  ])('an open %s describes what is waiting, not tool completion', async (kind, label) => {
    const [ask] = await db.insert(askSchema).values({ orgId: ORG, kind, title: 'Which client?', status: 'open' }).returning({ id: askSchema.id });

    expect(await followStatuses(ORG, [{ type: 'ask', id: String(ask!.id) }])).toEqual({
      [`ask:${ask!.id}`]: { state: 'waiting', label, name: 'Which client?' },
    });
  });

  it('reads a status word as one of four states a person can read at a glance', () => {
    expect(followStateOf('queued')).toBe('queued');
    expect(followStateOf('running')).toBe('running');
    expect(followStateOf('claimed')).toBe('running');
    expect(followStateOf('completed')).toBe('done');
    expect(followStateOf('failed')).toBe('failed');
    expect(followStateOf('cancelled')).toBe('failed');
  });

  it('a run, an ask and a record each from their own row; a record by its own status, named by its code', async () => {
    const [run] = await db.insert(workerRunSchema).values({ orgId: ORG, agentSlug: 'engineer', status: 'running', input: { task: { task_id: 'relay-31' } } }).returning({ id: workerRunSchema.id });
    const [ask] = await db.insert(askSchema).values({ orgId: ORG, kind: 'approval', title: 'Ship the Kestrel fix?', status: 'open' } as never).returning({ id: askSchema.id });
    const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'incident', label: 'Incident' }).returning({ id: businessObjectTypeSchema.id });
    const [inc] = await db.insert(businessObjectSchema).values({ id: 31, orgId: ORG, typeId: type!.id, title: 'Northwind upload', status: 'active', metadata: { status: 'closed' } }).returning({ id: businessObjectSchema.id });
    const [open] = await db.insert(businessObjectSchema).values({ id: 32, orgId: ORG, typeId: type!.id, title: 'Northwind sign-in', status: 'investigating', metadata: {} }).returning({ id: businessObjectSchema.id });

    const out = await followStatuses(ORG, [
      { type: 'worker_run', id: String(run!.id) },
      { type: 'ask', id: String(ask!.id) },
      { type: 'object', id: String(inc!.id) },
      { type: 'object', id: String(open!.id) },
      { type: 'worker_run', id: '999999' },
    ]);

    expect(out[`worker_run:${run!.id}`]).toEqual({ state: 'running', label: 'running' });
    expect(out[`ask:${ask!.id}`]).toEqual({ state: 'waiting', label: 'awaiting approval', name: 'Ship the Kestrel fix?' });
    // Named as the workspace names it, whatever the client guessed; the status field wins over the row's.
    expect(out['object:31']).toEqual({ state: 'done', label: 'closed', name: 'INC-31' });
    expect(out['object:32']).toEqual({ state: 'running', label: 'investigating', name: 'INC-32' });
    // Not this org's, or not there: no dot rather than a guess.
    expect(out['worker_run:999999']).toBeUndefined();
    expect(await followStatuses('org_other', [{ type: 'worker_run', id: String(run!.id) }])).toEqual({});
  });
});
