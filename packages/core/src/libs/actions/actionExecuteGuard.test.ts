/**
 * Guard: nothing runs or undoes a registered action except
 * `ActionService`, because that is where the grants deny list, authz and the
 * ledger are checked. Code that calls `someAction.execute(` itself would
 * skip the deny check.
 *
 * The one exception is `org-change.ts`: its inner calls are declared in
 * `Action.innerActionIds`, so ActionService's deny check covers them before
 * `org.change` runs or is undone.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const CORE_ROOT = join(import.meta.dirname, '../../..');

/** Files allowed to call an action's execute or undo, with the reason. */
export const ALLOWED_CALLERS: Readonly<Record<string, string>> = {
  'src/services/ActionService.ts': 'the one place that checks authz, the deny lists and the ledger around a run',
  'src/libs/actions/org-change.ts': 'its inner calls are declared in Action.innerActionIds, so ActionService\'s deny check covers them before org.change runs or is undone',
};

/**
 * A call to an action's `execute` or `undo`: a receiver named `action` or
 * ending in `Action` (`teamHireAgentAction.undo?.(`), or the result of
 * `getAction(...)`. A database handle (`db.execute(`, `tx.execute(`) has a
 * receiver that is neither, so it never matches.
 */
const ACTION_CALL = /(?:\b(?:[A-Za-z_$][\w$]*Action|action)|\bgetAction\([^)]*\)!?\??)\??\.(?:execute|undo)\??\.?\(/;

/**
 * Whether one line of source calls an action's execute or undo.
 * @param line - A source line.
 */
export function callsActionExecute(line: string): boolean {
  const code = line.replace(/\/\/.*$/, '');
  return ACTION_CALL.test(code);
}

/** The folders searched, relative to the core package. */
const SEARCHED_FOLDERS = ['src', '../plugins'];

/**
 * Every TS file under one folder, as a path relative to the core package.
 * Read from disk, not `git ls-files`: CI runs the suite in a container
 * where git refuses the checkout as owned by another user.
 * @param folder - A folder relative to the core package.
 */
function sourceFilesUnder(folder: string): string[] {
  return readdirSync(join(CORE_ROOT, folder), { recursive: true, encoding: 'utf8' })
    .filter(file => /\.tsx?$/.test(file) && !file.split('/').includes('node_modules'))
    .map(file => `${folder}/${file}`);
}

/**
 * The `file:line` of every offending call in non-test TS source outside
 * the allowed callers.
 */
function findOffendingCalls(): string[] {
  const files = SEARCHED_FOLDERS.flatMap(sourceFilesUnder);
  const sources = files.filter(file => !/\.(?:test|spec)\.tsx?$/.test(file) && !(file in ALLOWED_CALLERS));
  const offenders: string[] = [];
  for (const file of sources) {
    readFileSync(join(CORE_ROOT, file), 'utf8').split('\n').forEach((line, index) => {
      if (callsActionExecute(line)) {
        offenders.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  return offenders;
}

describe('callsActionExecute', () => {
  it('catches the shapes org-change.ts uses', () => {
    expect(callsActionExecute('return await teamHireAgentAction.execute(ctx, input);')).toBe(true);
    expect(callsActionExecute('(await teamHireAgentAction.undo?.(ctx, input, result)) ?? {}')).toBe(true);
    expect(callsActionExecute('await action.execute({ orgId }, input);')).toBe(true);
    expect(callsActionExecute('await getAction(id)!.execute(ctx, input);')).toBe(true);
    expect(callsActionExecute('await getAction(id)?.undo?.(ctx, input, result);')).toBe(true);
  });

  it('leaves database handles and comments alone', () => {
    expect(callsActionExecute('await db.execute(sql`select 1`);')).toBe(false);
    expect(callsActionExecute('await tx.execute(sql`select 1`);')).toBe(false);
    expect(callsActionExecute('await statement.execute(params);')).toBe(false);
    expect(callsActionExecute('// call gmailSendAction.execute( here')).toBe(false);
  });
});

describe('who may run an action', () => {
  it('reads the real source tree, so an empty search cannot pass the guard', () => {
    const files = SEARCHED_FOLDERS.flatMap(sourceFilesUnder);

    expect(files).toContain('src/services/ActionService.ts');
    expect(files).toContain('src/libs/actions/org-change.ts');
  });

  it('only ActionService, and org-change.ts for its declared inner actions', () => {
    expect(findOffendingCalls(), 'call executeAction (services/ActionService.ts) so the deny check runs, or declare the inner action in Action.innerActionIds').toEqual([]);
  });

  it('org-change.ts is the exception it says it is', () => {
    const calls = readFileSync(join(CORE_ROOT, 'src/libs/actions/org-change.ts'), 'utf8').split('\n').filter(callsActionExecute);

    expect(calls).toHaveLength(4);
  });
});
