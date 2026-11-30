import { afterEach, describe, expect, it, vi } from 'vitest';
import { REQUEST_STATUS_SCHEMA } from '@/libs/objects/requestStatuses.fixture';
import { markStatus, statusSnapshot } from './statusField';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { businessObjectSchema, businessObjectTypeSchema, eventLogSchema } = await import('@/models/Schema');
const { eq } = await import('drizzle-orm');

/**
 * One writer per transition, on the record (Chris, 2026-10-02): a writer
 * names what happened, and the record's type says which status that is.
 */

const ORG = 'org_status_field';
const SCHEMA = REQUEST_STATUS_SCHEMA;

async function record(meta: Record<string, unknown>, schema: unknown = SCHEMA, slug = 'request'): Promise<number> {
  const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: `${slug}-${Math.random().toString(36).slice(2, 8)}`, label: slug, schema: schema as Record<string, unknown> }).returning({ id: businessObjectTypeSchema.id });
  const [row] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: type!.id, title: 'A request', status: 'active', metadata: meta }).returning({ id: businessObjectSchema.id });
  return row!.id;
}

async function metaOf(id: number): Promise<Record<string, unknown>> {
  const [row] = await db.select({ meta: businessObjectSchema.metadata }).from(businessObjectSchema).where(eq(businessObjectSchema.id, id));
  return (row?.meta ?? {}) as Record<string, unknown>;
}

afterEach(async () => {
  await db.delete(eventLogSchema).where(eq(eventLogSchema.orgId, ORG));
  await db.delete(businessObjectSchema).where(eq(businessObjectSchema.orgId, ORG));
  await db.delete(businessObjectTypeSchema).where(eq(businessObjectTypeSchema.orgId, ORG));
});

describe('markStatus', () => {
  it('raises record.status_marked once per write, with the type, the value, the group and the sentence (backlog 057)', async () => {
    const id = await record({ status: 'in_review' });

    await markStatus(ORG, id, 'approval_waits', { line: 'Review passed 8 of 8; the sign-off waits on a person.', at: '2026-10-04T23:00:00.000Z' });
    await markStatus(ORG, id, 'approval_waits', { line: 'Review passed 8 of 8; the sign-off waits on a person.', at: '2026-10-04T23:00:00.000Z' });

    const events = await db.select({ type: eventLogSchema.type, payload: eventLogSchema.payload }).from(eventLogSchema).where(eq(eventLogSchema.orgId, ORG));
    const marked = events.filter(e => e.type === 'record.status_marked');

    expect(marked).toHaveLength(1);
    expect(marked[0]!.payload).toMatchObject({ recordId: id, field: 'status', value: 'awaiting_approval', groupRole: 'progress', needsYou: true, transition: 'approval_waits', line: 'Review passed 8 of 8; the sign-off waits on a person.', at: '2026-10-04T23:00:00.000Z' });
    expect(typeof (marked[0]!.payload as { typeSlug?: unknown }).typeSlug).toBe('string');
  });

  it('writes the value the type gives the transition, with its line and time', async () => {
    const id = await record({ state: 'building', status: 'in_review' });

    await expect(markStatus(ORG, id, 'approval_waits', { line: 'Review passed 8 of 8; the sign-off waits on a person.', at: '2026-10-02T05:31:31.000Z' })).resolves.toBe('awaiting_approval');
    expect(await metaOf(id)).toMatchObject({ state: 'building', status: 'awaiting_approval', statusLine: 'Review passed 8 of 8; the sign-off waits on a person.', statusAt: '2026-10-02T05:31:31.000Z' });
  });

  it('writes nothing for a transition the type does not declare, or a type with no status', async () => {
    const id = await record({ status: 'building' });
    const plain = await record({ state: 'x' }, { type: 'object', properties: { state: { type: 'string' } } }, 'note');

    await expect(markStatus(ORG, id, 'checking')).resolves.toBeNull();
    await expect(markStatus(ORG, plain, 'building')).resolves.toBeNull();
    expect(await metaOf(id)).toEqual({ status: 'building' });
    expect(await metaOf(plain)).toEqual({ state: 'x' });
  });

  it('never moves a finished request back into the work unless a person reopens it (FE-224)', async () => {
    const id = await record({ state: 'delivered', status: 'delivered', deliveredAt: '2026-10-02T03:19:08Z' });

    await expect(markStatus(ORG, id, 'changes', { line: 'Review sent it back: 0 of 3 criteria met.' })).resolves.toBeNull();
    expect((await metaOf(id)).status).toBe('delivered');
    await expect(markStatus(ORG, id, 'building', { line: 'Back in the works.', reopen: true })).resolves.toBe('building');
  });

  it('leaves a finished request as it is when asked to keep it', async () => {
    const id = await record({ status: 'confirmed' });

    await expect(markStatus(ORG, id, 'delivered', { keepFinished: true })).resolves.toBeNull();
    expect((await metaOf(id)).status).toBe('confirmed');
  });

  it('writes nothing when it already reads so, in the same words', async () => {
    const id = await record({ status: 'awaiting_approval', statusLine: 'Review passed 8 of 8.', statusAt: '2026-10-01T00:00:00.000Z' });

    await expect(markStatus(ORG, id, 'approval_waits', { line: 'Review passed 8 of 8.' })).resolves.toBeNull();
    expect((await metaOf(id)).statusAt).toBe('2026-10-01T00:00:00.000Z');
  });

  it('snapshots the status for an Undo to write back', async () => {
    const id = await record({ status: 'deciding', statusLine: 'Filed; the card is waiting on a person (ACT-1).' });

    await expect(statusSnapshot(ORG, id)).resolves.toEqual({ status: 'deciding', statusLine: 'Filed; the card is waiting on a person (ACT-1).', statusAt: null });
  });
});
