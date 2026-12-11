/**
 * The grants deny list: which actions an admin has taken away, and from whom.
 *
 * A workspace writes `defaults.grants.deny` in workspace.yaml, which blocks
 * every agent, workflow, MCP call, API token and person. An agent writes
 * `harness.grants.deny` in its own YAML, which blocks that agent only. Each
 * entry names one of these, and blocks every action it names:
 *
 *   - an action id, former ids included: `gmail.send`, `slack.post_message`
 *   - a service, the part of an id before the dot: `gmail` blocks every `gmail.*`
 *   - a grant word: `send_email` (one word can cover many actions)
 *   - one kind of change, the key trust rules use: `org.change.hire_agent`
 *   - an MCP server: `mcp:<sourceSlug>` blocks `mcp.call` and `mcp.act` on it
 *   - `browser`: every browser run (`libs/actions/browserSites.ts` maps
 *     services to the sites a browser run may not open)
 *
 * A DENY ALWAYS WINS. The two lists add together, `authorize` refuses a denied
 * action before it looks at grants (so `*` cannot allow it back), and an agent
 * cannot allow back what the workspace denies. With no entry in either list
 * nothing here matches, which is what keeps a workspace that writes no
 * `grants` behaving exactly as before the deny list existed.
 *
 * This module is pure: it decides "denied or not" from the action, its input
 * and the two lists. `services/grants/denyLists.ts` reads the lists; every
 * check point (ActionService's propose, execute and undo, card taps, the
 * browser engine, the cards a turn offers) calls here, so one entry blocks
 * the same thing on every route. Matching is exact on the entry as written:
 * ids, services and grant words are all lower case already.
 */

import type { DenyLists, DenyMatch } from './denyMatch';
import type { Action } from './types';
import { BROWSER_ENTRY, firstDeniedSubject, hasDenyEntries, MCP_ENTRY_PREFIX, namesOf, serviceOf } from './denyMatch';
import { policyKeyForRun } from './policyKey';
import { getAction, listActions } from './registry';
import { sourceSlugOf } from './sourceSlug';

/**
 * The grant word the MCP actions (`mcp.call`, `mcp.act`) carry. An action with
 * this grant runs a tool on one MCP source, named by its input, so it also
 * matches that source's `mcp:<slug>` entry.
 */
const MCP_GRANT = 'mcp_call';

/**
 * Action ids core used to register and no longer does. A deny entry naming
 * one stays valid, so a workspace that denied it before a core upgrade still
 * applies after it. Removed with the old software factory (#1608).
 */
export const RETIRED_ACTION_IDS: readonly string[] = [
  'aws.mutate',
  'credentials.write',
  'deploy.provision',
  'deploy.release',
  'factory.approve_plan',
  'factory.check_live_again',
  'factory.dispatch_task',
  'factory.read_attempt',
  'factory.read_release_live',
  'factory.stop_request',
  'git.merge',
  'git.push_branch',
  'notify.requester',
  'release.announce',
];

/**
 * Everything one run of an action answers to: its names, its policy key
 * (`org.change.hire_agent`) when its input derives one, `mcp:<slug>` for an
 * MCP action, and the names of every action it runs inside itself
 * (`Action.innerActionIds`).
 * @param action - The registered action.
 * @param input - The run's input; an empty object when it is not known yet.
 */
export function denySubjectsFor(action: Action, input: Record<string, unknown> | null | undefined): Set<string> {
  const subjects = new Set(namesOf(action));
  const policyKey = policyKeyForRun(action.id, input);
  if (policyKey !== action.id) {
    subjects.add(policyKey);
  }
  if (action.grant === MCP_GRANT) {
    const sourceSlug = sourceSlugOf(action, input);
    if (sourceSlug) {
      subjects.add(`${MCP_ENTRY_PREFIX}${sourceSlug}`);
    }
  }
  for (const innerId of innerActionIdsOf(action, input)) {
    const inner = getAction(innerId);
    if (!inner) {
      continue;
    }
    for (const name of namesOf(inner)) {
      subjects.add(name);
    }
  }
  return subjects;
}

/**
 * The inner action ids an action declares for this input; none when it
 * declares none, or when its hook throws on an input it did not expect (the
 * input is checked against the action's schema before the run anyway).
 * @param action - The registered action.
 * @param input - The run's input.
 */
function innerActionIdsOf(action: Action, input: Record<string, unknown> | null | undefined): readonly string[] {
  if (!action.innerActionIds) {
    return [];
  }
  try {
    return action.innerActionIds(input ?? {});
  } catch (error) {
    console.warn('deny list: an action\'s inner action ids could not be read from this input', { actionId: action.id, error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

/**
 * The entry that denies this run of the action, or null when nothing does.
 * @param action - The registered action.
 * @param input - The run's input; an empty object when it is not known yet.
 * @param lists - The two lists.
 */
export function deniedActionMatch(action: Action, input: Record<string, unknown> | null | undefined, lists: DenyLists): DenyMatch | null {
  if (!hasDenyEntries(lists)) {
    return null;
  }
  return firstDeniedSubject(denySubjectsFor(action, input), lists);
}

/**
 * Every entry a deny list may name, apart from `mcp:<slug>` (checked against
 * the workspace's MCP sources): each registered action's names and fixed
 * policy keys, each retired id and its service, and `browser`.
 */
export function knownDenyEntries(): Set<string> {
  const known = new Set<string>([BROWSER_ENTRY]);
  for (const action of listActions()) {
    for (const name of namesOf(action)) {
      known.add(name);
    }
    for (const key of action.policyKeys ?? []) {
      known.add(key);
    }
  }
  for (const id of RETIRED_ACTION_IDS) {
    known.add(id);
    known.add(serviceOf(id));
  }
  return known;
}

/** Why a deny entry cannot be applied. */
export type DenyEntryProblem
  = | { entry: string; problem: 'matches_nothing' }
    | { entry: string; problem: 'no_mcp_source'; sourceSlug: string };

/**
 * The entries in a list that cannot be applied: one that names no action,
 * service, grant word, kind of change, retired id or `browser` (`gmial`), and
 * an `mcp:<slug>` whose source is not an MCP source in the workspace being
 * applied. Read against the YAML being applied, not the database, so removing
 * a source and its deny in one change passes, and removing only the source
 * fails naming both.
 * @param entries - One deny list, as written.
 * @param mcpSourceSlugs - Slugs of the MCP sources the applied workspace ships.
 */
export function denyEntryProblems(entries: readonly string[], mcpSourceSlugs: ReadonlySet<string>): DenyEntryProblem[] {
  const known = knownDenyEntries();
  const problems: DenyEntryProblem[] = [];
  for (const entry of entries) {
    if (entry.startsWith(MCP_ENTRY_PREFIX)) {
      const sourceSlug = entry.slice(MCP_ENTRY_PREFIX.length);
      if (!mcpSourceSlugs.has(sourceSlug)) {
        problems.push({ entry, problem: 'no_mcp_source', sourceSlug });
      }
      continue;
    }
    if (!known.has(entry)) {
      problems.push({ entry, problem: 'matches_nothing' });
    }
  }
  return problems;
}

/**
 * One problem as a sentence for apply and workspace:check, naming the file
 * and the entry.
 * @param where - The file and setting, e.g. `agents/support-lead.yaml harness.grants.deny`.
 * @param problem - The problem.
 */
export function denyEntryProblemSentence(where: string, problem: DenyEntryProblem): string {
  if (problem.problem === 'no_mcp_source') {
    return `${where}: "${problem.entry}" names the MCP source "${problem.sourceSlug}", which this workspace does not ship. Remove the entry along with the source, or keep the source.`;
  }
  return `${where}: "${problem.entry}" matches no action id, service, grant word, kind of change or MCP server. Check the spelling; docs/reference/actions.md lists every action.`;
}

/** One thing a deny list blocks, for workspace:check. */
export type BlockedItem = { what: string; match: DenyMatch };

/**
 * Everything the two lists block, one line per action or kind of change, each
 * with the entry that blocks it: what workspace:check prints for each agent.
 * MCP servers and `browser` are listed as entries of their own; the sites a
 * denied service closes to browser runs are listed by
 * `libs/actions/browserSites.ts`.
 * @param lists - The two lists.
 */
export function blockedByDenyLists(lists: DenyLists): BlockedItem[] {
  if (!hasDenyEntries(lists)) {
    return [];
  }
  const blocked: BlockedItem[] = [];
  for (const action of listActions()) {
    const outright = firstDeniedSubject(new Set(namesOf(action)), lists);
    if (outright) {
      blocked.push({ what: action.id, match: outright });
      continue;
    }
    for (const key of action.policyKeys ?? []) {
      const byKey = firstDeniedSubject(new Set([key]), lists);
      if (byKey) {
        blocked.push({ what: key, match: byKey });
      }
    }
  }
  for (const list of ['workspace', 'agent'] as const) {
    for (const entry of lists[list]) {
      if (entry.startsWith(MCP_ENTRY_PREFIX)) {
        blocked.push({ what: `mcp.call and mcp.act on ${entry.slice(MCP_ENTRY_PREFIX.length)}`, match: { entry, list, agentSlug: lists.agentSlug } });
      } else if (entry === BROWSER_ENTRY) {
        blocked.push({ what: 'every browser run', match: { entry, list, agentSlug: lists.agentSlug } });
      }
    }
  }
  return blocked;
}
