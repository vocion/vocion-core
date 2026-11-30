import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The plugin switch under a shared mount. One folder is mounted for several
 * projects; it is ONE project's workspace. A toggle from that project edits
 * the folder and applies, as always. A toggle from any other project must not
 * touch the folder — that would rewrite the mounted project's manifest — so it
 * writes `project.enabled_plugins` alone and says so, naming the repo file.
 */

vi.mock('@/libs/DB');
vi.mock('@/services/chat/synthesis', () => ({ invalidateChipCache: vi.fn() }));

const { db } = await import('@/libs/DB');
const { projectSchema, tenantAccountSchema, workspaceVersionSchema } = await import('@/models/Schema');
const { pluginWriteTarget, restorePluginsForProject, togglePluginForProject } = await import('./PluginService');
const { invalidateCurrentContextShaCache } = await import('@/libs/workspace/current-version');

const REVENUE = 'proj_toggle_revenue';
const LARKFIELD = 'proj_toggle_larkfield';
const dirs: string[] = [];
let prevPath: string | undefined;
let prevMap: string | undefined;

/**
 * A workspace folder naming `orgId`, mounted as WORKSPACE_PATH — the one folder every project on this host sees.
 * @param orgId
 * @param plugins
 */
function mount(orgId: string, plugins = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'toggle-ws-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\n# The mounted project's manifest.\norgId: ${orgId}\nname: Metacto Revenue\n${plugins}`);
  process.env.WORKSPACE_PATH = dir;
  return dir;
}

const manifest = (dir: string) => readFileSync(join(dir, 'workspace.yaml'), 'utf8');

async function enabledOf(orgId: string): Promise<string[]> {
  const [row] = await db.select({ enabledPlugins: projectSchema.enabledPlugins }).from(projectSchema).where(eq(projectSchema.id, orgId));
  return row?.enabledPlugins ?? [];
}

beforeAll(async () => {
  await db.insert(tenantAccountSchema).values({ id: 'acct-toggle', name: 'MetaCTO', slug: 'metacto-toggle' });
  await db.insert(projectSchema).values([
    { id: REVENUE, accountId: 'acct-toggle', slug: 'metacto-revenue', name: 'Metacto Revenue' },
    { id: LARKFIELD, accountId: 'acct-toggle', slug: 'larkfield-ops', name: 'Larkfield Systems', enabledPlugins: ['production-watch'] },
  ]);
});

beforeEach(async () => {
  // Larkfield is applied from its folder in the workspace repo, like every
  // project on a self-hosted box: its manifest owns what it has, so a toggle
  // here never sets a plugin's bundle up (`services/plugins/installBundle.ts`).
  await db.insert(workspaceVersionSchema).values({ orgId: LARKFIELD, sha: 'repo-sha', status: 'applied', sourcePath: '/workspace/larkfield-ops', appliedBy: 'deploy' });
  prevPath = process.env.WORKSPACE_PATH;
  prevMap = process.env.VOCION_WORKSPACE_MAP;
  delete process.env.VOCION_WORKSPACE_MAP;
  invalidateCurrentContextShaCache();
});

afterEach(async () => {
  process.env.WORKSPACE_PATH = prevPath;
  if (prevMap === undefined) {
    delete process.env.VOCION_WORKSPACE_MAP;
  } else {
    process.env.VOCION_WORKSPACE_MAP = prevMap;
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  await db.update(projectSchema).set({ enabledPlugins: ['production-watch'] }).where(eq(projectSchema.id, LARKFIELD));
  await db.update(projectSchema).set({ enabledPlugins: [] }).where(eq(projectSchema.id, REVENUE));
  await db.delete(workspaceVersionSchema);
  invalidateCurrentContextShaCache();
});

describe('pluginWriteTarget', () => {
  it('the mounted project writes the folder; another project writes its own list, and is told the repo file', async () => {
    const dir = mount(REVENUE);

    expect(await pluginWriteTarget(REVENUE, 'metacto-revenue', dir)).toMatchObject({ mode: 'workspace', workspaceDir: dir, blocker: null, owner: null });
    expect(await pluginWriteTarget(LARKFIELD, 'larkfield-ops', dir)).toMatchObject({ mode: 'project', blocker: null, repoFile: 'workspace/larkfield-ops/workspace.yaml', owner: { slug: 'metacto-revenue', name: 'Metacto Revenue' } });
  });

  it('no folder at all is the project path too, never a blocker', async () => {
    expect(await pluginWriteTarget(LARKFIELD, 'larkfield-ops', null)).toMatchObject({ mode: 'project', blocker: null, workspaceDir: null, owner: null });
  });

  it('a folder the map names for the project is the project\'s to write', async () => {
    const dir = mount('proj_placeholder');

    expect(await pluginWriteTarget(LARKFIELD, 'larkfield-ops', dir, true)).toMatchObject({ mode: 'workspace', workspaceDir: dir });
  });
});

describe('togglePluginForProject', () => {
  it('the mounted project: edits workspace.yaml, applies, and the column follows', async () => {
    const dir = mount(REVENUE);
    const res = await togglePluginForProject({ orgId: REVENUE, projectSlug: 'metacto-revenue', workspaceDir: dir, slug: 'wiki', enabled: true, appliedBy: 'test' });

    expect(res).toMatchObject({ mode: 'workspace', slug: 'wiki', enabled: true, before: [], after: ['wiki'] });
    expect(res.applied?.sha).toBeTruthy();
    expect(res.note).toBeUndefined();
    expect(manifest(dir)).toMatch(/plugins: \[ wiki \]/);
    expect(manifest(dir)).toContain('# The mounted project\'s manifest.');
    expect(await enabledOf(REVENUE)).toEqual(['wiki']);
  });

  it('another project under the same mount: the folder is left alone, its list changes, and the note names the repo file', async () => {
    const dir = mount(REVENUE, 'plugins: [wiki]\n');
    const before = manifest(dir);
    const res = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, slug: 'proposals', enabled: true, appliedBy: 'test' });

    expect(res).toMatchObject({ mode: 'project', applied: null, before: ['production-watch'], repoFile: 'workspace/larkfield-ops/workspace.yaml' });
    // Dependency-closed, the shape an apply would leave.
    expect(res.after).toEqual(['production-watch', 'data-rooms', 'proposals']);
    expect(res.note).toContain('Turned on proposals for this project only');
    expect(res.note).toContain('applied from git');
    expect(res.note).toContain('Metacto Revenue\'s (metacto-revenue)');
    expect(res.note).toContain('left alone');
    expect(res.note).toContain('add "proposals" to plugins: in workspace/larkfield-ops/workspace.yaml');
    expect(manifest(dir)).toBe(before);
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch', 'data-rooms', 'proposals']);
    // Revenue's own list and versions are untouched — nothing was applied to anyone.
    expect(await enabledOf(REVENUE)).toEqual([]);
    expect((await db.select().from(workspaceVersionSchema)).map(r => r.orgId)).toEqual([LARKFIELD]);
  });

  it('turning one off for another project also drops what depended on it, in the column alone', async () => {
    const dir = mount(REVENUE);
    await db.update(projectSchema).set({ enabledPlugins: ['production-watch', 'data-rooms', 'proposals'] }).where(eq(projectSchema.id, LARKFIELD));
    const res = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, slug: 'data-rooms', enabled: false, appliedBy: 'test' });

    expect(res.after).toEqual(['production-watch']);
    expect(res.note).toContain('remove "data-rooms" from plugins: in workspace/larkfield-ops/workspace.yaml');
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch']);
  });

  it('with no folder on this host, the project path still works and says so', async () => {
    delete process.env.WORKSPACE_PATH;
    const res = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: null, slug: 'wiki', enabled: true, appliedBy: 'test' });

    expect(res.mode).toBe('project');
    expect(res.note).toContain('no workspace folder is mounted here');
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch', 'wiki']);
  });

  it('a stored plugin this core no longer ships never blocks turning another on and off, and is dropped from the list', async () => {
    const dir = mount(REVENUE);
    await db.update(projectSchema).set({ enabledPlugins: ['retired-plugin', 'production-watch'] }).where(eq(projectSchema.id, LARKFIELD));

    const on = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, slug: 'wiki', enabled: true, appliedBy: 'test' });

    expect(on).toMatchObject({ mode: 'project', before: ['retired-plugin', 'production-watch'], after: ['production-watch', 'wiki'] });
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch', 'wiki']);

    await db.update(projectSchema).set({ enabledPlugins: ['retired-plugin', 'production-watch', 'wiki'] }).where(eq(projectSchema.id, LARKFIELD));
    const off = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, slug: 'wiki', enabled: false, appliedBy: 'test' });

    expect(off.after).toEqual(['production-watch']);
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch']);
  });

  it('the same for a project not applied from a folder, where the toggle also sets bundles up and retires them', async () => {
    await db.delete(workspaceVersionSchema);
    await db.update(projectSchema).set({ enabledPlugins: ['retired-plugin', 'production-watch'] }).where(eq(projectSchema.id, LARKFIELD));

    const on = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: null, slug: 'wiki', enabled: true, appliedBy: 'test' });

    expect(on).toMatchObject({ mode: 'project', after: ['production-watch', 'wiki'] });
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch', 'wiki']);

    await db.update(projectSchema).set({ enabledPlugins: ['retired-plugin', 'production-watch', 'wiki'] }).where(eq(projectSchema.id, LARKFIELD));
    const off = await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: null, slug: 'wiki', enabled: false, appliedBy: 'test' });

    expect(off.after).toEqual(['production-watch']);
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch']);
  });

  it('refuses an unknown plugin before writing anything', async () => {
    const dir = mount(REVENUE);

    await expect(togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, slug: 'ghost', enabled: true, appliedBy: 'test' })).rejects.toThrow(/unknown plugin/);
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch']);
  });
});

describe('restorePluginsForProject', () => {
  it('puts the list back the way it was changed — the column for another project, the file for the mounted one', async () => {
    const dir = mount(REVENUE, 'plugins: [wiki]\n');
    await togglePluginForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, slug: 'wiki', enabled: true, appliedBy: 'test' });

    expect(await restorePluginsForProject({ orgId: LARKFIELD, projectSlug: 'larkfield-ops', workspaceDir: dir, plugins: ['production-watch'], appliedBy: 'test:undo' })).toEqual({ applied: null, mode: 'project' });
    expect(await enabledOf(LARKFIELD)).toEqual(['production-watch']);
    expect(manifest(dir)).toMatch(/plugins: \[ ?wiki ?\]/);

    const own = await restorePluginsForProject({ orgId: REVENUE, projectSlug: 'metacto-revenue', workspaceDir: dir, plugins: [], appliedBy: 'test:undo' });

    expect(own.mode).toBe('workspace');
    expect(own.applied?.sha).toBeTruthy();
    expect(manifest(dir)).not.toContain('plugins');
  });
});
