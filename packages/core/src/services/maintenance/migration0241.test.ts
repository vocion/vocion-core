import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '@/libs/testing/migratedDatabaseSnapshot';

/**
 * MIGRATION 0241 RENAMES LIVE CHAT WITHOUT BREAKING THE RELEASE STILL RUNNING.
 *
 * Builds the schema 0241 runs on (0000-0240), seeds chats, messages and two
 * Zendesk sources the way the previous release left them, runs 0241, then
 * reads what is left and writes through the old names the way the previous
 * release's code does while containers roll. Fixtures are fictional.
 */

const TARGET = '0241_third_party_live_chat';

/** Every relation and constraint 0241 leaves, with its kind: r table, v view, S sequence, i index. */
const RENAMED_RELATIONS = [
  { relname: 'live_chat', kind: 'v' },
  { relname: 'live_chat_message', kind: 'v' },
  { relname: 'third_party_live_chat', kind: 'r' },
  { relname: 'third_party_live_chat_connected_activity_idx', kind: 'i' },
  { relname: 'third_party_live_chat_id_seq', kind: 'S' },
  { relname: 'third_party_live_chat_idempotency_uq', kind: 'i' },
  { relname: 'third_party_live_chat_message', kind: 'r' },
  { relname: 'third_party_live_chat_message_chat_idx', kind: 'i' },
  { relname: 'third_party_live_chat_message_id_seq', kind: 'S' },
  { relname: 'third_party_live_chat_message_pending_idx', kind: 'i' },
  { relname: 'third_party_live_chat_message_pkey', kind: 'i' },
  { relname: 'third_party_live_chat_message_provider_uq', kind: 'i' },
  { relname: 'third_party_live_chat_open_conversation_uq', kind: 'i' },
  { relname: 'third_party_live_chat_open_rest_uq', kind: 'i' },
  { relname: 'third_party_live_chat_pkey', kind: 'i' },
  { relname: 'third_party_live_chat_provider_conversation_idx', kind: 'i' },
  { relname: 'third_party_live_chat_unclosed_idx', kind: 'i' },
  { relname: 'third_party_live_chat_waiting_created_idx', kind: 'i' },
];
const RENAMED_CONSTRAINTS = [
  { conname: 'third_party_live_chat_message_chat_id_fk' },
  { conname: 'third_party_live_chat_message_pkey' },
  { conname: 'third_party_live_chat_pkey' },
];
let dir: string;
let pg: PGlite;

/**
 * Run one query and return its rows.
 * @param text - The SQL.
 * @param params - Its parameters.
 */
async function rowsOf<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query<T>(text, params)).rows;
}

/**
 * Insert one chat the way the previous release does: through `live_chat`, no
 * id given, ON CONFLICT DO NOTHING, RETURNING the row.
 * @param key - The idempotency key.
 * @param conversationId - The Vocion conversation, or null for a REST start.
 * @param callerId - The person asking.
 */
async function oldReleaseStart(key: string, conversationId: number | null, callerId = 'golfer-1'): Promise<Array<{ id: number }>> {
  return rowsOf<{ id: number }>(
    `insert into live_chat (org_id, caller_id, idempotency_key, provider, source_slug, idle_minutes, waiting_minutes, conversation_id)
     values ('proj-kestrel', $3, $1, 'zendesk', 'desk', 10, 10, $2) on conflict do nothing returning id`,
    [key, conversationId, callerId],
  );
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'mig0241-'));
  const journal = JSON.parse(await readFile(path.join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
  const cut = journal.entries.findIndex(entry => entry.tag === TARGET);
  const before = journal.entries.slice(0, cut);
  await mkdir(path.join(dir, 'meta'));
  await writeFile(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: before }));
  for (const entry of before) {
    await copyFile(path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), path.join(dir, `${entry.tag}.sql`));
  }
  pg = new PGlite({ extensions: { vector } });
  await migrate(drizzle(pg), { migrationsFolder: dir });

  // One ended chat with a message, and one still waiting, as the previous release stored them.
  await rowsOf(`insert into live_chat (org_id, caller_id, idempotency_key, provider, source_slug, state, idle_minutes, waiting_minutes) values
    ('proj-kestrel', 'golfer-1', 'k-ended', 'zendesk', 'desk', 'ended', 10, 10),
    ('proj-kestrel', 'golfer-2', 'k-open', 'zendesk', 'desk', 'waiting', 10, 10)`);
  await rowsOf(`insert into live_chat_message (chat_id, direction, body, status) values (1, 'user', 'Where is my tee time?', 'sent')`);
  // A Zendesk source with live chat on, and one without it.
  await rowsOf(`insert into knowledge_source (org_id, slug, kind, config_json) values
    ('proj-kestrel', 'desk', 'zendesk', $1::jsonb),
    ('proj-kestrel', 'help', 'zendesk', '{"helpCenter":{}}'::jsonb)`, [JSON.stringify({ liveChat: { enabled: true, idleMinutes: 15 } })]);

  await runTarget();
});

/** Every relation and constraint whose name mentions live_chat, so a rename 0241 missed or left behind shows. */
async function liveChatNames(): Promise<{ relations: unknown[]; constraints: unknown[] }> {
  return {
    relations: await rowsOf(`select relname, relkind::text as kind from pg_class where relname like '%live_chat%' and relnamespace = 'public'::regnamespace order by relname`),
    constraints: await rowsOf(`select conname from pg_constraint where conname like '%live_chat%' order by conname`),
  };
}

/** Run 0241's statements, in order, as the migrator does. */
async function runTarget(): Promise<void> {
  const statements = (await readFile(path.join(MIGRATIONS_FOLDER, `${TARGET}.sql`), 'utf8')).split('--> statement-breakpoint').map(statement => statement.trim()).filter(Boolean);
  for (const statement of statements) {
    await pg.exec(statement);
  }
}

afterAll(async () => {
  await pg?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('migration 0241', () => {
  it('moves every chat and message to the renamed tables with their ids, and leaves the old names as views', async () => {
    expect(await rowsOf(`select id, caller_id, state from third_party_live_chat order by id`)).toEqual([
      { id: 1, caller_id: 'golfer-1', state: 'ended' },
      { id: 2, caller_id: 'golfer-2', state: 'waiting' },
    ]);
    expect(await rowsOf(`select chat_id, body from third_party_live_chat_message`)).toEqual([{ chat_id: 1, body: 'Where is my tee time?' }]);
    expect(await rowsOf(`select table_name, table_type from information_schema.tables where table_name in ('live_chat', 'live_chat_message', 'third_party_live_chat', 'third_party_live_chat_message') order by table_name`)).toEqual([
      { table_name: 'live_chat', table_type: 'VIEW' },
      { table_name: 'live_chat_message', table_type: 'VIEW' },
      { table_name: 'third_party_live_chat', table_type: 'BASE TABLE' },
      { table_name: 'third_party_live_chat_message', table_type: 'BASE TABLE' },
    ]);
  });

  it('renames every sequence, index and constraint, so the old release\'s and the new release\'s names never mix', async () => {
    expect(await liveChatNames()).toEqual({ relations: RENAMED_RELATIONS, constraints: RENAMED_CONSTRAINTS });
  });

  it('copies a source\'s liveChat settings to thirdPartyLiveChat and keeps the old key for the previous release, touching no other source', async () => {
    const sources = await rowsOf<{ slug: string; config_json: Record<string, unknown> }>(`select slug, config_json from knowledge_source order by slug`);

    expect(sources).toEqual([
      { slug: 'desk', config_json: { liveChat: { enabled: true, idleMinutes: 15 }, thirdPartyLiveChat: { enabled: true, idleMinutes: 15 } } },
      { slug: 'help', config_json: { helpCenter: {} } },
    ]);
  });

  it('lets the previous release write through the old names: a new chat gets the next id, and a repeated key opens nothing', async () => {
    const started = await oldReleaseStart('k-new', 101);
    const repeated = await oldReleaseStart('k-new', 101);

    expect(started).toEqual([{ id: 3 }]);
    expect(repeated).toEqual([]);
    expect(await rowsOf(`select id, conversation_id from third_party_live_chat where id = 3`)).toEqual([{ id: 3, conversation_id: 101 }]);
  });

  it('keeps one open chat per conversation and one open REST chat per person, under the new rule', async () => {
    // golfer-1 has chat 3 open in conversation 101 from the test above.
    const sameConversation = await oldReleaseStart('k-same', 101);
    const otherConversation = await oldReleaseStart('k-other', 202);
    const firstRest = await oldReleaseStart('k-rest-1', null);
    const secondRest = await oldReleaseStart('k-rest-2', null);

    expect(sameConversation).toEqual([]);
    expect(otherConversation).toHaveLength(1);
    expect(firstRest).toHaveLength(1);
    expect(secondRest).toEqual([]);
  });

  it('counts a connected chat as open: a second start in its conversation opens nothing, a REST start for the same person still opens', async () => {
    await rowsOf(`insert into third_party_live_chat (org_id, caller_id, idempotency_key, provider, source_slug, state, idle_minutes, waiting_minutes, conversation_id)
      values ('proj-kestrel', 'golfer-3', 'k-connected', 'zendesk', 'desk', 'connected', 10, 10, 303)`);

    expect(await oldReleaseStart('k-connected-again', 303, 'golfer-3')).toEqual([]);
    expect(await oldReleaseStart('k-connected-rest', null, 'golfer-3')).toHaveLength(1);
  });

  it('counts a connected REST chat as open: a second REST start for the same person opens nothing', async () => {
    await rowsOf(`insert into third_party_live_chat (org_id, caller_id, idempotency_key, provider, source_slug, state, idle_minutes, waiting_minutes, conversation_id)
      values ('proj-kestrel', 'golfer-4', 'k-rest-connected', 'zendesk', 'desk', 'connected', 10, 10, null)`);

    expect(await oldReleaseStart('k-rest-connected-again', null, 'golfer-4')).toEqual([]);
  });

  it('runs again on a database it already changed without an error, and changes nothing (CONVENTIONS.md, section 3)', async () => {
    const before = await rowsOf(`select id, state, conversation_id from third_party_live_chat order by id`);
    // An admin changed the new key after the first run; a rerun must not copy the stale liveChat over it.
    await rowsOf(`update knowledge_source set config_json = jsonb_set(config_json, '{thirdPartyLiveChat,idleMinutes}', '30') where slug = 'desk'`);

    await runTarget();

    expect(await rowsOf(`select id, state, conversation_id from third_party_live_chat order by id`)).toEqual(before);
    expect(await rowsOf(`select config_json -> 'thirdPartyLiveChat' as settings from knowledge_source where slug = 'desk'`)).toEqual([{ settings: { enabled: true, idleMinutes: 30 } }]);
    expect(await liveChatNames()).toEqual({ relations: RENAMED_RELATIONS, constraints: RENAMED_CONSTRAINTS });
  });
});
