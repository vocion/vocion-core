/**
 * A connector whose vendor lists only a recent window (`windowedListing`:
 * Google Play returns the last week of reviews) never has its documents
 * deleted by a full run, because what the run did not see is not gone. A
 * connector that lists everything still does.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/SourceCredentialService', () => ({
  getCredentialsForConnector: vi.fn(async () => undefined),
}));
vi.mock('@/services/IngestionService', () => ({
  ensureSource: vi.fn(async () => ({ sourceId: 1, orgId: 'org', sourceSlug: 'kb' })),
  markSourceSynced: vi.fn(async () => {}),
  deleteDocumentsGoneFromSource: vi.fn(async () => ({ deleted: 3 })),
  ingestDocument: vi.fn(async () => ({ status: 'created', documentId: 1, chunks: 1, contentHash: 'h' })),
}));

const { z } = await import('zod');
const { db } = await import('@/libs/DB');
const { knowledgeDocumentSchema, knowledgeSourceSchema, sourceSyncCheckpointSchema } = await import('@/models/Schema');
const { registerConnector } = await import('@/libs/sources/registry');
const { deleteDocumentsGoneFromSource } = await import('@/services/IngestionService');
const { runSync } = await import('@/services/SourceSyncService');

const ORG = 'org_sync_windowed';

for (const windowedListing of [true, false]) {
  registerConnector({
    slug: `windowed-fixture-${windowedListing}`,
    name: 'Windowed fixture',
    description: 'test',
    icon: 'File',
    authKind: 'none',
    configSchema: z.object({}).passthrough(),
    windowedListing,
    async* sync() {
      yield { externalId: 'review:recent', content: 'A review from this week.' };
    },
  });
}

async function seedSource(connector: string): Promise<number> {
  const [row] = await db
    .insert(knowledgeSourceSchema)
    .values({ orgId: ORG, slug: connector, kind: 'plugin', configJson: { _connector: connector } })
    .returning({ id: knowledgeSourceSchema.id });
  return row!.id;
}

async function clean(): Promise<void> {
  await db.delete(sourceSyncCheckpointSchema);
  await db.delete(knowledgeDocumentSchema);
  await db.delete(knowledgeSourceSchema);
}

beforeEach(async () => {
  await clean();
  vi.clearAllMocks();
});

afterAll(clean);

describe('a full run of a connector that lists only a window', () => {
  it('deletes nothing, however little it saw', async () => {
    const sourceId = await seedSource('windowed-fixture-true');
    const result = await runSync({ orgId: ORG, sourceId, incremental: false });

    expect(result.created).toBe(1);
    expect(result.tombstoned).toBe(0);
    expect(deleteDocumentsGoneFromSource).not.toHaveBeenCalled();
  });

  it('while a connector that lists everything still deletes what is gone', async () => {
    const sourceId = await seedSource('windowed-fixture-false');
    const result = await runSync({ orgId: ORG, sourceId, incremental: false });

    expect(deleteDocumentsGoneFromSource).toHaveBeenCalledTimes(1);
    expect(result.tombstoned).toBe(3);
  });
});
