/**
 * `defaults.learningRuleMaxChars` through a `workspace:apply`: it lands on the
 * project row, an identical re-apply leaves the row untouched, a changed value
 * replaces it, and removing the key clears it back to NULL (the shipped 600).
 * Seed rules in learnings/*.yaml are authored in the repo and are never held
 * to the limit.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { memoryNamespaceSchema, memorySchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { applyWorkspace } = await import('./applier');
const { loadWorkspace } = await import('./loader');
const { learningRuleMaxCharsFor } = await import('@/services/learnings/ruleLimit');
const { getNamespace } = await import('@/services/MemoryService');
const { eq } = await import('drizzle-orm');

const ORG = 'proj-rule-limit-apply';
const dirs: string[] = [];

/**
 * A workspace folder for this project.
 * @param opts - What it authors.
 * @param opts.limit - `defaults.learningRuleMaxChars`, if any.
 * @param opts.seedRule - A seed rule's text for a `moderation` learning step.
 */
function folder(opts: { limit?: number; seedRule?: string }): string {
  const dir = mkdtempSync(join(tmpdir(), 'cc-rule-limit-'));
  dirs.push(dir);
  const defaults = opts.limit === undefined ? '' : `defaults:\n  learningRuleMaxChars: ${opts.limit}\n`;
  writeFileSync(join(dir, 'workspace.yaml'), `version: 1\norgId: ${ORG}\nname: Bellwater Events\n${defaults}`);
  if (opts.seedRule) {
    mkdirSync(join(dir, 'learnings'));
    writeFileSync(join(dir, 'learnings', 'moderation.yaml'), `name: moderation\ntitle: Moderation\ndescription: Rules for event moderation.\nrules:\n  - id: venue-policy\n    text: ${JSON.stringify(opts.seedRule)}\n`);
  }
  return dir;
}

async function project() {
  const [row] = await db.select({ limit: projectSchema.learningRuleMaxChars, updatedAt: projectSchema.updatedAt }).from(projectSchema).where(eq(projectSchema.id, ORG));
  return row!;
}

async function apply(dir: string) {
  return applyWorkspace(loadWorkspace(dir), { orgId: ORG, appliedBy: 'test' });
}

beforeEach(async () => {
  await db.delete(memorySchema);
  await db.delete(memoryNamespaceSchema);
  await db.delete(projectSchema);
  await db.delete(tenantAccountSchema);
  await db.insert(tenantAccountSchema).values({ id: 'acct-rule-limit-apply', name: 'Bellwater Hall', slug: 'bellwater-rule-limit-apply' });
  await db.insert(projectSchema).values({ id: ORG, accountId: 'acct-rule-limit-apply', slug: 'events', name: 'Bellwater Events' });
});

afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('defaults.learningRuleMaxChars through an apply', () => {
  it('lands on the project and becomes the limit the writes read', async () => {
    await apply(folder({ limit: 5000 }));

    expect((await project()).limit).toBe(5000);
    expect(await learningRuleMaxCharsFor(ORG)).toBe(5000);
  });

  it('leaves the row untouched on an identical re-apply', async () => {
    await apply(folder({ limit: 5000 }));
    const before = (await project()).updatedAt;
    await new Promise(resolve => setTimeout(resolve, 20));

    await apply(folder({ limit: 5000 }));

    expect((await project()).updatedAt).toEqual(before);
  });

  it('replaces the value when the YAML changes it', async () => {
    await apply(folder({ limit: 5000 }));
    await apply(folder({ limit: 1200 }));

    expect((await project()).limit).toBe(1200);
  });

  it('clears to NULL when the key is removed, which reads as the shipped 600', async () => {
    await apply(folder({ limit: 5000 }));
    await apply(folder({}));

    expect((await project()).limit).toBeNull();
    expect(await learningRuleMaxCharsFor(ORG)).toBe(600);
  });

  it('leaves a workspace that never set it at NULL', async () => {
    await apply(folder({}));

    expect((await project()).limit).toBeNull();
  });

  it('seeds a YAML rule longer than the limit, because seed rules are not held to it', async () => {
    const seed = `Approve a venue only when its address is on file. ${'Name the exception and why it applies. '.repeat(20)}`.trim();

    expect(seed.length).toBeGreaterThan(600);

    await apply(folder({ seedRule: seed }));

    expect((await getNamespace(ORG, 'moderation')).rules.map(r => r.ruleText)).toEqual([seed]);
  });
});

describe('the database guard', () => {
  it('refuses a stored value outside 600–5000, whatever wrote it', async () => {
    await expect(db.update(projectSchema).set({ learningRuleMaxChars: 599 }).where(eq(projectSchema.id, ORG))).rejects.toThrow();
    await expect(db.update(projectSchema).set({ learningRuleMaxChars: 5001 }).where(eq(projectSchema.id, ORG))).rejects.toThrow();
  });
});
