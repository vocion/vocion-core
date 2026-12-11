/**
 * Grants deny lists at workspace load: an entry that names nothing, or an
 * `mcp:<slug>` for a source the workspace does not ship, fails the load with
 * the file and entry named; a misspelled setting under `harness` loads with a
 * warning, a former key name loads quietly. Fictional fixtures (Northwind).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadWorkspace, WorkspaceValidationError } from './loader';

const dirs: string[] = [];

/**
 * A workspace with one agent, and whatever else the test writes.
 * @param opts - What to write.
 * @param opts.defaults - Lines under `defaults:` in workspace.yaml, already indented.
 * @param opts.harness - Lines under the agent's `harness:`, already indented.
 * @param opts.mcpSource - Whether to ship an MCP source named `billing-mcp`.
 */
function workspace(opts: { defaults?: string; harness?: string; mcpSource?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), 'cc-grants-deny-'));
  dirs.push(dir);
  const defaults = opts.defaults ? `defaults:\n${opts.defaults}` : '';
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\norgId: proj_grants_deny\nname: Northwind\n${defaults}`);
  mkdirSync(join(dir, 'agents'));
  const harness = opts.harness ? `harness:\n${opts.harness}` : '';
  writeFileSync(join(dir, 'agents', 'support-lead.yaml'), `slug: support-lead\nname: Support lead\nsystemPrompt: Be helpful.\n${harness}`);
  if (opts.mcpSource) {
    mkdirSync(join(dir, 'sources'));
    writeFileSync(join(dir, 'sources', 'billing-mcp.yaml'), 'slug: billing-mcp\nname: Billing\nkind: mcp\nconfig: {}\n');
  }
  return dir;
}

/**
 * The error a load throws, or a failed test when it loads.
 * @param dir - The workspace.
 */
function loadFailure(dir: string): WorkspaceValidationError {
  try {
    loadWorkspace(dir);
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceValidationError);

    return error as WorkspaceValidationError;
  }
  throw new Error('the workspace loaded, and was expected to fail');
}

afterAll(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('deny entries are checked when the workspace loads', () => {
  it('fails a misspelled workspace entry, naming workspace.yaml and the entry', () => {
    const failure = loadFailure(workspace({ defaults: '  grants:\n    deny: [gmial]\n' }));

    expect(failure.file).toMatch(/workspace\.yaml$/);
    expect(failure.issues).toHaveLength(1);
    expect(failure.issues[0]).toContain('workspace.yaml defaults.grants.deny');
    expect(failure.issues[0]).toContain('"gmial"');
  });

  it('fails an agent\'s mcp:<slug> with no such source, naming the agent file, the entry and the slug', () => {
    const failure = loadFailure(workspace({ harness: '  grants:\n    deny: [\'mcp:billing-mcp\']\n' }));

    expect(failure.issues[0]).toContain('support-lead.yaml harness.grants.deny');
    expect(failure.issues[0]).toContain('"mcp:billing-mcp"');
    expect(failure.issues[0]).toContain('"billing-mcp"');
  });

  it('loads when the MCP source is shipped', () => {
    const loaded = loadWorkspace(workspace({ harness: '  grants:\n    deny: [\'mcp:billing-mcp\']\n', mcpSource: true }));

    expect(loaded.agents[0]!.harness?.grants?.deny).toEqual(['mcp:billing-mcp']);
  });

  it('reports every bad entry in one failure, workspace and agent together', () => {
    const failure = loadFailure(workspace({ defaults: '  grants:\n    deny: [gmial, gmail]\n', harness: '  grants:\n    deny: [slak]\n' }));

    expect(failure.issues).toHaveLength(2);
    expect(failure.issues.join('\n')).toContain('"gmial"');
    expect(failure.issues.join('\n')).toContain('"slak"');
  });

  it('loads valid entries of every kind, a retired id included', () => {
    const loaded = loadWorkspace(workspace({ defaults: '  grants:\n    deny: [gmail.send, send_email, org.change.hire_agent, git.merge, browser]\n' }));

    expect(loaded.manifest.defaults?.grants?.deny).toEqual(['gmail.send', 'send_email', 'org.change.hire_agent', 'git.merge', 'browser']);
  });

  it('loads an emptied list, `deny: []` or `grants: {}`, as denying nothing', () => {
    const empty = loadWorkspace(workspace({ defaults: '  grants:\n    deny: []\n', harness: '  grants: {}\n' }));

    expect(empty.manifest.defaults?.grants?.deny).toEqual([]);
    expect(empty.agents[0]!.harness.grants?.deny).toEqual([]);
  });

  it('loads a workspace that writes no grants, with no warning about one', () => {
    const loaded = loadWorkspace(workspace({}));

    expect(loaded.manifest.defaults?.grants).toBeUndefined();
    expect(loaded.deprecations ?? []).toEqual([]);
  });
});

describe('setting names under harness', () => {
  it('a misspelled key loads with a warning that names the key and the file', () => {
    const loaded = loadWorkspace(workspace({ harness: '  grant:\n    deny: [gmail]\n' }));
    const warning = (loaded.deprecations ?? []).find(d => d.resource === 'agent' && d.slug === 'support-lead');

    expect(warning?.message).toContain('"grant"');
    expect(warning?.message).toContain('support-lead.yaml');
    expect(loaded.agents[0]!.harness?.grants).toBeUndefined();
  });

  it('the former key `provider` loads quietly', () => {
    const loaded = loadWorkspace(workspace({ harness: '  provider: local\n' }));

    expect(loaded.deprecations ?? []).toEqual([]);
  });
});
