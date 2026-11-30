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
 * MIGRATION 0237 REMOVES WHAT THE OLD ENGINEERING PLUGIN LEFT, AND ONLY THAT.
 *
 * Builds the schema 0237 runs on (0000–0236), seeds two workspaces — one the
 * plugin was on in, one it never touched that keeps a `release` type of its
 * own — then runs 0237 and reads what is left. Fixtures are fictional.
 */

const TARGET = '0237_remove_software_factory';
const OLD = 'software-factory';
let dir: string;
let pg: PGlite;

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query<T>(text, params)).rows;
}

async function one<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T> {
  return (await q<T>(text, params))[0]!;
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'mig0237-'));
  const journal = JSON.parse(await readFile(path.join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
  const cut = journal.entries.findIndex(e => e.tag === TARGET);
  const before = journal.entries.slice(0, cut);
  await mkdir(path.join(dir, 'meta'));
  await writeFile(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: before }));
  for (const e of before) {
    await copyFile(path.join(MIGRATIONS_FOLDER, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  }
  pg = new PGlite({ extensions: { vector } });
  await migrate(drizzle(pg), { migrationsFolder: dir });

  await q(`insert into tenant_account (id, name, slug) values ('acct-northwind', 'Northwind', 'northwind')`);
  await q(`insert into "user" (id, name, email) values ('usr-dana', 'Dana Reyes', 'dana@northwind.example')`);
  // Northwind Build had the plugin on, and led by one of its agents.
  await q(`insert into project (id, account_id, slug, name, enabled_plugins, lead_agent_slug) values ('proj-build', 'acct-northwind', 'build', 'Northwind Build', $1::jsonb, 'product-manager')`, [JSON.stringify(['wiki', OLD, 'production-watch'])]);
  // Northwind Ops never had it, and keeps a `release` type of its own.
  await q(`insert into project (id, account_id, slug, name, enabled_plugins) values ('proj-ops', 'acct-northwind', 'ops', 'Northwind Ops', '["wiki"]'::jsonb)`);

  for (const org of ['proj-build', 'proj-ops']) {
    await q(`insert into business_object_type (org_id, slug, label) values ($1, 'release', 'Release'), ($1, 'incident', 'Incident')`, [org]);
  }
  await q(`insert into business_object_type (org_id, slug, label) values ('proj-build', 'request', 'Request')`);
  const type = async (org: string, slug: string) => (await one<{ id: number }>(`select id from business_object_type where org_id = $1 and slug = $2`, [org, slug])).id;
  const object = async (org: string, slug: string, title: string) => (await one<{ id: number }>(`insert into business_object (org_id, type_id, title) values ($1, $2, $3) returning id`, [org, await type(org, slug), title])).id;
  const request = await object('proj-build', 'request', 'Export a room as a PDF');
  const release = await object('proj-build', 'release', 'Northwind 2.4');
  const incident = await object('proj-build', 'incident', 'API answered 500');
  const ownRelease = await object('proj-ops', 'release', 'Ops runbook 3');

  await q(`insert into artifact (org_id, kind, title, record_type, record_id) values ('proj-build', 'document', 'Request body', 'object', $1), ('proj-build', 'document', 'Incident body', 'object', $2), ('proj-ops', 'document', 'Release body', 'object', $3)`, [String(request), String(incident), String(ownRelease)]);
  await q(`insert into notification (org_id, user_id, kind, title, dedupe_key, record_type, record_id) values ('proj-build', 'usr-dana', 'needs-person', 'Export needs you', 'n1', 'request', $1), ('proj-build', 'usr-dana', 'incident', 'Incident', 'n2', 'incident', $2), ('proj-ops', 'usr-dana', 'released', 'Released', 'n3', 'release', $3)`, [String(request), String(incident), String(ownRelease)]);
  await q(`insert into record_duplicate_check (org_id, object_type, object_id, judge, verdict, candidates, inputs_hash) values ('proj-build', 'release', $1, 'model', 'distinct', 0, 'h1'), ('proj-ops', 'release', $2, 'model', 'distinct', 0, 'h2')`, [release, ownRelease]);
  await q(`insert into ask (org_id, kind, title, source_ref, object_refs) values ('proj-build', 'approval', 'Stopped: export', 'factory:stopped:1', '[]'::jsonb), ('proj-build', 'approval', 'Ship it?', null, $1::jsonb), ('proj-build', 'approval', 'Roll back?', null, $2::jsonb), ('proj-ops', 'approval', 'Ops release?', null, $3::jsonb)`, [JSON.stringify([{ type: 'release', id: String(release) }]), JSON.stringify([{ type: 'incident', id: String(incident) }]), JSON.stringify([{ type: 'release', id: String(ownRelease) }])]);
  await q(`insert into action_run (org_id, action_id, status) values ('proj-build', 'git.merge', 'pending'), ('proj-ops', 'release.announce', 'pending'), ('proj-build', 'git.merge', 'done'), ('proj-build', 'gmail.send', 'pending')`);
  await q(`insert into notification_rule (org_id, kind, label, event, config) values ('proj-build', 'needs-person', 'Needs a person', 'factory.stopped', '{}'::jsonb), ('proj-build', 'incident', 'Incident', 'incident.opened', '{}'::jsonb)`);
  for (const org of ['proj-build', 'proj-ops']) {
    await q(`insert into agent (org_id, slug, name, system_prompt, active) values ($1, 'product-manager', 'PM', 'fixture', 'true'), ($1, 'workspace-lead', 'Lead', 'fixture', 'false'), ($1, 'on-call-engineer', 'On call', 'fixture', 'true')`, [org]);
    await q(`insert into mission (org_id, slug, name, goal, agent_slug, status) values ($1, 'close-the-gap', 'Close the gap', 'g', 'product-manager', 'active'), ($1, 'answer-every-incident', 'Answer', 'g', 'on-call-engineer', 'active')`, [org]);
    await q(`insert into automation (org_id, slug, name, when_config, do_config, status) values ($1, 'factory-reconcile', 'Reconcile', '{}'::jsonb, '{}'::jsonb, 'active'), ($1, 'error-watch', 'Watch', '{}'::jsonb, '{}'::jsonb, 'active'), ($1, 'build-it-now', 'Recorded', '{}'::jsonb, '{}'::jsonb, 'active')`, [org]);
  }
  // An app install recorded the plugin, and one automation of it by name.
  await q(`insert into workspace_version (org_id, sha, source_path, bundle, applied_at) values ('proj-build', 'sha1', $1, $2::jsonb, '2026-10-01T10:00:00Z')`, [`app:wiki,${OLD},production-watch`, JSON.stringify({ hashes: { [OLD]: 'h', wiki: 'w' }, contents: { [OLD]: { agents: [], missions: [], automations: ['build-it-now'] }, wiki: { agents: [], missions: [], automations: [] } }, fields: {}, kept: [] })]);
  await q(`insert into workspace_version (org_id, sha, source_path, applied_at) values ('proj-build', 'sha2', $1, '2026-10-02T10:00:00Z')`, [`app:${OLD}`]);

  const statements = (await readFile(path.join(MIGRATIONS_FOLDER, `${TARGET}.sql`), 'utf8')).split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean);
  for (const statement of statements) {
    await pg.exec(statement);
  }
}, 300_000);

afterAll(async () => {
  await pg?.close();
  await rm(dir, { recursive: true, force: true });
});

describe('migration 0237', () => {
  it('drops engine_run', async () => {
    expect(await q(`select 1 from information_schema.tables where table_name = 'engine_run'`)).toEqual([]);
  });

  it('deletes the removed types and their records only where the plugin was, with what hangs off them alone', async () => {
    expect(await q(`select org_id, slug from business_object_type order by org_id, slug`)).toEqual([
      { org_id: 'proj-build', slug: 'incident' },
      { org_id: 'proj-ops', slug: 'incident' },
      { org_id: 'proj-ops', slug: 'release' },
    ]);
    expect((await q<{ title: string }>(`select title from business_object order by title`)).map(r => r.title)).toEqual(['API answered 500', 'Ops runbook 3']);
    expect((await q<{ title: string }>(`select title from artifact order by title`)).map(r => r.title)).toEqual(['Incident body', 'Release body']);
    expect((await q<{ dedupe_key: string }>(`select dedupe_key from notification order by dedupe_key`)).map(r => r.dedupe_key)).toEqual(['n2', 'n3']);
    expect((await q<{ org_id: string }>(`select org_id from record_duplicate_check`)).map(r => r.org_id)).toEqual(['proj-ops']);
  });

  it('closes open asks the plugin filed or that name its records, and no others', async () => {
    const asks = await q<{ title: string; status: string }>(`select title, status from ask order by title`);

    expect(asks).toEqual([
      { title: 'Ops release?', status: 'open' },
      { title: 'Roll back?', status: 'open' },
      { title: 'Ship it?', status: 'superseded' },
      { title: 'Stopped: export', status: 'superseded' },
    ]);
  });

  it('closes pending proposals of removed actions everywhere, and leaves the rest', async () => {
    const runs = await q<{ action_id: string; status: string; org_id: string }>(`select org_id, action_id, status from action_run order by id`);

    expect(runs).toEqual([
      { org_id: 'proj-build', action_id: 'git.merge', status: 'closed' },
      { org_id: 'proj-ops', action_id: 'release.announce', status: 'closed' },
      { org_id: 'proj-build', action_id: 'git.merge', status: 'done' },
      { org_id: 'proj-build', action_id: 'gmail.send', status: 'pending' },
    ]);
  });

  it('deletes the plugin\'s notification rules', async () => {
    expect((await q<{ event: string }>(`select event from notification_rule`)).map(r => r.event)).toEqual(['incident.opened']);
  });

  it('retires what the plugin installed where it was, as turning it off does, and hands the lead back', async () => {
    const agents = await q<{ org_id: string; slug: string; active: string }>(`select org_id, slug, active from agent order by org_id, slug`);

    expect(agents).toEqual([
      { org_id: 'proj-build', slug: 'on-call-engineer', active: 'true' },
      { org_id: 'proj-build', slug: 'product-manager', active: 'false' },
      { org_id: 'proj-build', slug: 'workspace-lead', active: 'true' },
      { org_id: 'proj-ops', slug: 'on-call-engineer', active: 'true' },
      { org_id: 'proj-ops', slug: 'product-manager', active: 'true' },
      { org_id: 'proj-ops', slug: 'workspace-lead', active: 'false' },
    ]);
    expect(await q(`select org_id, slug, status from mission where status = 'disabled'`)).toEqual([{ org_id: 'proj-build', slug: 'close-the-gap', status: 'disabled' }]);
    expect(await q(`select org_id, slug from automation where status = 'disabled' order by slug`)).toEqual([
      { org_id: 'proj-build', slug: 'build-it-now' },
      { org_id: 'proj-build', slug: 'factory-reconcile' },
    ]);
    expect(await one(`select lead_agent_slug from project where id = 'proj-build'`)).toEqual({ lead_agent_slug: 'workspace-lead' });
  });

  it('takes the slug off the enabled list and the app history', async () => {
    expect(await q(`select id, enabled_plugins from project order by id`)).toEqual([
      { id: 'proj-build', enabled_plugins: ['wiki', 'production-watch'] },
      { id: 'proj-ops', enabled_plugins: ['wiki'] },
    ]);

    const versions = await q<{ source_path: string; bundle: Record<string, Record<string, unknown>> | null }>(`select source_path, bundle from workspace_version order by sha`);

    expect(versions.map(v => v.source_path)).toEqual(['app:wiki,production-watch', 'app:']);
    expect(Object.keys(versions[0]!.bundle!.hashes!)).toEqual(['wiki']);
    expect(Object.keys(versions[0]!.bundle!.contents!)).toEqual(['wiki']);
  });

  it('rebuilds the credential index without app-login', async () => {
    const [index] = await q<{ indexdef: string }>(`select indexdef from pg_indexes where indexname = 'api_token_org_platform_live_idx'`);

    expect(index!.indexdef).not.toContain('app-login');
    expect(index!.indexdef).toContain('rest');
  });
});
