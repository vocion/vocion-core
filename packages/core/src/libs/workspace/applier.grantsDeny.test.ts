/**
 * Workspace apply writes the grants deny lists the YAML declares: the
 * workspace's onto `project.grants_deny` and an agent's into its harness
 * config, and a later apply with no list clears them, so the YAML stays the
 * source of truth. Fictional fixtures (Northwind).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { agentSchema, projectSchema, tenantAccountSchema, workspaceVersionSchema } = await import('@/models/Schema');
const { applyWorkspace } = await import('./applier');
const { loadWorkspace } = await import('./loader');
const { loadDenyLists } = await import('@/services/grants/denyLists');

const ORG = 'org_applier_grants_deny';
const dirs: string[] = [];

/**
 * A one-agent workspace.
 * @param opts - The lists.
 * @param opts.workspace - Workspace entries, or omitted for no `grants`.
 * @param opts.agent - The agent's entries, or omitted for no `grants`.
 */
function writeFixture(opts: { workspace?: string[]; agent?: string[] }): string {
  const dir = mkdtempSync(join(tmpdir(), 'cc-applier-grants-'));
  dirs.push(dir);
  const defaults = opts.workspace ? `defaults:\n  grants:\n    deny: [${opts.workspace.join(', ')}]\n` : '';
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\norgId: ${ORG}\nname: Northwind\n${defaults}`);
  mkdirSync(join(dir, 'agents'));
  const harness = opts.agent ? `harness:\n  grants:\n    deny: [${opts.agent.join(', ')}]\n` : '';
  writeFileSync(join(dir, 'agents', 'support-lead.yaml'), `slug: support-lead\nname: Support lead\nsystemPrompt: Be helpful.\n${harness}`);
  return dir;
}

const apply = async (opts: { workspace?: string[]; agent?: string[] }) => applyWorkspace(loadWorkspace(writeFixture(opts)), { orgId: ORG });

beforeEach(async () => {
  await db.insert(tenantAccountSchema).values({ id: 'acct-applier-grants', name: 'Northwind', slug: 'northwind-applier-grants' }).onConflictDoNothing();
  await db.insert(projectSchema).values({ id: ORG, accountId: 'acct-applier-grants', slug: 'northwind-applier-grants', name: 'Northwind' });
});

afterEach(async () => {
  await db.delete(agentSchema).where(eq(agentSchema.orgId, ORG));
  await db.delete(workspaceVersionSchema).where(eq(workspaceVersionSchema.orgId, ORG));
  await db.delete(projectSchema).where(eq(projectSchema.id, ORG));
});

afterAll(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('workspace apply: grants deny lists', () => {
  it('writes both lists, and the check reads them back for that agent', async () => {
    const result = await apply({ workspace: ['gmail'], agent: ['send_email'] });

    expect(result.errors).toEqual([]);

    const lists = await loadDenyLists(ORG, 'support-lead');

    expect(lists).toEqual({ workspace: ['gmail'], agent: ['send_email'], agentSlug: 'support-lead' });
  });

  it('clears both lists on an apply whose YAML writes none', async () => {
    await apply({ workspace: ['gmail'], agent: ['send_email'] });
    const result = await apply({});

    expect(result.errors).toEqual([]);
    expect(await loadDenyLists(ORG, 'support-lead')).toEqual({ workspace: [], agent: [], agentSlug: 'support-lead' });
  });

  it('applies an emptied list, `deny: []`, and stores it as no list', async () => {
    await apply({ workspace: ['gmail'] });
    const result = await apply({ workspace: [], agent: [] });

    expect(result.errors).toEqual([]);

    const [row] = await db.select({ grantsDeny: projectSchema.grantsDeny }).from(projectSchema).where(eq(projectSchema.id, ORG));

    expect(row!.grantsDeny).toBeNull();
    expect(await loadDenyLists(ORG, 'support-lead')).toEqual({ workspace: [], agent: [], agentSlug: 'support-lead' });
  });

  it('replaces the workspace list rather than adding to it', async () => {
    await apply({ workspace: ['gmail'] });
    await apply({ workspace: ['browser'] });

    expect((await loadDenyLists(ORG, null)).workspace).toEqual(['browser']);
  });
});
