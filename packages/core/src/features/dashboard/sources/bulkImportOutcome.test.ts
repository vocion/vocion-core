/**
 * What the "Import many" tab tells a person before and after an import.
 *
 * The rules worth pinning: a rejected row still says which source it was, an
 * import that left out rows the check had passed says so instead of closing on
 * a success, and a clean import says how many it added.
 */
import type { ImportPreview, ImportRow } from './bulkImportOutcome';
import { describe, expect, it } from 'vitest';
import { describeImportOutcome, describeSummary, rowName, rowsChangedSinceCheck, verdictLabel } from './bulkImportOutcome';

/**
 * A preview with one row per verdict given, numbered from line 2.
 * @param verdicts - Each row's verdict, in file order.
 */
function previewOf(...verdicts: ImportRow['verdict'][]): ImportPreview {
  const rows = verdicts.map((verdict, index): ImportRow => ({
    line: index + 2,
    slug: verdict === 'ok' ? `web-northwind-example-${index}` : null,
    identity: null,
    label: `https://northwind.example/${index}`,
    verdict,
    problem: verdict === 'ok' ? null : 'a reason',
  }));
  return {
    rows,
    summary: { total: rows.length, willAdd: 0, malformed: 0, duplicateInFile: 0, alreadyExists: 0 },
  };
}

describe('rowName', () => {
  it('uses the slug once a row has one', () => {
    expect(rowName({ slug: 'web-northwind-example', identity: 'https://northwind.example', label: 'https://northwind.example/' })).toBe('web-northwind-example');
  });

  it('names a rejected row by what the file called it, not a dash', () => {
    expect(rowName({ slug: null, identity: null, label: 'https://kestrel.example/events' })).toBe('https://kestrel.example/events');
  });

  it('falls back to a dash only when the file named nothing', () => {
    expect(rowName({ slug: null, identity: null, label: null })).toBe('—');
  });
});

describe('rowsChangedSinceCheck', () => {
  it('counts nothing when the import acted on the verdicts the person saw', () => {
    expect(rowsChangedSinceCheck(previewOf('ok', 'malformed', 'ok'), previewOf('ok', 'malformed', 'ok'))).toBe(0);
  });

  it('counts a row the check passed that the import then found already configured', () => {
    expect(rowsChangedSinceCheck(previewOf('ok', 'ok', 'ok'), previewOf('ok', 'already-exists', 'ok'))).toBe(1);
  });

  it('does not count a row the person already saw rejected', () => {
    expect(rowsChangedSinceCheck(previewOf('malformed', 'ok'), previewOf('malformed', 'ok'))).toBe(0);
  });

  it('counts nothing when either side is missing', () => {
    expect(rowsChangedSinceCheck(null, previewOf('ok'))).toBe(0);
    expect(rowsChangedSinceCheck(previewOf('ok'), null)).toBe(0);
  });
});

describe('describeImportOutcome', () => {
  it('says how many sources a clean import added', () => {
    expect(describeImportOutcome(50, 0)).toBe('Added 50 sources.');
    expect(describeImportOutcome(1, 0)).toBe('Added 1 source.');
  });

  it('says which rows were left out and where to read why', () => {
    expect(describeImportOutcome(3, 2)).toBe('Added 3 sources. 2 rows were not added: they changed since the check. Each one\'s reason is below.');
    expect(describeImportOutcome(0, 1)).toBe('Added 0 sources. 1 row was not added: it changed since the check. Each one\'s reason is below.');
  });
});

describe('after an import', () => {
  it('reads a row the import passed as added, not as still to come', () => {
    expect(verdictLabel('ok', 'check')).toBe('Will be added');
    expect(verdictLabel('ok', 'imported')).toBe('Added');
  });

  it('keeps every other verdict as it was', () => {
    for (const verdict of ['malformed', 'duplicate-in-file', 'already-exists'] as const) {
      expect(verdictLabel(verdict, 'imported')).toBe(verdictLabel(verdict, 'check'));
    }
  });

  it('counts what was added, not what will be', () => {
    const summary = { total: 8, willAdd: 2, malformed: 3, duplicateInFile: 1, alreadyExists: 2 };

    expect(describeSummary(summary)).toBe('2 will be added · 3 not valid · 1 duplicated in the file · 2 already configured (8 rows read)');
    expect(describeSummary(summary, 'imported')).toBe('2 added · 3 not valid · 1 duplicated in the file · 2 already configured (8 rows read)');
  });
});
