import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PageManifestSchema, pagePlugin, readWorkspacePageContent, readWorkspacePages } from './pages';

// Plugin pages ride the same loader as workspace pages: an enabled plugin's
// pages/ dir joins the list, a same-slug workspace page wins, and prose is
// read beside the YAML that declared it.

const dirs: string[] = [];
let prevPath: string | undefined;

beforeEach(() => {
  prevPath = process.env.WORKSPACE_PATH;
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

function workspace(manifestBody: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'pages-plugins-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\norgId: t\nname: t\n${manifestBody}`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  process.env.WORKSPACE_PATH = dir;
  return dir;
}

describe('plugin pages', () => {
  it('the finance plugin ships its Metrics page: what its agents changed in the books, by week', () => {
    workspace('plugins: [finance]\n');
    const { pages, issues } = readWorkspacePages();
    const metrics = pages.find(p => p.slug === 'finance-metrics');

    expect(issues).toEqual([]);
    expect(metrics?.origin).toBe('plugin:finance');
    expect(metrics?.archetype).toBe('metrics');
    expect(metrics?.metrics?.items.map(i => i.key)).toEqual(['expenses_recoded', 'journal_entries', 'invoices_drafted', 'changes_approved']);
  });

  it('the SEO plugin ships its home and its batch view, reading the gate core writes on the records', () => {
    workspace('plugins: [seo]\n');
    const { pages, issues } = readWorkspacePages();
    const home = pages.find(p => p.slug === 'seo');
    const batch = pages.find(p => p.slug === 'seo-pages');

    expect(issues).toEqual([]);
    expect(home?.origin).toBe('plugin:seo');
    expect(home?.source).toEqual({ kind: 'objects', objectType: 'seo_batch' });
    expect(home?.fields?.find(f => f.key === 'gate')?.from).toBe('meta.gate.line');
    expect(home?.rowLink).toBe('/dashboard/p/seo-pages?batch={id}');
    expect(batch?.source).toEqual({ kind: 'objects', objectType: 'seo_page' });
    // Opened as one batch's pages, headed by the batch's gate line.
    expect(batch?.queryFilters?.map(q => q.param)).toEqual(['batch', 'project', 'status']);
    expect(batch?.groupBy).toBe('meta.batchLine');
    expect(batch?.fields?.map(f => f.key)).toEqual(expect.arrayContaining(['keyword', 'status', 'models', 'pr', 'live']));
    expect(batch?.rowActions.map(a => a.label)).toEqual(['SERP brief', 'Brief', 'Draft']);
  });

  it('the SEO plugin lists Strategy, Audits, Keywords, Prompts, Batches and Pages, and offers a batch from ticked keywords', () => {
    workspace('plugins: [seo]\n');
    const { pages, issues } = readWorkspacePages();
    const keywords = pages.find(p => p.slug === 'seo-keywords');

    expect(issues).toEqual([]);
    expect(pages.filter(p => p.nav.section === 'SEO').map(p => p.title)).toEqual(['Strategy', 'Audits', 'Keywords', 'Prompts', 'Batches', 'Pages']);
    expect(keywords?.source).toEqual({ kind: 'objects', objectType: 'seo_keyword' });
    expect(keywords?.icon).not.toBe('search');
    expect(keywords?.queryFilters?.map(q => q.param)).toEqual(['project', 'status']);
    expect(keywords?.fields?.map(f => f.key)).toEqual(expect.arrayContaining(['keyword', 'project', 'intent', 'volume', 'competition', 'position', 'status', 'batch', 'checked']));
    expect(keywords?.rowActions.map(a => a.label)).toEqual(['Page', 'SERP brief']);
    expect(keywords?.selectionPrompts).toEqual([expect.objectContaining({ label: 'Plan a batch from these', agent: 'seo-strategist', prompt: expect.stringContaining('keyword_ids') })]);

    const audits = pages.find(p => p.slug === 'seo-audits');

    expect(audits?.source).toEqual({ kind: 'objects', objectType: 'seo_audit' });
    expect(audits?.rowActions.map(a => a.label)).toEqual(['Report', 'Project']);

    const strategy = pages.find(p => p.slug === 'seo-strategy');

    expect(strategy?.source).toEqual({ kind: 'objects', objectType: 'seo_strategy' });
    expect(strategy?.rowActions.map(a => a.label)).toEqual(['Goal', 'Strategy document', 'Project']);

    const prompts = pages.find(p => p.slug === 'seo-prompts');

    expect(prompts?.source).toEqual({ kind: 'objects', objectType: 'seo_prompt' });
    expect(prompts?.prompts?.map(p => p.label)).toEqual(['Find AI prompts', 'Import a Brand Radar CSV', 'Export for Brand Radar']);
    expect(audits?.selectionPrompts).toEqual([expect.objectContaining({ label: 'Fix these', agent: 'seo-strategist', prompt: expect.stringContaining('seo_update_findings') })]);
  });

  it('an enabled plugin\'s pages appear with their origin and prose', () => {
    workspace('plugins: [wiki]\n');
    const { pages, issues } = readWorkspacePages();
    const wiki = pages.find(p => p.slug === 'wiki');
    const guide = pages.find(p => p.slug === 'wiki-guide');

    expect(issues).toEqual([]);
    expect(wiki?.origin).toBe('plugin:wiki');
    // Read as a wiki, not as a table of artifacts (2026-09-24).
    expect(wiki?.archetype).toBe('wiki');
    expect(wiki?.source).toMatchObject({ kind: 'artifacts', folder: 'wiki' });
    expect(wiki?.fields ?? []).toEqual([]);
    expect(guide?.nav.hidden).toBe(true);
    expect(readWorkspacePageContent(guide!)).toContain('# How the wiki works');
  });

  it('Configure is declared as blocks: its tabs and four sidebar blocks, drawn by core', () => {
    workspace('plugins: [finance]\n');
    const { pages, issues } = readWorkspacePages();
    const configure = pages.find(p => p.slug === 'configure');

    expect(issues).toEqual([]);
    // Chris, 2026-09-30: "make this page better: main block with sidebar
    // blocks. or tabs." The page names the plugin's relations; core reads
    // them for whichever plugin ships it (features/dashboard/configure).
    expect(configure?.origin).toBe('plugin:finance');
    expect(configure?.archetype).toBe('configure');
    expect(configure?.configure?.tabs.map(t => t.kind)).toEqual(['seats', 'skills', 'automations', 'trust', 'learned', 'measures']);
    expect(configure?.configure?.aside.map(a => a.kind)).toEqual(['setup', 'health', 'attention', 'changes']);
    expect(configure?.nav).toMatchObject({ section: 'Finance', secondary: true });
    // The collapsed "How … is doing" disclosure is what this page replaced.
    expect(configure?.pluginPanel).toBe(false);
  });

  it('a feed is declared, not implied', () => {
    const base = { slug: 'r', title: 'R', archetype: 'list', source: { kind: 'objects', objectType: 'shipment' }, fields: [{ key: 'a' }] };

    expect(PageManifestSchema.safeParse({ ...base, layout: 'feed', feed: { summary: 'a' } }).success).toBe(true);
    expect(PageManifestSchema.safeParse({ ...base, layout: 'feed', feed: { summary: 'missing' } }).success).toBe(false);
    expect(PageManifestSchema.safeParse({ ...base, feed: { summary: 'a' } }).success).toBe(false);
  });

  it('a workspace page with the same slug replaces the plugin\'s', () => {
    workspace('plugins: [wiki]\n', { 'pages/wiki.yaml': 'slug: wiki\ntitle: Our wiki\narchetype: markdown\n', 'pages/wiki.md': 'Ours.' });
    const { pages } = readWorkspacePages();
    const wiki = pages.filter(p => p.slug === 'wiki');

    expect(wiki).toHaveLength(1);
    expect(wiki[0]?.origin).toBe('workspace');
    expect(wiki[0]?.title).toBe('Our wiki');
    expect(readWorkspacePageContent(wiki[0]!)).toBe('Ours.');
  });

  it('a plugin that is off contributes nothing', () => {
    workspace('');

    expect(readWorkspacePages().pages.map(p => p.slug)).not.toContain('wiki');
  });

  it('names the plugin that shipped a page, and null for one the workspace wrote', () => {
    workspace('plugins: [wiki]\n', { 'pages/ours.yaml': 'slug: ours\ntitle: Ours\narchetype: markdown\n' });
    const { pages } = readWorkspacePages();

    // The panel a plugin page carries is decided by where the YAML came from,
    // never by the page's slug — so this is the one place `origin` is parsed.
    expect(pagePlugin(pages.find(p => p.slug === 'wiki')!)).toBe('wiki');
    expect(pagePlugin(pages.find(p => p.slug === 'ours')!)).toBeNull();
  });

  // One mounted folder serves several projects, so the folder's `plugins:`
  // is only the primary project's word. The project's own list
  // (`project.enabled_plugins`) joins the same pipeline, same dedupe.
  describe('a project\'s own plugins', () => {
    it('contribute their pages when the mounted workspace has none on', () => {
      workspace('');
      const { pages, issues } = readWorkspacePages({ enabledPlugins: ['production-watch'] });
      const incidents = pages.find(p => p.slug === 'incidents');

      expect(issues).toEqual([]);
      expect(incidents?.origin).toBe('plugin:production-watch');
      expect(pagePlugin(incidents!)).toBe('production-watch');
      expect(pages.map(p => p.slug)).not.toContain('wiki');
    });

    it('load beside the mounted workspace\'s plugins, each plugin once', () => {
      workspace('plugins: [wiki]\n');
      const { pages, issues } = readWorkspacePages({ enabledPlugins: ['wiki', 'production-watch'] });

      expect(issues).toEqual([]);
      expect(pages.filter(p => p.slug === 'wiki')).toHaveLength(1);
      expect(pages.find(p => p.slug === 'wiki')?.origin).toBe('plugin:wiki');
      expect(pages.find(p => p.slug === 'incidents')?.origin).toBe('plugin:production-watch');
    });

    it('still yield to a same-slug workspace page', () => {
      workspace('', { 'pages/incidents.yaml': 'slug: incidents\ntitle: Our incidents\narchetype: markdown\n' });
      const incidents = readWorkspacePages({ enabledPlugins: ['production-watch'] }).pages.filter(p => p.slug === 'incidents');

      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.origin).toBe('workspace');
      expect(incidents[0]?.title).toBe('Our incidents');
    });

    it('are read even with no workspace mounted at all', () => {
      delete process.env.WORKSPACE_PATH;

      expect(readWorkspacePages({ enabledPlugins: ['production-watch'] }).pages.find(p => p.slug === 'incidents')?.origin).toBe('plugin:production-watch');
    });

    it('report a plugin this core no longer ships instead of throwing', () => {
      workspace('plugins: [wiki]\n');
      const { pages, issues } = readWorkspacePages({ enabledPlugins: ['ghost'] });

      expect(issues).toEqual([expect.objectContaining({ file: 'plugin:ghost' })]);
      expect(pages.find(p => p.slug === 'wiki')?.origin).toBe('plugin:wiki');
    });

    it('change nothing when no list is given', () => {
      workspace('plugins: [wiki]\n');

      expect(readWorkspacePages().pages.map(p => p.slug)).toEqual(readWorkspacePages({}).pages.map(p => p.slug));
      expect(readWorkspacePages().pages.map(p => p.slug)).not.toContain('incidents');
    });
  });

  // One folder is mounted for several projects. Its own pages, and its
  // plugins' pages, are the mounted project's; another project under the
  // same mount sees only its own plugins' pages.
  describe('a folder that is another project\'s', () => {
    it('contributes neither its pages nor its plugins\' when mounted is false', () => {
      workspace('plugins: [wiki]\n', { 'pages/ours.yaml': 'slug: ours\ntitle: Ours\narchetype: markdown\n' });
      const { pages, issues } = readWorkspacePages({ enabledPlugins: ['production-watch'], mounted: false });

      expect(issues).toEqual([]);
      expect(pages.map(p => p.slug)).not.toContain('ours');
      expect(pages.map(p => p.slug)).not.toContain('wiki');
      expect(pages.find(p => p.slug === 'incidents')?.origin).toBe('plugin:production-watch');
    });

    it('is read in full for the project it belongs to, and by default', () => {
      workspace('plugins: [wiki]\n', { 'pages/ours.yaml': 'slug: ours\ntitle: Ours\narchetype: markdown\n' });

      expect(readWorkspacePages({ mounted: true }).pages.map(p => p.slug)).toEqual(expect.arrayContaining(['ours', 'wiki']));
      expect(readWorkspacePages().pages.map(p => p.slug)).toEqual(expect.arrayContaining(['ours', 'wiki']));
    });

    it('reads the project\'s own folder instead, so it can override a plugin page by slug', () => {
      workspace('plugins: [wiki]\n', { 'pages/ours.yaml': 'slug: ours\ntitle: Ours\narchetype: markdown\n' });
      const mine = mkdtempSync(join(tmpdir(), 'pages-own-'));
      dirs.push(mine);
      writeFileSync(join(mine, 'workspace.yaml'), 'version: 1\norgId: u\nname: u\nplugins: [production-watch]\n');
      mkdirSync(join(mine, 'pages'));
      writeFileSync(join(mine, 'pages', 'incidents.yaml'), 'slug: incidents\ntitle: Incidents\narchetype: markdown\n');
      const { pages } = readWorkspacePages({ enabledPlugins: ['production-watch'], mounted: false, dir: mine });

      expect(pages.map(p => p.slug)).not.toContain('ours');
      expect(pages.find(p => p.slug === 'incidents')?.origin).toBe('workspace');
      expect(pages.find(p => p.slug === 'incidents')?.sourceDir).toBe(join(mine, 'pages'));
      // It keeps the plugin's place in the nav (Incidents under Production Watch).
      expect(pages.find(p => p.slug === 'incidents')?.overrides).toBe('plugin:production-watch');
      expect(pagePlugin(pages.find(p => p.slug === 'incidents')!)).toBe('production-watch');
    });

    it('a project with no plugins of its own sees nothing under a foreign mount', () => {
      workspace('plugins: [wiki]\n', { 'pages/ours.yaml': 'slug: ours\ntitle: Ours\narchetype: markdown\n' });

      expect(readWorkspacePages({ enabledPlugins: [], mounted: false }).pages).toEqual([]);
    });
  });

  it('the artifacts source validates its narrowing', () => {
    expect(PageManifestSchema.safeParse({ slug: 'x', title: 'X', archetype: 'list', source: { kind: 'artifacts', folder: 'wiki', artifactKind: 'markdown' } }).success).toBe(true);
    expect(PageManifestSchema.safeParse({ slug: 'x', title: 'X', archetype: 'list', source: { kind: 'artifacts', limit: 0 } }).success).toBe(false);
  });
});
