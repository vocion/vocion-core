/**
 * Grants deny matching that needs no action registry: the list and match
 * shapes, an action's names, and the refusal sentence.
 *
 * Split from `libs/actions/denyList.ts` (which explains the deny list and
 * reads the registry) so the registry's own ACTIONS list and the source-scope
 * filter (`libs/actions/availability.ts`) can leave denied actions out
 * without importing the registry back.
 */

import type { Action } from './types';

/** The entry that blocks every browser run. */
export const BROWSER_ENTRY = 'browser';

/** An entry naming an MCP server: `mcp:<sourceSlug>`. */
export const MCP_ENTRY_PREFIX = 'mcp:';

/** Which list an entry came from. */
export type DenyListName = 'workspace' | 'agent';

/**
 * The two lists that apply to one check. `agentSlug` is the acting agent the
 * agent list belongs to, null when no agent acts (an API token, a person in
 * Review, a workflow with no agent), and then `agent` is empty.
 */
export type DenyLists = {
  workspace: readonly string[];
  agent: readonly string[];
  agentSlug: string | null;
};

/** The entry that blocked something, and whose list it is on. */
export type DenyMatch = {
  entry: string;
  list: DenyListName;
  agentSlug: string | null;
};

/** Lists with nothing in them: nothing is denied. */
export const NO_DENY_LISTS: DenyLists = { workspace: [], agent: [], agentSlug: null };

/**
 * The service an action id belongs to: the part before the first dot
 * (`gmail.send` → `gmail`). An id with no dot is its own service.
 * @param actionId - An action id, current or former.
 */
export function serviceOf(actionId: string): string {
  const dot = actionId.indexOf('.');
  return dot === -1 ? actionId : actionId.slice(0, dot);
}

/**
 * Whether either list has an entry. The check points skip all matching when
 * neither does.
 * @param lists - The two lists.
 */
export function hasDenyEntries(lists: DenyLists): boolean {
  return lists.workspace.length > 0 || lists.agent.length > 0;
}

/**
 * The names an action answers to whatever its input: its id, its former ids,
 * the service of each, and its grant word.
 * @param action - The registered action.
 */
export function namesOf(action: Pick<Action, 'id' | 'aliases' | 'grant'>): string[] {
  const ids = [action.id, ...(action.aliases ?? [])];
  return [...ids, ...ids.map(serviceOf), action.grant];
}

/**
 * The first entry, workspace list first, that names one of the subjects.
 * @param subjects - What the run answers to (`denySubjectsFor`).
 * @param lists - The two lists.
 */
export function firstDeniedSubject(subjects: ReadonlySet<string>, lists: DenyLists): DenyMatch | null {
  for (const entry of lists.workspace) {
    if (subjects.has(entry)) {
      return { entry, list: 'workspace', agentSlug: lists.agentSlug };
    }
  }
  for (const entry of lists.agent) {
    if (subjects.has(entry)) {
      return { entry, list: 'agent', agentSlug: lists.agentSlug };
    }
  }
  return null;
}

/**
 * Whether an action is denied whatever its input, by its id, a former id, its
 * service or its grant word. The cards a turn offers and the ACTIONS list in
 * an agent's prompt leave these out. An entry that names one input only (a
 * kind of change, an MCP server) leaves the action offered, and the check
 * refuses that one input when it is proposed.
 * @param action - The registered action.
 * @param lists - The two lists.
 */
export function deniedOutright(action: Pick<Action, 'id' | 'aliases' | 'grant'>, lists: DenyLists | null | undefined): boolean {
  if (!lists || !hasDenyEntries(lists)) {
    return false;
  }
  return firstDeniedSubject(new Set(namesOf(action)), lists) !== null;
}

/**
 * The reason a denied run is refused, naming the entry and the list it is on,
 * so the person reading the refusal knows what to change.
 * @param match - The entry that denied it.
 */
export function denialSentence(match: DenyMatch): string {
  if (match.list === 'workspace') {
    return `"${match.entry}" is on the workspace's deny list (defaults.grants.deny in workspace.yaml), which blocks it for every agent, workflow, API token and person.`;
  }
  return `"${match.entry}" is on the deny list of the agent ${match.agentSlug ?? 'acting here'} (harness.grants.deny in that agent's YAML).`;
}

/**
 * The refusal a check point throws for a denied run.
 * @param actionId - The action that was refused.
 * @param match - The entry that denied it.
 */
export function denialMessage(actionId: string, match: DenyMatch): string {
  return `Not allowed to run ${actionId}: ${denialSentence(match)}`;
}
