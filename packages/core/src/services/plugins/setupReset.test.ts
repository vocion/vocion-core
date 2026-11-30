/**
 * Reset a plugin's setup: the connectors it names are disconnected, the
 * records of the types it names are deleted with their artifacts, and the
 * proposals still waiting to create one are rejected — nothing else. Against
 * the in-memory database, with the finance plugin's own declaration
 * (connectors: finance; records: finance_entity, account_rule).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { and, eq } = await import('drizzle-orm');
const { actionRunSchema, artifactSchema, askSchema, businessObjectSchema, businessObjectTypeSchema, sourceCredentialSchema, sourceDekSchema, sourceInstallSchema } = await import('@/models/Schema');
const { createArtifact } = await import('@/services/ArtifactService');
const { resetSetup } = await import('./setupReset');

const ORG = 'org_setup_reset';
const OTHER = 'org_setup_other';

async function seed(orgId: string) {
  const [entityType] = await db.insert(businessObjectTypeSchema).values({ orgId, slug: 'finance_entity', label: 'Finance entity', schema: { type: 'object', properties: {} } } as never).returning({ id: businessObjectTypeSchema.id });
  const [recipientType] = await db.insert(businessObjectTypeSchema).values({ orgId, slug: 'report_recipient', label: 'Report recipient', schema: { type: 'object', properties: {} } } as never).returning({ id: businessObjectTypeSchema.id });
  const [entity] = await db.insert(businessObjectSchema).values({ orgId, typeId: entityType!.id, title: 'Northwind Holdings LLC', metadata: { slug: 'northwind-holdings' } } as never).returning({ id: businessObjectSchema.id });
  const [recipient] = await db.insert(businessObjectSchema).values({ orgId, typeId: recipientType!.id, title: 'A recipient that stays', metadata: {} } as never).returning({ id: businessObjectSchema.id });
  await createArtifact({ orgId, kind: 'markdown', title: 'Northwind Holdings — chart of accounts', spec: { md: '# Chart of accounts' }, record: { type: 'object', id: String(entity!.id), role: 'chart-of-accounts' }, author: { kind: 'agent', id: 'agent:controller' } } as never);
  const [install] = await db.insert(sourceInstallSchema).values({ orgId, sourceSlug: 'finance', installedBy: 'usr-jamie' } as never).returning({ id: sourceInstallSchema.id });
  const [dek] = await db.insert(sourceDekSchema).values({ orgId, wrappedDek: 'wrapped' } as never).returning({ id: sourceDekSchema.id });
  await db.insert(sourceCredentialSchema).values({ installId: install!.id, displayName: 'Books (seeded)', dekId: dek!.id, ciphertext: 'c', nonce: 'n', authTag: 't' } as never);
  await db.insert(actionRunSchema).values({ orgId, actionId: 'objects.propose_candidate', input: { objectType: 'finance_entity', title: 'Northwind Retail LLC', dedupOn: ['slug'] }, status: 'pending' } as never);
  await db.insert(actionRunSchema).values({ orgId, actionId: 'objects.propose_candidate', input: { objectType: 'report_recipient', title: 'stays pending' }, status: 'pending' } as never);
  // Judged in an earlier setup: the duplicate check would refuse the same record again.
  await db.insert(actionRunSchema).values({ orgId, actionId: 'objects.propose_candidate', input: { objectType: 'account_rule', title: 'Travel goes to 6200', dedupOn: ['slug'] }, status: 'rejected', dedupKey: 'objects.propose_candidate:account_rule:travel' } as never);
  await db.insert(actionRunSchema).values({ orgId, actionId: 'objects.propose_candidate', input: { objectType: 'report_recipient', title: 'a judged recipient' }, status: 'done', dedupKey: 'objects.propose_candidate:report_recipient:judged' } as never);
  // What the plugin's agents had in front of a person: the controller's question about the books (before setup), and a bookkeeper's proposal. Another plugin's agent asked too.
  await db.insert(actionRunSchema).values({ orgId, actionId: 'ask.file', input: { title: 'The books are still unconnected — connect them?', options: ['Connect the books', 'Leave it for now'] }, status: 'pending', invokedBy: 'agent:controller', proposal: { agentSlug: 'controller', confidence: 0.6 } } as never);
  await db.insert(actionRunSchema).values({ orgId, actionId: 'objects.update_meta', input: { objectId: 1, meta: { category: 'travel' } }, status: 'pending', invokedBy: 'agent:bookkeeper' } as never);
  await db.insert(actionRunSchema).values({ orgId, actionId: 'ask.file', input: { title: 'A wiki question' }, status: 'pending', invokedBy: 'agent:wiki-keeper', proposal: { agentSlug: 'wiki-keeper' } } as never);
  await db.insert(askSchema).values({ orgId, kind: 'decision', title: 'Which entity closes first?', agentSlug: 'controller', status: 'open' } as never);
  await db.insert(askSchema).values({ orgId, kind: 'decision', title: 'A question from another plugin', agentSlug: 'wiki-keeper', status: 'open' } as never);
  return { entityId: entity!.id, recipientId: recipient!.id, installId: install!.id };
}

beforeEach(async () => {
  await db.delete(askSchema);
  await db.delete(actionRunSchema);
  await db.delete(artifactSchema);
  await db.delete(businessObjectSchema);
  await db.delete(businessObjectTypeSchema);
  await db.delete(sourceCredentialSchema);
  await db.delete(sourceInstallSchema);
  await db.delete(sourceDekSchema);
});

describe('resetSetup', () => {
  it('disconnects the setup connectors, deletes the setup records with their artifacts, rejects their pending proposals — and nothing else, in no other org', async () => {
    const mine = await seed(ORG);
    const theirs = await seed(OTHER);

    const out = await resetSetup({ orgId: ORG, pluginSlug: 'finance', actor: 'user:usr-jamie' });

    expect(out.disconnected).toEqual([{ connector: 'finance', credentials: 1 }]);
    expect(out.deleted).toEqual([{ type: 'finance_entity', records: 1, artifacts: 1 }]);
    expect(out.rejected).toBe(1);
    expect(out.withdrawn).toEqual({ proposals: 2, asks: 1 });

    // Mine: the entity and its artifact are gone, the recipient stays, the credential is revoked, the entity proposal is rejected.
    expect(await db.select().from(businessObjectSchema).where(and(eq(businessObjectSchema.orgId, ORG), eq(businessObjectSchema.id, mine.entityId)))).toHaveLength(0);
    expect(await db.select().from(businessObjectSchema).where(and(eq(businessObjectSchema.orgId, ORG), eq(businessObjectSchema.id, mine.recipientId)))).toHaveLength(1);
    expect(await db.select().from(artifactSchema).where(eq(artifactSchema.orgId, ORG))).toHaveLength(0);

    const [cred] = await db.select({ revokedAt: sourceCredentialSchema.revokedAt }).from(sourceCredentialSchema).where(eq(sourceCredentialSchema.installId, mine.installId));

    expect(cred!.revokedAt).not.toBeNull();

    const runs = await db.select({ status: actionRunSchema.status, input: actionRunSchema.input }).from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));

    expect(runs.find(r => (r.input as { objectType: string }).objectType === 'finance_entity')!.status).toBe('rejected');
    expect(runs.find(r => (r.input as { objectType: string }).objectType === 'report_recipient' && r.status === 'pending')).toBeDefined();

    // Judged proposals for setup's types no longer answer the duplicate check; one for another type still does.
    const keyed = await db.select({ input: actionRunSchema.input, dedupKey: actionRunSchema.dedupKey }).from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));

    expect(keyed.find(r => (r.input as { objectType: string }).objectType === 'account_rule')!.dedupKey).toBeNull();
    expect(keyed.find(r => (r.input as { title: string }).title === 'a judged recipient')!.dedupKey).toBe('objects.propose_candidate:report_recipient:judged');

    // The plugin's agents' own waiting items are withdrawn; another plugin's agent keeps its question and its proposal.
    expect(runs.filter(r => r.status === 'pending').map(r => (r.input as { title?: string }).title)).toEqual(expect.arrayContaining(['stays pending', 'A wiki question']));
    expect(runs.find(r => (r.input as { title?: string }).title === 'The books are still unconnected — connect them?')!.status).toBe('rejected');

    const asks = await db.select({ title: askSchema.title, status: askSchema.status }).from(askSchema).where(eq(askSchema.orgId, ORG));

    expect(asks.find(a => a.title === 'Which entity closes first?')!.status).toBe('superseded');
    expect(asks.find(a => a.title === 'A question from another plugin')!.status).toBe('open');

    // Theirs: untouched.
    expect(await db.select().from(businessObjectSchema).where(eq(businessObjectSchema.orgId, OTHER))).toHaveLength(2);
    expect(await db.select().from(askSchema).where(and(eq(askSchema.orgId, OTHER), eq(askSchema.status, 'open')))).toHaveLength(2);
    expect(await db.select().from(artifactSchema).where(eq(artifactSchema.orgId, OTHER))).toHaveLength(1);

    const [theirCred] = await db.select({ revokedAt: sourceCredentialSchema.revokedAt }).from(sourceCredentialSchema).where(eq(sourceCredentialSchema.installId, theirs.installId));

    expect(theirCred!.revokedAt).toBeNull();
  });

  it('refuses a plugin that declares no setup', async () => {
    await expect(resetSetup({ orgId: ORG, pluginSlug: 'wiki', actor: 'user:usr-jamie' })).rejects.toThrow(/declares no setup/);
  });
});
