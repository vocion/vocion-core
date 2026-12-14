/**
 * Creating many source rows from an import: all of them or none, and a slug
 * that is already taken named on the error instead of quietly reusing the row.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { knowledgeSourceSchema } = await import('@/models/Schema');
const { addSource, addSourcesFromImport, SourceSlugTakenError } = await import('@/services/SourceSyncService');

const ORG = 'org_slugs';

/** Every source this org holds, slug plus config, ordered by id. */
async function storedSources() {
  const rows = await db
    .select({
      slug: knowledgeSourceSchema.slug,
      configJson: knowledgeSourceSchema.configJson,
    })
    .from(knowledgeSourceSchema)
    .orderBy(knowledgeSourceSchema.id);
  return rows;
}

beforeEach(async () => {
  await db.delete(knowledgeSourceSchema);
});

afterAll(async () => {
  await db.delete(knowledgeSourceSchema);
});

describe('addSourcesFromImport', () => {
  it('creates every row in one pass', async () => {
    const created = await addSourcesFromImport({
      orgId: ORG,
      kind: 'web',
      rows: [
        { slug: 'web-a', configJson: { urls: ['https://a.example/1'] } },
        { slug: 'web-b', configJson: { urls: ['https://a.example/2'] } },
        { slug: 'web-c', configJson: { urls: ['https://a.example/3'] } },
      ],
    });

    expect(created.map(row => row.slug)).toEqual(['web-a', 'web-b', 'web-c']);
    expect(await storedSources()).toHaveLength(3);
  });

  it('creates nothing when one row collides with an existing source', async () => {
    await addSource({ orgId: ORG, kind: 'web', slug: 'web-taken', configJson: { urls: ['https://a.example/x'] } });

    await expect(addSourcesFromImport({
      orgId: ORG,
      kind: 'web',
      rows: [
        { slug: 'web-new', configJson: { urls: ['https://a.example/1'] } },
        { slug: 'web-taken', configJson: { urls: ['https://a.example/2'] } },
      ],
    })).rejects.toThrow(SourceSlugTakenError);

    // A half-applied import is worse than none: the operator could not tell
    // which rows to remove before retrying.
    expect((await storedSources()).map(row => row.slug)).toEqual(['web-taken']);
  });

  it('creates nothing when two rows in the batch claim one slug', async () => {
    await expect(addSourcesFromImport({
      orgId: ORG,
      kind: 'web',
      rows: [
        { slug: 'web-same', configJson: { urls: ['https://a.example/1'] } },
        { slug: 'web-same', configJson: { urls: ['https://a.example/2'] } },
      ],
    })).rejects.toThrow(SourceSlugTakenError);

    expect(await storedSources()).toHaveLength(0);
  });

  it('creates nothing when one row fails its connector schema', async () => {
    await expect(addSourcesFromImport({
      orgId: ORG,
      kind: 'web',
      rows: [
        { slug: 'web-good', configJson: { urls: ['https://a.example/1'] } },
        { slug: 'web-bad', configJson: {} },
      ],
    })).rejects.toThrow();

    expect(await storedSources()).toHaveLength(0);
  });

  it('refuses an unknown connector', async () => {
    await expect(addSourcesFromImport({ orgId: ORG, kind: 'nope', rows: [] }))
      .rejects
      .toThrow(/Unknown source connector/);
  });

  it('names the offending slug on the error, so the caller can say which row', async () => {
    await addSource({ orgId: ORG, kind: 'web', slug: 'web-clash', configJson: { urls: ['https://a.example/x'] } });

    await expect(addSourcesFromImport({
      orgId: ORG,
      kind: 'web',
      rows: [{ slug: 'web-clash', configJson: { urls: ['https://a.example/1'] } }],
    })).rejects.toThrow(/"web-clash" already exists/);
  });

  /**
   * A transaction whose slug check finds nothing and whose insert fails, which
   * is what a writer racing this one looks like from here.
   * @param failure - What the insert throws.
   */
  function racedTransaction(failure: Error) {
    const tx = {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({ values: () => ({ returning: async () => {
        throw failure;
      } }) }),
    };
    return vi.spyOn(db, 'transaction').mockImplementationOnce((run => run(tx as never)) as typeof db.transaction);
  }

  it('names the slug when another writer took it between the check and the insert', async () => {
    racedTransaction(Object.assign(new Error('duplicate key value'), { code: '23505' }));

    await expect(addSourcesFromImport({ orgId: ORG, kind: 'web', rows: [{ slug: 'web-raced', configJson: { urls: ['https://a.example/x'] } }] }))
      .rejects
      .toMatchObject({ name: 'SourceSlugTakenError', slug: 'web-raced' });
  });

  it('does not call a database failure a taken name', async () => {
    racedTransaction(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));

    await expect(addSourcesFromImport({ orgId: ORG, kind: 'web', rows: [{ slug: 'web-slow', configJson: { urls: ['https://a.example/x'] } }] }))
      .rejects
      .toThrow('statement timeout');
  });
});
