/**
 * Workspace load checks for the grants deny lists and for setting names.
 *
 * Two jobs, both run by `loadWorkspace`, so `workspace:check` and apply
 * report the same thing before anything is written:
 *
 *   1. A deny entry that names nothing (`gmial`) fails the load, naming the
 *      file and the entry, and so does `mcp:<slug>` for an MCP source the
 *      workspace being loaded does not ship. Read against the YAML, not the
 *      database, so removing a source and its deny in one change passes
 *      (`libs/actions/denyList.ts` `denyEntryProblems`).
 *   2. A key under `defaults:` or an agent's `harness:` that the schema does
 *      not know is a warning, not an error. Those blocks strip unknown keys,
 *      so a misspelled `grant:` used to vanish without a word; failing the
 *      load instead would break every workspace that carries a key a later
 *      core retired. Known former names (`provider`, now `runsOn`) stay quiet.
 */

import type { Deprecation } from './missionSchedules';
import type { WorkspaceManifest } from './schemas';
import type { DenyLists } from '@/libs/actions/denyMatch';
import { parse as parseYaml } from 'yaml';
import { blockedSites } from '@/libs/actions/browserSites';
import { blockedByDenyLists, denyEntryProblems, denyEntryProblemSentence } from '@/libs/actions/denyList';
import { HarnessBlockSchema, WorkspaceDefaultsSchema } from './schemas';
import { readWorkspaceTextFile } from './template-vars';

/** Former harness key names that still load and are read under their new name. */
const QUIET_FORMER_HARNESS_KEYS: readonly string[] = ['provider'];

/** What the deny check needs of an agent: where it was read from and its list. */
type AgentDenySource = { slug: string; sourceFile: string; harness?: { grants?: { deny?: string[] } } };

/** What the deny check needs of a source: its slug and kind. */
type SourceKindOf = { slug: string; kind: string };

/**
 * Every deny entry in the workspace that cannot be applied, each as a sentence
 * naming its file, the setting and the entry. Empty when all apply.
 * @param manifestFile - The workspace.yaml path.
 * @param manifest - The parsed workspace manifest.
 * @param agents - The loaded agents.
 * @param sources - The loaded sources, the workspace's and its plugins'.
 */
export function denyListIssues(manifestFile: string, manifest: WorkspaceManifest, agents: readonly AgentDenySource[], sources: readonly SourceKindOf[]): string[] {
  const mcpSourceSlugs = new Set(sources.filter(source => source.kind === 'mcp').map(source => source.slug));
  const issues: string[] = [];
  for (const problem of denyEntryProblems(manifest.defaults?.grants?.deny ?? [], mcpSourceSlugs)) {
    issues.push(denyEntryProblemSentence(`${manifestFile} defaults.grants.deny`, problem));
  }
  for (const agent of agents) {
    for (const problem of denyEntryProblems(agent.harness?.grants?.deny ?? [], mcpSourceSlugs)) {
      issues.push(denyEntryProblemSentence(`${agent.sourceFile} harness.grants.deny`, problem));
    }
  }
  return issues;
}

/**
 * Warnings for keys in one raw settings block that the schema does not read.
 * @param block - The raw block as written (anything; a non-object warns nothing).
 * @param knownKeys - The keys the schema reads.
 * @param quietKeys - Former names that load quietly.
 * @param where - What the warning names.
 * @param where.resource - `workspace` or `agent`.
 * @param where.slug - The workspace's `defaults` or the agent's slug.
 * @param where.file - The file the block is in.
 * @param where.blockName - `defaults` or `harness`.
 */
export function unknownKeyWarnings(
  block: unknown,
  knownKeys: ReadonlySet<string>,
  quietKeys: readonly string[],
  where: { resource: string; slug: string; file: string; blockName: string },
): Deprecation[] {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    return [];
  }
  const warnings: Deprecation[] = [];
  for (const key of Object.keys(block)) {
    if (knownKeys.has(key) || quietKeys.includes(key)) {
      continue;
    }
    warnings.push({
      resource: where.resource,
      slug: where.slug,
      message: `${where.file}: "${key}" under ${where.blockName} is not a setting this core reads, so it was ignored. Check the spelling (docs/entities/agent.md and docs/workspace.md list the settings).`,
    });
  }
  return warnings;
}

/**
 * Warnings for unknown keys under an agent's raw `harness:` block.
 * @param raw - The agent's raw YAML object.
 * @param file - The agent's file.
 */
export function harnessKeyWarnings(raw: unknown, file: string): Deprecation[] {
  const agent = (raw && typeof raw === 'object' ? raw : {}) as { slug?: unknown; harness?: unknown };
  const slug = typeof agent.slug === 'string' ? agent.slug : file;
  return unknownKeyWarnings(agent.harness, new Set(Object.keys(HarnessBlockSchema.shape)), QUIET_FORMER_HARNESS_KEYS, { resource: 'agent', slug, file, blockName: 'harness' });
}

/**
 * Warnings for unknown keys under workspace.yaml's raw `defaults:` block.
 * Reads the file again as written, since the parsed manifest has already
 * dropped what it did not know. An unreadable file warns nothing: the load
 * has already read and validated it.
 * @param manifestFile - The workspace.yaml path.
 */
export function defaultsKeyWarnings(manifestFile: string): Deprecation[] {
  let raw: unknown;
  try {
    raw = parseYaml(readWorkspaceTextFile(manifestFile));
  } catch (error) {
    // A workspace written as workspace.yml has no workspace.yaml to read.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    console.warn('workspace load: workspace.yaml could not be read again to check its defaults keys', { manifestFile, error: error instanceof Error ? error.message : String(error) });
    return [];
  }
  const defaults = (raw && typeof raw === 'object' ? (raw as { defaults?: unknown }).defaults : undefined);
  return unknownKeyWarnings(defaults, new Set(Object.keys(WorkspaceDefaultsSchema.shape)), [], { resource: 'workspace', slug: 'defaults', file: manifestFile, blockName: 'defaults' });
}

/**
 * The lines workspace:check and apply print for the grants deny lists: for
 * each agent, every action, kind of change, MCP server and browser site it
 * ends up blocked from, with the entry that blocks it and whose list that
 * entry is on. Nothing when neither the workspace nor any agent denies
 * anything, so a workspace that writes no `grants` prints what it always did.
 * @param manifest - The parsed workspace manifest.
 * @param agents - The loaded agents.
 */
export function deniedReportLines(manifest: WorkspaceManifest, agents: readonly AgentDenySource[]): string[] {
  const workspaceList = manifest.defaults?.grants?.deny ?? [];
  const anyAgentList = agents.some(agent => (agent.harness?.grants?.deny ?? []).length > 0);
  if (workspaceList.length === 0 && !anyAgentList) {
    return [];
  }
  const lines = ['grants deny lists (docs/guides/permissions.md):'];
  if (workspaceList.length > 0) {
    lines.push(`  workspace (defaults.grants.deny): ${workspaceList.join(', ')}`);
  }
  for (const agent of agents) {
    const lists: DenyLists = { workspace: workspaceList, agent: agent.harness?.grants?.deny ?? [], agentSlug: agent.slug };
    lines.push(`  ${agent.slug} is blocked from:`);
    for (const item of blockedByDenyLists(lists)) {
      lines.push(`    ${item.what}: "${item.match.entry}" (${item.match.list} list)`);
    }
    for (const site of blockedSites(lists)) {
      lines.push(`    browser runs opening ${site.hosts.join(', ')}: "${site.match.entry}" (${site.match.list} list)`);
    }
  }
  return lines;
}
