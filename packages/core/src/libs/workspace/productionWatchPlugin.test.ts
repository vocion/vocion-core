import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkspace } from './loader';
import { loadPlugin, pluginContents } from './plugins';

// PRODUCTION WATCH — one seat, one skill, one record, one watch, one
// notification; it stands alone, and `incident.opened` carries the typed
// cause for whatever else a workspace runs.

const dirs: string[] = [];

function workspace(plugins: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'production-watch-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\norgId: test_org\nname: test\naccountableUser: ops@northwind.example\nplugins: [${plugins}]\n`);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('the production-watch plugin', () => {
  it('ships small: one seat, one skill, one record, the watch and its answer', () => {
    const p = pluginContents(loadPlugin('production-watch'));

    expect(p.agents).toEqual(['on-call-engineer']);
    expect(p.skills).toEqual(['debug-a-production-error']);
    expect(p.objectTypes).toEqual(['incident']);
    expect(p.automations).toEqual(['error-watch', 'incident-opened']);
    expect(p.missions).toEqual(['answer-every-incident']);
  });

  it('stands alone: the watch runs the core job on a schedule, the seat holds the Sentry reads, a person hears once per incident', () => {
    const ws = loadWorkspace(workspace('production-watch'));

    expect(ws.sha).toContain('+production-watch@0.5.0');
    expect(ws.automations.find(a => a.slug === 'error-watch')).toMatchObject({ status: 'active', when: { schedule: '*/10 * * * *' }, do: { job: 'error-watch', input: { recordType: 'incident', events: { opened: 'incident.opened', updated: 'incident.updated' }, threshold: 20, windowMinutes: 10 } } });
    expect(ws.agents.find(a => a.slug === 'on-call-engineer')?.harness?.grantTools).toEqual(['sentry_issues', 'sentry_issue']);
    expect(ws.notifications).toEqual([expect.objectContaining({ kind: 'incident', event: 'incident.opened', dedupe: 'incident:{incidentId}', source: 'plugin:production-watch' })]);
    // It reads no other plugin's records: its one seat works with incidents
    // only, and an incident's product is a plain field, not a link.
    expect(ws.automations.every(a => a.agent === 'on-call-engineer')).toBe(true);
    expect(ws.agents.find(a => a.slug === 'on-call-engineer')?.objectTypes).toEqual(['incident']);

    const incident = ws.objectTypes.find(t => t.slug === 'incident')?.schema as { properties: Record<string, unknown> };

    expect(incident.properties.requestId).toBeUndefined();
    expect(incident.properties.product).toBeDefined();
  });

  it('beside another plugin with notifications of its own, the kinds do not collide', () => {
    const ws = loadWorkspace(workspace('meeting-followup, production-watch'));
    const kinds = ws.notifications.map(n => n.kind);

    expect(new Set(kinds).size).toBe(kinds.length);
    expect(kinds).toEqual(expect.arrayContaining(['incident', 'followup-awaiting', 'followup-ready']));
  });
});

describe('the Incidents page', () => {
  it('is one page in its own section: open incidents first, then the latest resolved, live, and says what is watched when empty', async () => {
    const { readWorkspacePages } = await import('./pages');
    const { pages, issues } = readWorkspacePages({ enabledPlugins: ['production-watch'], mounted: false });
    const page = pages.find(p => p.slug === 'incidents');

    expect(issues).toEqual([]);
    expect(pages.filter(p => p.origin === 'plugin:production-watch').map(p => p.slug)).toEqual(['incidents']);
    expect(page).toMatchObject({
      title: 'Incidents',
      nav: { section: 'Production Watch' },
      source: { kind: 'objects', objectType: 'incident' },
      groupBy: 'meta.status',
      groupOrder: [{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Recently resolved', limit: 20 }],
      live: { follow: ['list:incident'] },
      empty: { text: 'No open incidents.', watch: { automation: 'error-watch', items: 'projects', itemLabel: 'project', in: 'Sentry' } },
      pluginPanel: false,
      rowsTitle: 'Incidents',
      blocks: [{ kind: 'monitors', position: 'above', automations: ['error-watch'] }, { kind: 'checkLog', position: 'below', automations: ['error-watch'], limit: 40 }],
    });
    expect(page!.fields!.map(f => f.key)).toEqual(['title', 'issue', 'product', 'events', 'lastSeen', 'cause', 'status', 'action']);
    expect(page!.fields!.find(f => f.key === 'issue')).toMatchObject({ from: 'meta.url', format: 'link', labelFrom: 'meta.shortId' });
  });

  it('reads INC-<id>', () => {
    const ws = loadWorkspace(workspace('production-watch'));

    expect(ws.objectTypes.find(t => t.slug === 'incident')?.code).toBe('INC');
  });
});

describe('an error answered as it stands now', () => {
  it('an incident the on-call engineer opens is done for you, with Undo', () => {
    const ws = loadWorkspace(workspace('production-watch'));

    expect(pluginContents(loadPlugin('production-watch')).hasTrust).toBe(true);
    expect(ws.trust?.rules.find(r => r.action === 'objects.propose_candidate.incident')).toMatchObject({ enabled: true, rung: 'execute-within-bounds', autoApproveAbove: 0.5 });
  });

  it('the debugging skill asks whether it is still happening before any move', () => {
    const ws = loadWorkspace(workspace('production-watch'));
    const skill = ws.skills.find(s => s.slug === 'debug-a-production-error');
    const body = skill?.body ?? '';

    expect(body.indexOf('## 3. Is it still happening?')).toBeGreaterThan(0);
    expect(body.indexOf('## 3. Is it still happening?')).toBeLessThan(body.indexOf('## 5. Decide and move (only while it is still happening)'));
    expect(body).toContain('File no request, open no incident, raise no alert');
  });
});
