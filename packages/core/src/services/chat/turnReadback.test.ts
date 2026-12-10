import type { SQLWrapper } from 'drizzle-orm';
/**
 * The turn read-back's linked lookup runs on every poll, so it must be able
 * to use the partial index on `continues_message_id`. The index is built
 * CONCURRENTLY in production only (`migrations/concurrent/0210`), which
 * PGlite cannot run, so the test builds it from that file without the
 * keyword and asks the planner, with sequential scans priced out, whether the
 * query the read-back sends can use it.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MIGRATIONS_FOLDER } from '@/libs/testing/migratedDatabaseSnapshot';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { conversationMessageSchema } = await import('@/models/Schema');
const { linkedRestOfCutQuery } = await import('./turnReadback');

const INDEX = 'conversation_message_continues_message_idx';

/**
 * The plan Postgres picks for a query, as text, with the query's own parameters bound.
 * @param query - A built drizzle query.
 */
async function planOf(query: SQLWrapper): Promise<string> {
  const result = await db.execute(sql`EXPLAIN ${query}`);
  return result.rows.map(row => String(row['QUERY PLAN'])).join('\n');
}

beforeAll(async () => {
  const file = await readFile(path.join(MIGRATIONS_FOLDER, 'concurrent', '0210_conversation_message_continues_idx.sql'), 'utf8');
  const create = file.match(/CREATE INDEX CONCURRENTLY[^;]+;/)?.[0];
  if (!create) {
    throw new Error('the concurrent 0210 file builds no index');
  }
  await db.execute(sql.raw(create.replace(' CONCURRENTLY', '')));
  await db.execute(sql`SET enable_seqscan = off`);
});

describe('the linked lookup of a cut turn\'s rest', () => {
  it('probes the partial index on continues_message_id for the one id, not a scan of every message', async () => {
    // The Index Cond is the point: a scan of the whole index, filtered
    // afterwards, would also name the index.
    expect(await planOf(linkedRestOfCutQuery(7, 42))).toMatch(new RegExp(`Index Scan using ${INDEX}[^\\n]*\\n\\s*Index Cond: \\(continues_message_id = 42\\)`));
  });

  it('is the predicate that lets it: a lookup by conversation alone cannot use that index', async () => {
    const byConversation = db.select({ id: conversationMessageSchema.id }).from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, 7));

    expect(await planOf(byConversation)).not.toContain(INDEX);
  });
});
