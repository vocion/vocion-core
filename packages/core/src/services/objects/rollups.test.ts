import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { businessObjectSchema, businessObjectTypeSchema } = await import('@/models/Schema');
const { eq } = await import('drizzle-orm');
const { readRollupDeclarations, recomputeRollups } = await import('./rollups');

// An engagement's cost is the sum over its jobs; an invoice's is the sum over
// the jobs it bills. Neither can be a page stat, so both are materialised onto
// the parent when a job changes — from a declaration in the parent's type
// file, never from anything core knows about engagements.

const ORG = 'org_rollups';
const typeIds: Record<string, number> = {};
const dirs: string[] = [];
let prevPath: string | undefined;

async function seedType(slug: string): Promise<void> {
  const [row] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug, label: slug }).returning({ id: businessObjectTypeSchema.id });
  typeIds[slug] = row!.id;
}

async function seedObject(type: string, title: string, metadata: Record<string, unknown>, orgId = ORG): Promise<number> {
  const [row] = await db.insert(businessObjectSchema).values({ orgId, typeId: typeIds[type]!, title, metadata }).returning({ id: businessObjectSchema.id });
  return row!.id;
}

async function metaOf(id: number): Promise<Record<string, unknown>> {
  const [row] = await db.select({ metadata: businessObjectSchema.metadata }).from(businessObjectSchema).where(eq(businessObjectSchema.id, id));
  return row!.metadata ?? {};
}

const ENGAGEMENT_ROLLUPS = [
  { parentType: 'engagement', rollup: { field: 'actualCents', from: { type: 'job', by: 'engagementId' }, sum: 'actualCents' } },
  { parentType: 'engagement', rollup: { field: 'estimateCents', from: { type: 'job', by: 'engagementId' }, sum: 'estimateCents' } },
  { parentType: 'engagement', rollup: { field: 'jobCount', from: { type: 'job', by: 'engagementId' } } },
];
const INVOICE_ROLLUPS = [
  { parentType: 'invoice', rollup: { field: 'actualCents', from: { type: 'job', ids: 'jobIds' }, sum: 'actualCents' } },
];

beforeEach(async () => {
  prevPath = process.env.WORKSPACE_PATH;
  await db.delete(businessObjectSchema);
  await db.delete(businessObjectTypeSchema);
  for (const slug of ['engagement', 'job', 'invoice']) {
    await seedType(slug);
  }
});

afterEach(() => {
  if (prevPath === undefined) {
    delete process.env.WORKSPACE_PATH;
  } else {
    process.env.WORKSPACE_PATH = prevPath;
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('recomputeRollups', () => {
  it('sums and counts an engagement\'s jobs through the job\'s engagementId, from scratch, and stamps when', async () => {
    const engagement = await seedObject('engagement', 'Kestrel Capital site rebuild', { kind: 'fixed-fee' });
    const other = await seedObject('engagement', 'Something else', {});
    const j1 = await seedObject('job', 'Index the table', { engagementId: engagement, estimateCents: 500, actualCents: 420 });
    await seedObject('job', 'Add the cache', { engagementId: engagement, estimateCents: 300 }); // no actual yet
    await seedObject('job', 'Elsewhere', { engagementId: other, actualCents: 999 });
    const now = new Date('2026-09-20T12:00:00Z');

    const written = await recomputeRollups({ orgId: ORG, childType: 'job', childId: j1, declarations: ENGAGEMENT_ROLLUPS, now });

    expect(written).toEqual([{ type: 'engagement', id: engagement, fields: { actualCents: 420, estimateCents: 800, jobCount: 2 } }]);
    expect(await metaOf(engagement)).toEqual({ kind: 'fixed-fee', actualCents: 420, estimateCents: 800, jobCount: 2, rollupsUpdatedAt: '2026-09-20T12:00:00.000Z' });
    // The other engagement was not touched.
    expect(await metaOf(other)).toEqual({});

    // Recomputed, not incremented: the same call lands the same figure.
    await recomputeRollups({ orgId: ORG, childType: 'job', childId: j1, declarations: ENGAGEMENT_ROLLUPS, now });

    expect((await metaOf(engagement)).actualCents).toBe(420);
  });

  it('reaches an invoice through the invoice\'s own jobIds list', async () => {
    const j1 = await seedObject('job', 'a', { actualCents: 100 });
    const j2 = await seedObject('job', 'b', { actualCents: 250 });
    const j3 = await seedObject('job', 'c', { actualCents: 9000 });
    const invoice = await seedObject('invoice', 'INV 2026-09', { jobIds: [j1, j2] });
    const unrelated = await seedObject('invoice', 'INV 2026-08', { jobIds: [j3] });

    const written = await recomputeRollups({ orgId: ORG, childType: 'job', childId: j2, declarations: INVOICE_ROLLUPS });

    expect(written).toEqual([{ type: 'invoice', id: invoice, fields: { actualCents: 350 } }]);
    expect((await metaOf(invoice)).actualCents).toBe(350);
    expect((await metaOf(unrelated)).actualCents).toBeUndefined();
  });

  it('a child that points nowhere, or a declaration for another type, writes nothing', async () => {
    const orphan = await seedObject('job', 'orphan', { actualCents: 5 });
    const pointing = await seedObject('job', 'ghost', { engagementId: 999_999, actualCents: 5 });

    expect(await recomputeRollups({ orgId: ORG, childType: 'job', childId: orphan, declarations: [...ENGAGEMENT_ROLLUPS, ...INVOICE_ROLLUPS] })).toEqual([]);
    expect(await recomputeRollups({ orgId: ORG, childType: 'job', childId: pointing, declarations: ENGAGEMENT_ROLLUPS })).toEqual([]);
    expect(await recomputeRollups({ orgId: ORG, childType: 'engagement', childId: orphan, declarations: ENGAGEMENT_ROLLUPS })).toEqual([]);
    expect(await recomputeRollups({ orgId: ORG, childType: 'job', childId: orphan, declarations: [] })).toEqual([]);
  });

  it('never crosses an org', async () => {
    const engagement = await seedObject('engagement', 'ours', {});
    const [otherType] = await db.insert(businessObjectTypeSchema).values({ orgId: 'org_other', slug: 'job', label: 't' }).returning({ id: businessObjectTypeSchema.id });
    const [theirs] = await db.insert(businessObjectSchema).values({ orgId: 'org_other', typeId: otherType!.id, title: 'theirs', metadata: { engagementId: engagement, actualCents: 777 } }).returning({ id: businessObjectSchema.id });
    const ours = await seedObject('job', 'ours', { engagementId: engagement, actualCents: 1 });

    await recomputeRollups({ orgId: ORG, childType: 'job', childId: ours, declarations: ENGAGEMENT_ROLLUPS });

    expect((await metaOf(engagement)).actualCents).toBe(1);
    expect(await recomputeRollups({ orgId: ORG, childType: 'job', childId: theirs!.id, declarations: ENGAGEMENT_ROLLUPS })).toEqual([]);
  });
});

describe('readRollupDeclarations', () => {
  it('reads the mounted workspace\'s own type files, and nothing from a plugin that declares none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollups-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'workspace.yaml'), 'version: 1\norgId: t\nname: t\nplugins: [wiki]\n');
    mkdirSync(join(dir, 'objects', 'engagement'), { recursive: true });
    writeFileSync(join(dir, 'objects', 'engagement', 'type.yaml'), 'slug: engagement\nlabel: Engagement\nrollups:\n  - {field: spend, from: {type: job, by: engagementId}, sum: actualCents}\n  - {field: reworkJobCount, from: {type: job, by: engagementId}, where: {field: status, in: [rejected, abandoned]}}\n');
    process.env.WORKSPACE_PATH = dir;

    const decls = await readRollupDeclarations(ORG);

    expect(decls).toEqual([
      { parentType: 'engagement', rollup: { field: 'spend', from: { type: 'job', by: 'engagementId' }, sum: 'actualCents' } },
      { parentType: 'engagement', rollup: { field: 'reworkJobCount', from: { type: 'job', by: 'engagementId' }, where: { field: 'status', in: ['rejected', 'abandoned'] } } },
    ]);
  });

  it('a plugin on the project row that this core no longer ships declares nothing, and does not throw', async () => {
    delete process.env.WORKSPACE_PATH;
    const { projectSchema, tenantAccountSchema } = await import('@/models/Schema');
    await db.insert(tenantAccountSchema).values({ id: 'acct-rollups', name: 'Northwind', slug: 'northwind-rollups' }).onConflictDoNothing();
    await db.insert(projectSchema).values({ id: 'proj_rollups', accountId: 'acct-rollups', slug: 'northwind-rollups', name: 'Northwind', enabledPlugins: ['retired-plugin', 'wiki'] }).onConflictDoNothing();

    expect(await readRollupDeclarations('proj_rollups')).toEqual([]);
  });

  it('is empty with nothing mounted and nothing on the project', async () => {
    delete process.env.WORKSPACE_PATH;

    expect(await readRollupDeclarations(ORG)).toEqual([]);
  });
});

describe('rollups that are not sums', () => {
  it('counts only the children a `where` keeps, so rework sits beside total spend on one record', async () => {
    const engagement = await seedObject('engagement', 'Rename the export button', {});
    const kept = await seedObject('job', 'The one that landed', { engagementId: engagement, actualCents: 1185 });
    await db.update(businessObjectSchema).set({ status: 'accepted' }).where(eq(businessObjectSchema.id, kept));
    for (const [title, cents, status] of [['Attempt one', 0, 'rejected'], ['Attempt two', 41, 'rejected'], ['Attempt three', 1186, 'abandoned']] as const) {
      const id = await seedObject('job', title, { engagementId: engagement, actualCents: cents });
      await db.update(businessObjectSchema).set({ status }).where(eq(businessObjectSchema.id, id));
    }
    const declarations = [
      { parentType: 'engagement', rollup: { field: 'actualCents', from: { type: 'job', by: 'engagementId' }, sum: 'actualCents' } },
      { parentType: 'engagement', rollup: { field: 'reworkCents', from: { type: 'job', by: 'engagementId' }, sum: 'actualCents', where: { field: 'status', in: ['rejected', 'abandoned'] } } },
      { parentType: 'engagement', rollup: { field: 'reworkJobCount', from: { type: 'job', by: 'engagementId' }, where: { field: 'status', in: ['rejected', 'abandoned'] } } },
    ];

    await recomputeRollups({ orgId: ORG, childType: 'job', childId: kept, declarations });
    const meta = await metaOf(engagement);

    // Everything it took, and the part of it that bought nothing.
    expect(meta.actualCents).toBe(2412);
    expect(meta.reworkCents).toBe(1227);
    expect(meta.reworkJobCount).toBe(3);
  });

  it('writes the earliest child date, through a link the CHILD holds as a list', async () => {
    const engagement = await seedObject('engagement', 'Send a link by email', { askedAt: '2026-09-21T00:00:00Z' });
    const other = await seedObject('engagement', 'Something else', {});
    await seedObject('invoice', 'Second invoice for the same work', { engagementIds: [engagement], issuedAt: '2026-09-21T14:37:06.740Z' });
    const first = await seedObject('invoice', 'First invoice', { engagementIds: [engagement, other], issuedAt: '2026-09-21T14:30:55.542Z' });
    const declarations = [{ parentType: 'engagement', rollup: { field: 'firstBilledAt', from: { type: 'invoice', inList: 'engagementIds' }, min: 'issuedAt' } }];

    const written = await recomputeRollups({ orgId: ORG, childType: 'invoice', childId: first, declarations });

    // Both engagements the invoice names are recomputed, and each takes the
    // EARLIEST invoice that carried it: the first bill, not the latest
    // reissue of the same work.
    expect(written.map(w => w.id).sort()).toEqual([engagement, other].sort());
    expect((await metaOf(engagement)).firstBilledAt).toBe('2026-09-21T14:30:55.542Z');
    expect((await metaOf(other)).firstBilledAt).toBe('2026-09-21T14:30:55.542Z');
  });

  it('leaves the date unwritten rather than null when no child carries one', async () => {
    const engagement = await seedObject('engagement', 'Not billed yet', { kind: 'gap' });
    const invoice = await seedObject('invoice', 'A draft invoice with no date', { engagementIds: [engagement] });
    const declarations = [{ parentType: 'engagement', rollup: { field: 'firstBilledAt', from: { type: 'invoice', inList: 'engagementIds' }, min: 'issuedAt' } }];

    await recomputeRollups({ orgId: ORG, childType: 'invoice', childId: invoice, declarations });

    // An empty cell says "has not been billed"; a null would say "billed at no
    // time", and the page would have to guess which.
    expect(await metaOf(engagement)).not.toHaveProperty('firstBilledAt');
    expect((await metaOf(engagement)).kind).toBe('gap');
  });
});
