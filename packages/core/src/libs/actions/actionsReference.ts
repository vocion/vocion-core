/**
 * The generated actions reference (`docs/reference/actions.md`).
 *
 * The registry is the one source of truth for what an action is called, which
 * grant it needs and whether it reaches outside. An admin writing a grants
 * deny entry (`docs/guides/permissions.md`) needs that list without reading
 * code, and a hand-kept copy would drift, so the page is generated and a test
 * (`actionsReference.test.ts`) fails when the committed file is stale.
 *
 * Pure on purpose: it takes the actions as an argument, so it never imports
 * the registry (which needs env) and a unit test can feed it fixtures.
 */

import type { Action } from './types';

/** The fields of an action the reference prints. */
export type ReferenceAction = Pick<Action, 'id' | 'grant' | 'external' | 'description'> & {
  aliases?: readonly string[];
  policyKeys?: readonly string[];
};

/** Where the committed page lives, from the repo root. */
export const ACTIONS_REFERENCE_PATH = 'docs/reference/actions.md';

/** The env var that makes the sync test rewrite the page instead of failing. */
export const UPDATE_ENV_VAR = 'UPDATE_ACTIONS_REFERENCE';

/** The command that regenerates the page. */
export const REGENERATE_COMMAND = `${UPDATE_ENV_VAR}=1 npx vitest run --project unit src/libs/actions/actionsReference.test.ts`;

/**
 * The first sentence of a description, on one line. A full stop followed by
 * a space ends it, except inside `e.g.` and `i.e.`, which would cut a
 * sentence in half.
 * @param description - The action's description, possibly several sentences.
 */
export function firstSentence(description: string): string {
  const flat = description.replace(/\s+/g, ' ').trim();
  const protectedText = flat.replace(/\b(e\.g|i\.e)\./gi, match => match.replace(/\./g, '\u0000'));
  const end = protectedText.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? protectedText : protectedText.slice(0, end + 1);
  return sentence.replace(/\0/g, '.');
}

/**
 * A table cell: pipes escaped so a description cannot split the row.
 * @param text - The cell's text.
 */
export function tableCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/**
 * Ids as a code list for a cell, or an empty cell when there are none.
 * @param values - Ids or keys.
 */
export function codeList(values: readonly string[] | undefined): string {
  return values && values.length > 0 ? values.map(value => `\`${value}\``).join(', ') : '';
}

/**
 * The service of an action id: the part before the first dot, the word a
 * deny entry uses to cover every action of one service.
 * @param id - An action id.
 */
export function serviceOfId(id: string): string {
  const dot = id.indexOf('.');
  return dot === -1 ? id : id.slice(0, dot);
}

/**
 * The reference page for a set of actions, sorted by id so the diff of a new
 * action is one added row.
 * @param actions - Every registered action.
 */
export function generateActionsReference(actions: readonly ReferenceAction[]): string {
  const sorted = [...actions].sort((a, b) => a.id.localeCompare(b.id));
  const rows = sorted.map(action => `| \`${action.id}\` | \`${serviceOfId(action.id)}\` | \`${action.grant}\` | ${action.external ? 'yes' : 'no'} | ${tableCell(firstSentence(action.description))} |`);
  const withExtras = sorted.filter(action => (action.aliases?.length ?? 0) > 0 || (action.policyKeys?.length ?? 0) > 0);
  const extras = withExtras.map(action => `| \`${action.id}\` | ${codeList(action.aliases)} | ${codeList(action.policyKeys)} |`);

  return [
    '# Actions reference',
    '',
    `<!-- GENERATED FILE. Do not edit by hand. Regenerate with: ${REGENERATE_COMMAND} (run from packages/core). -->`,
    '',
    `This page is generated from the action registry (\`packages/core/src/libs/actions/registry.ts\`). It lists every registered action: ${sorted.length} today. To regenerate it after adding or changing an action, run from \`packages/core\`:`,
    '',
    '```sh',
    REGENERATE_COMMAND,
    '```',
    '',
    'A test fails when this file no longer matches the registry, and says the same thing.',
    '',
    'Use it to write grants deny entries: see [Permissions](../guides/permissions.md). An action id, its service (the part before the dot) and its grant word are all valid entries.',
    '',
    '- **Service**: the part of the id before the dot. Denying it blocks every action of that service.',
    '- **Grant word**: the permission an action needs. One word can cover several actions.',
    '- **External**: the action reaches a system outside Vocion, so the autonomy gate can ask for approval.',
    '',
    '## Actions',
    '',
    '| Id | Service | Grant word | External | Purpose |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## Former ids and fixed policy keys',
    '',
    'A former id still works as a deny entry. A fixed policy key names one kind of change inside an action (`org.change.<kind>`), the same key trust rules use.',
    '',
    '| Action | Former ids | Fixed policy keys |',
    '| --- | --- | --- |',
    ...extras,
    '',
  ].join('\n');
}
