import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkspace, skillBodySha } from './loader';
import { enabledPluginsFromWorkspaceDir, listPlugins, listPluginSlugs, loadPlugin, pluginContents, resolvePlugins, shippedPluginSlugs, withoutPluginDependents } from './plugins';

// Workspace plugins — the abstract rung made installable. Exercised through
// the real shipped plugins (templates/plugins) so a broken plugin fails here.

const dirs: string[] = [];

function makeWorkspace(manifestBody: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'plugins-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\norgId: test_org\nname: test\n${manifestBody}`);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('the shipped catalogue', () => {
  it('ships wiki, data-rooms, proposals and production-watch, each with a valid manifest', () => {
    expect(listPluginSlugs()).toEqual(expect.arrayContaining(['data-rooms', 'growth-loop', 'production-watch', 'proposals', 'wiki']));

    for (const p of listPlugins()) {
      expect(p.manifest.slug).toBe(p.sourcePath.split('/').pop());
      expect(p.manifest.description.length).toBeGreaterThan(20);
      expect(p.contents.hasReadme).toBe(true);
    }
  });

  it('counts what each plugin ships', () => {
    const wiki = pluginContents(loadPlugin('wiki'));

    expect(wiki.agents).toEqual(['wiki-curator', 'wiki-researcher']);
    expect(wiki.skills).toEqual(['wiki-context', 'wiki-curation', 'wiki-research']);
    expect(wiki.pages).toEqual(['wiki', 'wiki-guide']);
    // 2.0.0: the four it shipped were paused everywhere. 8.0: the mission's own
    // weekly cadence is an automation (ADR 0008).
    expect(wiki.automations).toEqual(['wiki-current-check']);
    expect(wiki.missions).toEqual(['wiki-current']);
    expect(wiki.hasTrust).toBe(true);
  });

  it('refuses an unknown slug and names the catalogue', () => {
    expect(() => loadPlugin('nope')).toThrow(/unknown plugin "nope" — this core ships: company, dashboards, data-rooms, factory-desk, finance, growth-loop, marketing, meeting-followup, native-crm, production-watch, proposals, red-team, routines, seo, wiki, workspace-manager$/);
  });

  it('counts what the finance plugin ships: five roles, the jobs each owns as skills, and setup by family', () => {
    const finance = loadPlugin('finance');
    const contents = pluginContents(finance);

    expect(contents.agents).toEqual(['account-manager', 'bookkeeper', 'controller', 'financial-analyst', 'payroll-accountant']);
    expect(contents.skills).toEqual(['accrual-schedule', 'ap-run', 'ar-aging', 'board-pack', 'categorize-expense', 'contractor-reconciliation', 'controls-test', 'decompose-variance', 'finance-onboarding', 'journal-entry', 'payroll-entries', 'period-close', 'project-profitability', 'reconcile', 'statement-distribution', 'statements']);
    expect(contents.objectTypes).toEqual(['account_rule', 'close_calendar', 'finance_entity', 'profitability_target', 'report_recipient']);
    // A family, never a vendor: QuickBooks, NetSuite and Xero all complete it.
    expect(finance.manifest.setup).toEqual({ connectors: ['finance'], records: ['finance_entity', 'account_rule'] });
  });

  it('counts what the growth loop ships', () => {
    const growth = pluginContents(loadPlugin('growth-loop'));

    expect(growth.agents).toEqual(['content-producer', 'demand-strategist', 'growth-analyst', 'growth-lead', 'standards-editor']);
    expect(growth.skills).toEqual(['check-against-the-brief', 'extend-the-team', 'produce-from-a-brief', 'rank-the-demand', 'take-the-reading', 'write-a-growth-brief']);
    expect(growth.playbooks).toEqual(['measure-before-you-make', 'one-claim-per-piece', 'publish-what-holds']);
    // ONE new noun. The brief is the whole addition to the object model: no
    // second intake type, no second scorecard type, no second cost record.
    expect(growth.objectTypes).toEqual(['growth_brief']);
    expect(growth.missions).toEqual(['every-brief-measured', 'nothing-public-unchecked', 'the-team-inside-its-budget', 'what-gets-briefed']);
    // Every way an agent in the loop acts is an automation a person can read
    // and pause, never a habit in a prompt.
    expect(growth.automations).toEqual(['growth-capability-review', 'growth-debrief', 'growth-gate', 'growth-readings-due', 'growth-weekly-plan']);
    expect(growth.pages).toEqual(['growth-briefs', 'growth-cost', 'growth-measure', 'growth-team-report']);
    expect(growth.hasTrust).toBe(true);
  });
});

describe('the SEO plugin', () => {
  it('counts what it ships: four seats, the six records, the skills, the learning step and the pages', () => {
    const seo = loadPlugin('seo');
    const contents = pluginContents(seo);

    expect(seo.manifest.depends).toEqual(['data-rooms', 'wiki']);
    expect(seo.manifest.lead).toBe('seo-strategist');
    expect(contents.agents).toEqual(['seo-editor', 'seo-strategist', 'seo-writer', 'serp-analyst']);
    expect(contents.objectTypes).toEqual(['seo_audit', 'seo_batch', 'seo_keyword', 'seo_page', 'seo_prompt', 'seo_strategy']);
    expect(contents.skills).toEqual(['ai-prompts', 'audit-site', 'feedback-to-wiki', 'onboard-client', 'page-brief', 'publish-page', 'review-page', 'serp-research', 'write-page']);
    expect(contents.pages).toEqual(['seo', 'seo-audits', 'seo-keywords', 'seo-pages', 'seo-prompts', 'seo-strategy']);
    expect(contents.hasTrust).toBe(true);
    expect(seo.manifest.starters?.map(s => s.label)).toEqual(['Onboard a new client from their website', 'Audit a client\'s site', 'Plan pages for a client']);
  });
});

describe('resolvePlugins — dependency order', () => {
  it('pulls a dependency in before the plugin that needs it, once', () => {
    const order = resolvePlugins(['proposals']).map(p => p.manifest.slug);

    expect(order).toEqual(['data-rooms', 'proposals']);
  });

  it('keeps authored order for independent plugins and dedupes', () => {
    const order = resolvePlugins(['wiki', 'proposals', 'data-rooms', 'wiki']).map(p => p.manifest.slug);

    expect(order).toEqual(['wiki', 'data-rooms', 'proposals']);
  });

  it('reads the enabled set straight from a workspace directory', () => {
    const dir = makeWorkspace('plugins: [proposals]\n');

    expect(enabledPluginsFromWorkspaceDir(dir).map(p => p.manifest.slug)).toEqual(['data-rooms', 'proposals']);
    expect(enabledPluginsFromWorkspaceDir(makeWorkspace(''))).toEqual([]);
  });
});

// A project's stored list can name a plugin a later core no longer ships.
// The write paths drop it; an authored workspace.yaml still fails on it.
describe('a plugin this core no longer ships', () => {
  it('shippedPluginSlugs keeps the shipped slugs in their stored order, duplicates and all, and drops the rest', () => {
    expect(shippedPluginSlugs(['wiki', 'retired-plugin', 'proposals', 'wiki'])).toEqual(['wiki', 'proposals', 'wiki']);
    expect(shippedPluginSlugs(['retired-plugin'])).toEqual([]);
    expect(shippedPluginSlugs([])).toEqual([]);
  });

  it('resolvePlugins still refuses it by default, naming the slug', () => {
    expect(() => resolvePlugins(['retired-plugin', 'proposals'])).toThrow(/unknown plugin "retired-plugin"/);
  });

  it('resolvePlugins with skipUnshipped drops it and resolves the rest in dependency order', () => {
    const order = resolvePlugins(['retired-plugin', 'proposals', 'wiki'], { skipUnshipped: true }).map(p => p.manifest.slug);

    expect(order).toEqual(['data-rooms', 'proposals', 'wiki']);
    expect(resolvePlugins(['retired-plugin'], { skipUnshipped: true })).toEqual([]);
  });

  it('withoutPluginDependents drops it with the removed plugin and its dependents', () => {
    expect(withoutPluginDependents(['wiki', 'retired-plugin', 'data-rooms', 'proposals'], 'data-rooms')).toEqual(['wiki']);
    expect(withoutPluginDependents(['retired-plugin', 'wiki'], 'proposals')).toEqual(['wiki']);
  });

  it('the loader still fails a workspace.yaml that names it', () => {
    expect(() => loadWorkspace(makeWorkspace('plugins: [wiki, retired-plugin]\n'))).toThrow(/unknown plugin "retired-plugin"/);
  });
});

describe('loadWorkspace with plugins', () => {
  it('composes a plugin\'s resources under the workspace with origin core', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [wiki]\n'));

    expect(ws.enabledPlugins).toEqual(['wiki']);
    expect(ws.agents.map(a => a.slug)).toContain('wiki-curator');
    expect(ws.agents.find(a => a.slug === 'wiki-curator')?.origin).toBe('core');
    expect(ws.agents.find(a => a.slug === 'wiki-curator')?.resolvedSystemPrompt).toContain('true, small and read');
    expect(ws.skills.map(s => s.slug)).toEqual(expect.arrayContaining(['wiki-curation', 'wiki-context']));
    expect(ws.skills.find(s => s.slug === 'wiki-curation')?.origin).toBe('core');
    expect(ws.missions.map(m => m.slug)).toContain('wiki-current');
    // The mission's weekly cadence is the plugin's automation (ADR 0008).
    expect(ws.automations.map(a => a.slug)).toEqual(['wiki-current-check']);
    expect(ws.automations[0]!.when).toEqual({ schedule: '0 15 * * 5', timezone: 'UTC' });
    expect(ws.teams.map(t => t.slug)).toContain('wiki');
    expect(ws.trust?.rules.find(r => r.action === 'wiki.write_page')?.autoApproveAbove).toBe(0.6);
    expect(ws.sha).toContain('+wiki@2.0.0');
  });

  it('the wiki team pairs the researcher (lead, chat-facing, own ledger) with the curator (operational, shared bar)', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [wiki]\n'));
    const researcher = ws.agents.find(a => a.slug === 'wiki-researcher')!;
    const curator = ws.agents.find(a => a.slug === 'wiki-curator')!;

    expect(researcher.origin).toBe('core');
    expect(researcher).toMatchObject({ team: 'wiki', agentType: 'mission', temperature: '0.4', eyebrow: 'Wiki · Researcher' });
    expect(researcher.skills).toEqual(['wiki-research', 'wiki-context']);
    expect(researcher.harness.ownLedger).toEqual(['wiki.write_page']);
    expect(researcher.suggestions.length).toBeGreaterThanOrEqual(3);
    expect(researcher.resolvedSystemPrompt).toContain('Read the wiki first');
    expect(curator).toMatchObject({ team: 'wiki', agentType: 'operational', temperature: '0.2' });
    expect(curator.harness.ownLedger).toBeUndefined();
    expect(ws.teams.find(t => t.slug === 'wiki')?.lead).toBe('wiki-researcher');
    expect(ws.skills.find(s => s.slug === 'wiki-research')?.origin).toBe('core');
    // The researcher declares what it handles and its initiative; the curator is the quiet one.
    expect(researcher.handles).toEqual(expect.arrayContaining(['wiki', 'standing rules', 'research', 'plan', 'decision']));
    expect(researcher.initiative).toBe('high');
    expect(curator.initiative).toBe('low');

    // No automation runs the researcher: it answers turns (wiki 2.0.0).
    expect(ws.automations.filter(a => a.agent === 'wiki-researcher')).toEqual([]);
    // The researcher's writes start at review on their own ledger; the shared rule is untouched.
    expect(ws.trust?.rules.find(r => r.action === 'wiki.write_page.wiki-researcher')).toMatchObject({ enabled: false, rung: 'execute-with-approval', risk: 'low', autoApproveAbove: 0.8 });
    expect(ws.trust?.rules.find(r => r.action === 'wiki.write_page')).toMatchObject({ enabled: true, rung: 'execute-within-bounds', autoApproveAbove: 0.6 });
  });

  it('turns on a dependency and its surfaces with the plugin that needs it', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [proposals]\n'));

    expect(ws.enabledPlugins).toEqual(['data-rooms', 'proposals']);
    expect(ws.effectiveSurfaces).toEqual(['proposals']);
    expect(ws.objectTypes.map(o => o.slug)).toContain('data_room');
    expect(ws.agents.map(a => a.slug)).toEqual(expect.arrayContaining(['room-keeper', 'proposal-writer']));
    expect(ws.sha).toContain('+data-rooms@1.0.0+proposals@1.0.0');
  });

  it('lets a plugin shadow a base-pack default, and the workspace patch the plugin\'s version', () => {
    const ws = loadWorkspace(makeWorkspace(
      'extends: core@2.1.0\nuse:\n  agents: [proposal-writer]\nplugins: [proposals]\n',
      { 'agents/proposal-writer.yaml': 'extends: core\nslug: proposal-writer\nmodel: test-model\nskills: {$append: [house-style]}\n', 'skills/house-style/SKILL.md': '---\nslug: house-style\nname: House style\ndescription: ws\n---\n\nbody\n' },
    ));
    const pw = ws.agents.find(a => a.slug === 'proposal-writer');

    // The plugin's writer (document skill), not the base brief-only one; the patch layered on top.
    expect(pw?.origin).toBe('merged');
    expect(pw?.model).toBe('test-model');
    expect(pw?.skills).toEqual(expect.arrayContaining(['proposal-document', 'data-rooms', 'house-style']));
    expect(pw?.skills).not.toContain('proposal-brief');
  });

  it('a workspace file with a plugin slug and no extends marker is a hard error', () => {
    expect(() => loadWorkspace(makeWorkspace(
      'plugins: [wiki]\n',
      { 'agents/wiki-curator.yaml': 'slug: wiki-curator\nname: Mine\nsystemPrompt: x\n' },
    ))).toThrow(/collides with a base default — add `extends: core`/);
  });

  it('a same-slug workspace skill replaces the plugin skill whole-file (origin override)', () => {
    const ws = loadWorkspace(makeWorkspace(
      'plugins: [wiki]\n',
      { 'skills/wiki-context/SKILL.md': '---\nslug: wiki-context\nname: Using the wiki\ndescription: ours\n---\n\nOurs wins.\n' },
    ));
    const skill = ws.skills.find(s => s.slug === 'wiki-context');

    expect(skill?.origin).toBe('override');
    expect(skill?.body).toBe('Ours wins.');
    // What it replaced is fingerprinted, so the plugin moving on underneath
    // the override can be told apart from the override itself changing
    // (the Configure page's "behind the plugin").
    expect(skill?.baseSha).toBe(skillBodySha(join(loadPlugin('wiki').sourcePath, 'skills', 'wiki-context', 'SKILL.md')));
    expect(skill?.baseSha).not.toBe(skill?.contentSha);
  });

  it('a workspace automation or team with the plugin\'s slug replaces it outright', () => {
    const ws = loadWorkspace(makeWorkspace(
      'plugins: [wiki]\n',
      { 'automations/wiki-weekly-curation.yaml': 'slug: wiki-weekly-curation\nagent: wiki-curator\nwhen:\n  schedule: "0 9 * * 1"\ndo:\n  checkMission: wiki-current\n' },
    ));
    const auto = ws.automations.find(a => a.slug === 'wiki-weekly-curation');

    expect(auto?.when.schedule).toBe('0 9 * * 1');
    expect(ws.automations.filter(a => a.slug === 'wiki-weekly-curation')).toHaveLength(1);
  });

  it('the workspace trust rule for the same action replaces the plugin\'s', () => {
    const ws = loadWorkspace(makeWorkspace(
      'plugins: [wiki]\n',
      { 'trust.yaml': 'rules:\n  - action: wiki.write_page\n    autoApproveAbove: 0.95\n    enabled: false\n' },
    ));
    const rule = ws.trust?.rules.find(r => r.action === 'wiki.write_page');

    expect(rule?.autoApproveAbove).toBe(0.95);
    expect(rule?.enabled).toBe(false);
    expect(ws.trust?.rules.filter(r => r.action === 'wiki.write_page')).toHaveLength(1);
  });

  it('a plugin brings the source its agents read, so a workspace with no folder gets it by turning the plugin on', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [factory-desk]\n'));
    const factory = ws.sources.find(s => s.slug === 'factory');

    expect(factory?.kind).toBe('mcp');
    expect(factory?.config).toMatchObject({
      actTools: expect.arrayContaining(['request_ticket', 'answer_ticket', 'decide_ticket', 'watch_updates']),
      updatesTool: 'ticket_updates',
      updatesWatchTool: 'watch_updates',
    });
    expect(factory?.manifestDir).toBe(loadPlugin('factory-desk').sourcePath);
    // The desk reads it by slug, so the source and the agent arrive together.
    expect(ws.agents.find(a => a.slug === 'factory-desk')?.connectorSources).toContain('factory');
  });

  it('a workspace source with the plugin\'s slug replaces it outright', () => {
    const ws = loadWorkspace(makeWorkspace(
      'plugins: [factory-desk]\n',
      { 'sources/factory.yaml': 'slug: factory\nname: Our factory\nkind: mcp\nconfig:\n  readTools: [ticket_status]\n' },
    ));
    const factory = ws.sources.filter(s => s.slug === 'factory');

    expect(factory).toHaveLength(1);
    expect(factory[0]?.name).toBe('Our factory');
    expect(factory[0]?.config).toEqual({ readTools: ['ticket_status'] });
  });

  it('disable: reaches a plugin agent — and everything that names it then fails loudly, naming the agent', () => {
    // The team it leads…
    expect(() => loadWorkspace(makeWorkspace('plugins: [wiki]\ndisable:\n  agents: [wiki-researcher]\n'))).toThrow(/team "wiki" has unknown lead "wiki-researcher"/);
  });

  it('an unknown plugin fails the load with the catalogue named', () => {
    expect(() => loadWorkspace(makeWorkspace('plugins: [ledger]\n'))).toThrow(/unknown plugin "ledger"/);
  });

  it('no plugins and no pack is the unchanged path', () => {
    const ws = loadWorkspace(makeWorkspace(''));

    expect(ws.plugins).toEqual([]);
    expect(ws.enabledPlugins).toEqual([]);
    expect(ws.effectiveSurfaces).toEqual([]);
    expect(ws.agents).toEqual([]);
  });
});

describe('loadWorkspace with the growth loop', () => {
  it('composes the five seats, the one new noun, the missions and the hire bar', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [growth-loop]\naccountableUser: ops@northwind.example\n'));

    expect(ws.enabledPlugins).toEqual(['growth-loop']);
    expect(ws.agents.map(a => a.slug).sort()).toEqual(['content-producer', 'demand-strategist', 'growth-analyst', 'growth-lead', 'standards-editor']);
    expect(ws.teams.map(t => t.slug)).toEqual(['growth-loop']);
    expect(ws.objectTypes.map(o => o.slug)).toEqual(['growth_brief']);
    expect(ws.missions.map(m => m.slug).sort()).toEqual(['every-brief-measured', 'nothing-public-unchecked', 'the-team-inside-its-budget', 'what-gets-briefed']);

    // The hire is held at approval and tiered `medium`, so the ladder's ceiling
    // for it is execute-within-bounds — autonomous is never on offer for an
    // agent adding an agent, on any ledger.
    const hire = ws.trust?.rules.find(r => r.action === 'team.hire_agent');

    expect(hire).toMatchObject({ enabled: false, rung: 'execute-with-approval', risk: 'medium' });
  });

  it('ships ONE new noun, and adds only that beside another plugin\'s types', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [growth-loop, production-watch]\naccountableUser: ops@northwind.example\n'));
    const types = ws.objectTypes.map(o => o.slug).sort();

    // `incident` comes from production-watch and from nowhere else; the
    // growth loop adds `growth_brief` and stops. Two plugins shipping one slug
    // is an error, and a second intake noun would be the duplication this
    // plugin's design argued against.
    expect(types).toEqual(['growth_brief', 'incident']);

    const brief = ws.objectTypes.find(o => o.slug === 'growth_brief')!;
    const props = (brief.schema as { properties: Record<string, { description?: string }> }).properties;

    // The contract half is spelled the way core's contract and cost machinery
    // reads it, so a person reads one vocabulary and core needs nothing new.
    expect(Object.keys(props)).toEqual(expect.arrayContaining(['objective', 'acceptanceContract', 'decisionCost', 'estimateCents', 'actualCents', 'varianceCents', 'costUpdatedAt']));
    // And the half that makes it a different noun: a claim fence instead of a
    // path fence, and a verdict that arrives after publication.
    expect(Object.keys(props)).toEqual(expect.arrayContaining(['doNotClaim', 'claimClass', 'measure', 'readAfterDays', 'readings', 'verdict']));
    // It reads no other plugin's records.
    expect(props.requestId).toBeUndefined();
    // A brief is a leaf: core writes its actual from the run, so it carries no
    // rollups and there is no second cost system underneath it.
    expect(brief.rollups ?? []).toEqual([]);
  });

  it('grades the team on what moved rather than on what was published', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [growth-loop]\naccountableUser: ops@northwind.example\n'));
    const team = ws.teams.find(t => t.slug === 'growth-loop')!;
    const keys = team.measures.map(m => m.key);

    expect(keys).toContain('briefs_that_worked');
    expect(team.measures.find(m => m.key === 'briefs_that_worked')!.dimension).toBe('outcome');
    // Velocity sits BESIDE the outcome, never instead of it — deliverables made
    // that moved nothing is exactly the failure the pair makes visible.
    expect(team.measures.find(m => m.key === 'deliverables_made')!.dimension).toBe('velocity');
    // Spend is the one measure that improves by going down.
    expect(team.measures.find(m => m.key === 'growth_cents')!.direction).toBe('lower');
  });

  it('composes beside every other shipped plugin without a slug collision', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [growth-loop, production-watch, wiki, proposals]\naccountableUser: ops@northwind.example\n'));
    const slugs = ws.agents.map(a => a.slug);

    expect(new Set(slugs).size).toBe(slugs.length);
    expect(ws.enabledPlugins).toEqual(['growth-loop', 'production-watch', 'wiki', 'data-rooms', 'proposals']);

    // One rule per action across the merged ladder: the growth loop deliberately
    // does not restate a bar another plugin already holds.
    const actions = (ws.trust?.rules ?? []).map(r => r.action);

    expect(new Set(actions).size).toBe(actions.length);
  });
});

describe('loadWorkspace with the SEO app', () => {
  it('composes the team on its pinned models, with projects and the wiki turned on with it', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [seo]\naccountableUser: ops@northwind.example\n'));
    const agent = (slug: string) => ws.agents.find(a => a.slug === slug)!;

    expect(ws.enabledPlugins).toEqual(['data-rooms', 'wiki', 'seo']);
    expect(ws.teams.map(t => t.slug)).toEqual(expect.arrayContaining(['seo']));
    expect(ws.objectTypes.map(o => o.slug)).toEqual(expect.arrayContaining(['data_room', 'seo_batch', 'seo_page']));
    // Planning and writing on the strongest model; the legwork and the check on Sonnet.
    expect(agent('seo-strategist').harness).toMatchObject({ modelProvider: 'anthropic', model: 'claude-opus-5-5' });
    expect(agent('seo-writer').harness).toMatchObject({ modelProvider: 'anthropic', model: 'claude-opus-5-5' });
    expect(agent('serp-analyst').harness).toMatchObject({ modelProvider: 'anthropic', model: 'claude-sonnet-5-5', grantTools: ['serp', 'site_inventory'] });
    expect(agent('seo-editor').harness).toMatchObject({ modelProvider: 'anthropic', model: 'claude-sonnet-5-5' });
    // The writer and the editor work from the client's project: never the
    // agency's brand, never a search across every client's material.
    expect(agent('seo-writer').harness).toMatchObject({ excludeTools: ['get_brand', 'search_knowledge'] });
    expect(agent('seo-editor').harness).toMatchObject({ excludeTools: ['get_brand', 'search_knowledge'] });
    // Feedback on a sign-off becomes rules the writer and the editor read.
    expect(agent('seo-writer').learningSteps).toEqual(['seo-feedback']);
    expect(ws.learningSteps.find(s => s.name === 'seo-feedback')?.agents).toEqual(['seo-writer', 'seo-editor']);
  });

  it('a project carries its own gate sizes, and the page records belong to a project', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [seo]\naccountableUser: ops@northwind.example\n'));
    const props = (slug: string) => (ws.objectTypes.find(o => o.slug === slug)!.schema as { properties: Record<string, unknown> }).properties;

    expect(Object.keys(props('data_room'))).toEqual(expect.arrayContaining(['seoGate', 'voice', 'siteInventory', 'competitors']));

    // One voice line shape for every field, each line sourced.
    const voice = props('data_room').voice as { properties: Record<string, { items?: unknown; required?: string[] }> };

    expect(voice.properties.bannedPhrases!.items).toEqual(voice.properties.pointOfView);
    expect(voice.properties.pointOfView!.required).toEqual(['text', 'source']);
    expect(Object.keys(props('seo_page'))).toEqual(expect.arrayContaining(['projectId', 'batchId', 'keyword', 'status', 'serpArtifactId', 'briefArtifactId', 'draftArtifactId', 'publishedUrl', 'pullRequestUrl']));
    expect(Object.keys(props('seo_batch'))).toEqual(expect.arrayContaining(['projectId', 'topic', 'keywords', 'destination']));
  });

  it('grades the team on pages approved and published, never on pages written alone', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [seo]\naccountableUser: ops@northwind.example\n'));
    const team = ws.teams.find(t => t.slug === 'seo')!;

    expect(team.lead).toBe('seo-strategist');
    expect(team.measures.find(m => m.key === 'pages_published')).toMatchObject({ dimension: 'outcome', source: { kind: 'observed', rows: 'published-pages' } });
    expect(team.measures.find(m => m.key === 'pages_signed_off')).toMatchObject({ dimension: 'quality', source: { kind: 'human-confirmed', askKinds: ['signoff'] } });
    expect(team.measures.find(m => m.key === 'drafts_written')!.dimension).toBe('velocity');
  });

  it('holds a direct write to a page for a person; a signed-off page publishes as a draft on its own, and going live is always asked', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [seo]\naccountableUser: ops@northwind.example\n'));
    const rule = (action: string) => ws.trust?.rules.find(r => r.action === action);

    expect(rule('objects.update_meta.seo_page')).toMatchObject({ enabled: false, rung: 'execute-with-approval' });
    // A person approves a page once, on its run's sign-off; publishing it as an
    // unmerged pull request or a not-live draft then runs on that.
    expect(rule('seo.record_signoff')).toMatchObject({ enabled: true, rung: 'execute-within-bounds', risk: 'low' });
    expect(rule('site.publish_page')).toMatchObject({ enabled: true, rung: 'execute-within-bounds' });
    expect(rule('site.publish_live')).toMatchObject({ enabled: false, rung: 'execute-with-approval', risk: 'high' });
  });

  it('composes beside every other shipped plugin with one trust rule per action', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [seo, marketing, growth-loop, production-watch, proposals, meeting-followup]\naccountableUser: ops@northwind.example\n'));
    const slugs = ws.agents.map(a => a.slug);
    const actions = (ws.trust?.rules ?? []).map(r => r.action);

    expect(new Set(slugs).size).toBe(slugs.length);
    expect(new Set(actions).size).toBe(actions.length);
  });
});

describe('the client-documents template', () => {
  it('loads from plugins alone — writer, keeper, room type, surfaces', () => {
    const ws = loadWorkspace('packages/core/templates/workspaces/client-documents');

    expect(ws.enabledPlugins).toEqual(['data-rooms', 'proposals']);
    expect(ws.manifest.lead).toBe('proposal-writer');
    expect(ws.agents.map(a => a.slug).sort()).toEqual(['proposal-writer', 'room-keeper']);
    expect(ws.objectTypes.map(o => o.slug)).toEqual(['data_room']);
    expect(ws.effectiveSurfaces).toEqual(['proposals']);
    expect(ws.teams.map(t => t.slug).sort()).toEqual(['data-rooms', 'proposals']);
  });
});

// Chris, 2026-10-03: a plugin's option, set by the workspace — the dashboards
// plugin refreshes on its cadence only when `scheduledRefresh` is on.
describe('plugin settings', () => {
  const refresh = (ws: ReturnType<typeof loadWorkspace>) => ws.automations.find(a => a.slug === 'dashboards-refresh');

  it('applies a setting-gated automation disabled while the setting is at its default (off)', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [dashboards]\n'));

    expect(refresh(ws)).toMatchObject({ status: 'disabled', setting: 'scheduledRefresh', when: { schedule: '0 7 * * 1-5' }, do: { checkMission: 'dashboards-current' } });
  });

  it('applies it active when the workspace turns the setting on', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [dashboards]\npluginSettings:\n  dashboards:\n    scheduledRefresh: true\n'));

    expect(refresh(ws)?.status).toBe('active');
  });

  it('keeps it off when the workspace says false', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [dashboards]\npluginSettings:\n  dashboards:\n    scheduledRefresh: false\n'));

    expect(refresh(ws)?.status).toBe('disabled');
  });

  it('fails the load on a setting the plugin does not declare, or a plugin that is not on', () => {
    expect(() => loadWorkspace(makeWorkspace('plugins: [dashboards]\npluginSettings:\n  dashboards:\n    scheduledRefreshes: true\n'))).toThrow(/has no setting "scheduledRefreshes" \(it has scheduledRefresh\)/);
    expect(() => loadWorkspace(makeWorkspace('plugins: [wiki]\npluginSettings:\n  dashboards:\n    scheduledRefresh: true\n'))).toThrow(/plugin "dashboards", which is not on/);
  });

  it('refuses setting: on a workspace\'s own automation', () => {
    const files = { 'automations/mine.yaml': 'slug: mine\nsetting: scheduledRefresh\nagent: dashboard-analyst\nwhen:\n  schedule: "0 7 * * 1"\ndo:\n  checkMission: dashboards-current\n' };

    expect(() => loadWorkspace(makeWorkspace('plugins: [dashboards]\n', files))).toThrow(/setting: is for a plugin's automations/);
  });
});

// Chris, 2026-10-23: two client calls in a week and nothing followed up.
describe('the meeting-followup plugin', () => {
  it('turns on with data rooms: the triage, the approval, the writer, and two moments its owner hears about', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [meeting-followup]\naccountableUser: ops@northwind.example\n'));
    const auto = (slug: string) => ws.automations.find(a => a.slug === slug);

    expect(ws.enabledPlugins).toEqual(['data-rooms', 'meeting-followup']);
    expect(auto('meeting-triage')).toMatchObject({ when: { event: 'meeting.transcript_ready' }, do: { job: 'meeting-followup', input: { phase: 'triage', agent: 'followup-writer' } } });
    expect(auto('meeting-followup-approved')).toMatchObject({ when: { event: 'meeting.followup_approved' }, do: { job: 'meeting-followup', input: { phase: 'draft' } } });
    expect(auto('meeting-followup-write')).toMatchObject({ when: { event: 'meeting.followup_owed' }, do: { checkMission: 'meetings-followed-up', requireTool: 'propose_action:gmail.send' } });
    expect(ws.agents.map(a => a.slug)).toContain('followup-writer');
    expect(ws.notifications.map(n => [n.kind, n.event])).toEqual(expect.arrayContaining([
      ['followup-awaiting', 'meeting.followup_awaiting'],
      ['followup-ready', 'meeting.followup_ready'],
    ]));
  });
});

// Chris, 2026-11-10: ask in a Slack thread, the delivery factory builds, the thread hears back.
describe('the factory-desk plugin', () => {
  it('turns on with the desk, its two skills and the job that carries the factory\'s updates to the thread', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [factory-desk]\naccountableUser: ops@northwind.example\n'));
    const desk = ws.agents.find(a => a.slug === 'factory-desk');

    expect(ws.enabledPlugins).toEqual(['factory-desk']);
    expect(desk).toMatchObject({ skills: ['take-a-request', 'unblock-a-ticket'], connectorSources: ['factory'] });
    // A bug report in a thread is a ticket for the factory, not a proposed rule (2026-11-10: the first real mention was filed as feedback).
    expect(desk?.harness?.excludeTools).toContain('file_feedback');
    expect(ws.automations.find(a => a.slug === 'factory-updates')).toMatchObject({ when: { schedule: '7 * * * *' }, do: { job: 'mcp-updates' } }); // a sweep: the factory pings when it has something
  });
});

describe('the marketing plugin (ADR 0008)', () => {
  it('runs on local time, delivers when the check finishes, and wakes between mornings only when the guard raises something', () => {
    const ws = loadWorkspace(makeWorkspace('plugins: [marketing]\ndefaults:\n  timezone: America/New_York\n'));
    const bySlug = new Map(ws.automations.map(a => [a.slug, a]));

    expect([...bySlug.keys()].sort()).toEqual(['marketing-alert', 'marketing-daily-update', 'marketing-guard', 'marketing-weekend-summary']);
    // `timezone: workspace` — 6:30 on the workspace's own clock, whatever zone that is.
    expect(bySlug.get('marketing-daily-update')?.when).toEqual({ schedule: '30 6 * * 1-5', timezone: 'America/New_York' });
    expect(bySlug.get('marketing-guard')?.do).toMatchObject({ job: 'ads-guard' });
    expect(bySlug.get('marketing-alert')?.when.event).toEqual(['ads.ad_limited', 'ads.pacing_off', 'ads.first_conversion']);
    expect(ws.missions.find(m => m.slug === 'daily-marketing-update')?.deliver).toEqual({ email: true });
    expect(ws.deprecations).toEqual([]);
  });
});
