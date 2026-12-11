/**
 * Reads the grants deny lists that apply to one check, and checks a run
 * against them.
 *
 * The workspace's list is `project.grants_deny` (from `defaults.grants.deny`
 * in workspace.yaml) and an agent's is `agent.harness_config.grants.deny`
 * (from `harness.grants.deny` in its YAML). Both are written by workspace
 * apply. The matching itself is pure and lives in `libs/actions/denyList.ts`.
 *
 * Read on every check, never cached: two small selects by primary key and by
 * (org, slug), so an apply that adds an entry blocks the next run in every
 * process at once, with no cache to go stale between processes. A read that
 * fails throws: a permission check that cannot read its permissions must not
 * let the run through.
 */

import type { DenyLists, DenyMatch } from '@/libs/actions/denyMatch';
import type { Action } from '@/libs/actions/types';
import { and, eq } from 'drizzle-orm';
import { deniedActionMatch } from '@/libs/actions/denyList';
import { db } from '@/libs/DB';
import { agentSchema, projectSchema } from '@/models/Schema';

/**
 * A stored list as entries: an array of non-empty strings, anything else none.
 * @param raw - The stored value.
 */
function entriesOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map(entry => entry.trim());
}

/**
 * The workspace's deny list.
 * @param orgId - The workspace.
 */
export async function loadWorkspaceDenyList(orgId: string): Promise<string[]> {
  const [row] = await db
    .select({ grantsDeny: projectSchema.grantsDeny })
    .from(projectSchema)
    .where(eq(projectSchema.id, orgId))
    .limit(1);
  return entriesOf(row?.grantsDeny);
}

/**
 * One agent's deny list; empty for an agent the workspace does not have.
 * @param orgId - The workspace.
 * @param agentSlug - The agent.
 */
async function loadAgentDenyList(orgId: string, agentSlug: string): Promise<string[]> {
  const [row] = await db
    .select({ harnessConfig: agentSchema.harnessConfig })
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.slug, agentSlug)))
    .limit(1);
  return entriesOf(row?.harnessConfig?.grants?.deny);
}

/**
 * Whether the workspace has this agent. A durable flow that names its agent
 * asks before a step runs as it: a slug with no agent row reads an empty
 * agent list, so the step would run with none of that agent's denies.
 * @param orgId - The workspace.
 * @param agentSlug - The agent.
 */
export async function agentExists(orgId: string, agentSlug: string): Promise<boolean> {
  const [row] = await db
    .select({ slug: agentSchema.slug })
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.slug, agentSlug)))
    .limit(1);
  return Boolean(row);
}

/**
 * The two lists for a check in this workspace by this agent. With no agent
 * (an API token, a person in Review, a workflow with no agent) only the
 * workspace's list applies.
 * @param orgId - The workspace.
 * @param agentSlug - The acting agent, or null when none acts.
 */
export async function loadDenyLists(orgId: string, agentSlug: string | null): Promise<DenyLists> {
  const [workspace, agent] = await Promise.all([
    loadWorkspaceDenyList(orgId),
    agentSlug ? loadAgentDenyList(orgId, agentSlug) : Promise.resolve([] as string[]),
  ]);
  return { workspace, agent, agentSlug };
}

/**
 * The entry that denies this run, or null when nothing does.
 * @param orgId - The workspace.
 * @param action - The registered action.
 * @param input - The run's input; an empty object when it is not known yet.
 * @param agentSlug - The acting agent, or null when none acts.
 */
export async function denialFor(orgId: string, action: Action, input: Record<string, unknown> | null | undefined, agentSlug: string | null): Promise<DenyMatch | null> {
  return deniedActionMatch(action, input, await loadDenyLists(orgId, agentSlug));
}
