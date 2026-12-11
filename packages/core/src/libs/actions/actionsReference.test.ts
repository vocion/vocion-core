/**
 * The actions reference: the generator's rules, and that the committed page
 * matches the registry. Run with `UPDATE_ACTIONS_REFERENCE=1` to rewrite it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIONS_REFERENCE_PATH, firstSentence, generateActionsReference, REGENERATE_COMMAND, UPDATE_ENV_VAR } from './actionsReference';

const { listActions } = await import('./registry');

const REPO_ROOT = join(import.meta.dirname, '../../../../..');

describe('firstSentence', () => {
  it('stops at the first full stop followed by a space', () => {
    expect(firstSentence('Send an email.  Needs a\nconnected inbox.')).toBe('Send an email.');
  });

  it('does not cut at e.g. or i.e.', () => {
    expect(firstSentence('Post to a channel (e.g. #ops) now. More.')).toBe('Post to a channel (e.g. #ops) now.');
  });

  it('returns the whole text when there is no full stop', () => {
    expect(firstSentence('Just one clause')).toBe('Just one clause');
  });
});

describe('generateActionsReference', () => {
  const sample = [
    { id: 'b.two', grant: 'g2', external: false, description: 'Second | pipe. Ignored.' },
    { id: 'a.one', grant: 'g1', external: true, description: 'First.', aliases: ['old.one'], policyKeys: ['a.one.x'] },
  ];

  it('sorts by id, escapes pipes and marks external', () => {
    const page = generateActionsReference(sample);

    expect(page.indexOf('`a.one`')).toBeLessThan(page.indexOf('`b.two`'));
    expect(page).toContain('| `a.one` | `a` | `g1` | yes | First. |');
    expect(page).toContain('Second \\| pipe.');
    expect(page).toContain('| `a.one` | `old.one` | `a.one.x` |');
  });
});

describe('docs/reference/actions.md', () => {
  const file = join(REPO_ROOT, ACTIONS_REFERENCE_PATH);
  const fresh = generateActionsReference(listActions());

  it('matches the registry', () => {
    if (process.env[UPDATE_ENV_VAR] === '1') {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, fresh);
    }

    expect(existsSync(file), `${ACTIONS_REFERENCE_PATH} is missing: run ${REGENERATE_COMMAND}`).toBe(true);
    expect(readFileSync(file, 'utf8') === fresh, `${ACTIONS_REFERENCE_PATH} is out of date: run ${REGENERATE_COMMAND}`).toBe(true);
  });
});
