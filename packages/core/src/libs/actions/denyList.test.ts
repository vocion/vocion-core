import type { DenyLists } from './denyMatch';
/**
 * The grants deny list: what each kind of entry blocks, which list is
 * reported, and which entries a workspace may write.
 */
import type { Action } from './types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { blockedByDenyLists, deniedActionMatch, denyEntryProblems } from './denyList';
import { denialSentence, deniedOutright, NO_DENY_LISTS } from './denyMatch';
import { getAction, registerAction } from './registry';

/**
 * A registered action, or a failed test when the id is not registered.
 * @param id - The action id.
 */
function actionOf(id: string): Action {
  const action = getAction(id);
  if (!action) {
    throw new Error(`action ${id} is not registered`);
  }
  return action;
}

/**
 * Lists for one agent.
 * @param workspace - The workspace entries.
 * @param agent - The agent's entries.
 */
function lists(workspace: string[], agent: string[] = []): DenyLists {
  return { workspace, agent, agentSlug: 'support-lead' };
}

/**
 * The matched entry of a run, or null.
 * @param id - The action id.
 * @param input - The run's input.
 * @param entries - The workspace entries.
 */
function entryDenying(id: string, input: Record<string, unknown>, entries: string[]): string | null {
  return deniedActionMatch(actionOf(id), input, lists(entries))?.entry ?? null;
}

const HIRE = { change: { kind: 'hire_agent' } };
const RETIRE = { change: { kind: 'retire_agent' } };

describe('deniedActionMatch: what each kind of entry blocks', () => {
  it('an action id blocks that action only', () => {
    expect(entryDenying('gmail.send', {}, ['gmail.send'])).toBe('gmail.send');
    expect(entryDenying('slack.post_message', {}, ['gmail.send'])).toBeNull();
  });

  it('a former id keeps blocking the action registered under its new id', () => {
    expect(entryDenying('chat.post_message', {}, ['slack.post_message'])).toBe('slack.post_message');
  });

  it('a service blocks every action of that service', () => {
    expect(entryDenying('gmail.send', {}, ['gmail'])).toBe('gmail');
    expect(entryDenying('chat.post_message', {}, ['gmail'])).toBeNull();
  });

  it('a grant word blocks every action that carries it', () => {
    expect(entryDenying('gmail.send', {}, ['send_email'])).toBe('send_email');
    expect(entryDenying('chat.post_message', {}, ['send_email'])).toBeNull();
  });

  it('a kind of change blocks org.change for that kind only', () => {
    expect(entryDenying('org.change', HIRE, ['org.change.hire_agent'])).toBe('org.change.hire_agent');
    expect(entryDenying('org.change', RETIRE, ['org.change.hire_agent'])).toBeNull();
  });

  it('an MCP server blocks mcp.call on that source only', () => {
    expect(entryDenying('mcp.call', { sourceSlug: 'billing-mcp', tool: 'refund' }, ['mcp:billing-mcp'])).toBe('mcp:billing-mcp');
    expect(entryDenying('mcp.call', { sourceSlug: 'crm-mcp', tool: 'refund' }, ['mcp:billing-mcp'])).toBeNull();
  });

  it('denying an inner action blocks the org.change that runs it, not one that does not', () => {
    expect(entryDenying('org.change', HIRE, ['team.hire_agent'])).toBe('team.hire_agent');
    expect(entryDenying('org.change', RETIRE, ['team.hire_agent'])).toBeNull();
  });
});

describe('deniedActionMatch: the two lists', () => {
  it('reports the workspace list when both name the action', () => {
    const match = deniedActionMatch(actionOf('gmail.send'), {}, lists(['gmail'], ['gmail.send']));

    expect(match).toEqual({ entry: 'gmail', list: 'workspace', agentSlug: 'support-lead' });
  });

  it('lists add together: the agent list alone blocks', () => {
    const match = deniedActionMatch(actionOf('gmail.send'), {}, lists([], ['gmail.send']));

    expect(match).toEqual({ entry: 'gmail.send', list: 'agent', agentSlug: 'support-lead' });
  });

  it('empty lists match nothing', () => {
    expect(deniedActionMatch(actionOf('gmail.send'), {}, NO_DENY_LISTS)).toBeNull();
    expect(deniedActionMatch(actionOf('gmail.send'), {}, lists([], []))).toBeNull();
  });
});

describe('deniedOutright (what a turn leaves out of its cards and prompt)', () => {
  it('ignores entries that name one input only', () => {
    expect(deniedOutright(actionOf('org.change'), lists(['org.change.hire_agent']))).toBe(false);
    expect(deniedOutright(actionOf('mcp.call'), lists(['mcp:billing-mcp']))).toBe(false);
  });

  it('catches an id, a service and a grant word', () => {
    expect(deniedOutright(actionOf('gmail.send'), lists(['gmail.send']))).toBe(true);
    expect(deniedOutright(actionOf('gmail.send'), lists([], ['gmail']))).toBe(true);
    expect(deniedOutright(actionOf('gmail.send'), lists(['send_email']))).toBe(true);
  });

  it('denies nothing without lists', () => {
    expect(deniedOutright(actionOf('gmail.send'), null)).toBe(false);
    expect(deniedOutright(actionOf('gmail.send'), NO_DENY_LISTS)).toBe(false);
  });
});

describe('denyEntryProblems: which entries a workspace may write', () => {
  const noSources = new Set<string>();

  it('flags a misspelling as matching nothing', () => {
    expect(denyEntryProblems(['gmial'], noSources)).toEqual([{ entry: 'gmial', problem: 'matches_nothing' }]);
  });

  it('accepts a retired id and its service, browser, and every valid kind of entry', () => {
    expect(denyEntryProblems(['git.merge', 'git', 'browser', 'gmail', 'gmail.send', 'send_email', 'slack.post_message', 'org.change.hire_agent'], noSources)).toEqual([]);
  });

  it('flags mcp:<slug> with no such source, naming the slug', () => {
    expect(denyEntryProblems(['mcp:billing-mcp'], noSources)).toEqual([{ entry: 'mcp:billing-mcp', problem: 'no_mcp_source', sourceSlug: 'billing-mcp' }]);
  });

  it('accepts mcp:<slug> when the workspace ships that source', () => {
    expect(denyEntryProblems(['mcp:billing-mcp'], new Set(['billing-mcp']))).toEqual([]);
  });
});

describe('blockedByDenyLists and denialSentence', () => {
  it('lists each blocked action with the entry that blocks it', () => {
    const blocked = blockedByDenyLists(lists(['gmail']));
    const send = blocked.find(item => item.what === 'gmail.send');

    expect(send?.match.entry).toBe('gmail');
    expect(blocked.some(item => item.what === 'chat.post_message')).toBe(false);
  });

  it('lists a kind of change and an MCP server as their own lines', () => {
    const blocked = blockedByDenyLists(lists(['org.change.hire_agent'], ['mcp:billing-mcp']));

    expect(blocked.map(item => item.what)).toEqual(expect.arrayContaining(['org.change.hire_agent', 'mcp.call and mcp.act on billing-mcp']));
    expect(blocked.some(item => item.what === 'org.change.retire_agent')).toBe(false);
  });

  it('lists a kind of change blocked through the action it runs inside itself', () => {
    const blocked = blockedByDenyLists(lists(['team.hire_agent']));
    const hire = blocked.find(item => item.what === 'org.change.hire_agent');

    expect(hire?.match.entry).toBe('team.hire_agent');
    expect(blocked.some(item => item.what === 'org.change.retire_agent')).toBe(false);
  });

  it('lists an action blocked through an inner action keyed by its own id', () => {
    registerAction({ id: 'test.wraps_gmail', description: 'Test wrapper.', grant: 'test_wrap', risk: 'low', external: false, inputSchema: z.object({}), innerActionIds: { 'test.wraps_gmail': ['gmail.send'] }, execute: async () => ({}) } as never);

    const blocked = blockedByDenyLists(lists(['gmail.send']));

    expect(blocked.find(item => item.what === 'test.wraps_gmail')?.match.entry).toBe('gmail.send');
  });

  it('blocks nothing for empty lists', () => {
    expect(blockedByDenyLists(NO_DENY_LISTS)).toEqual([]);
  });

  it('names the entry and the list it is on', () => {
    expect(denialSentence({ entry: 'gmail', list: 'workspace', agentSlug: null })).toContain('"gmail" is on the workspace\'s deny list');

    const agentSentence = denialSentence({ entry: 'gmail', list: 'agent', agentSlug: 'support-lead' });

    expect(agentSentence).toContain('"gmail"');
    expect(agentSentence).toContain('support-lead');
  });
});
