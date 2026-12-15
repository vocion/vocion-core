/**
 * What the "Import many" tab says about a previewed or imported file.
 *
 * Pure wording and counting, kept apart from the form so it can be read and
 * tested without a browser. The types mirror `SourceImportRow` and
 * `SourceImportPreview` in `libs/sources/bulkImport`, as the routes return them.
 */

/** One row's verdict, mirroring `SourceImportRow` on the server. */
export type ImportRow = {
  line: number;
  slug: string | null;
  identity: string | null;
  /** The row's first identity cell as written; set even on a rejected row. */
  label: string | null;
  verdict: 'ok' | 'malformed' | 'duplicate-in-file' | 'already-exists';
  problem: string | null;
};

export type ImportSummary = {
  total: number;
  willAdd: number;
  malformed: number;
  duplicateInFile: number;
  alreadyExists: number;
};

export type ImportPreview = {
  rows: ImportRow[];
  summary: ImportSummary;
};

/**
 * What a row is called in the table: its slug once it has one, else what the
 * file named it, so a rejected row still says which source it was.
 * @param row - The previewed row.
 */
export function rowName(row: Pick<ImportRow, 'slug' | 'identity' | 'label'>): string {
  return row.slug ?? row.label ?? row.identity ?? '—';
}

/**
 * How many rows the check passed that the import then left out.
 *
 * The import judges the file again rather than trusting the browser, so a
 * source added elsewhere in between turns an "ok" row into "already
 * configured". Matched by line, the one thing that does not change.
 * @param checked - The verdicts the person agreed to.
 * @param imported - The verdicts the import acted on.
 */
export function rowsChangedSinceCheck(checked: ImportPreview | null, imported: ImportPreview | null): number {
  if (!checked || !imported) {
    return 0;
  }
  const passed = new Set(checked.rows.filter(row => row.verdict === 'ok').map(row => row.line));
  return imported.rows.filter(row => passed.has(row.line) && row.verdict !== 'ok').length;
}

/**
 * The sentence an import ends on.
 * @param created - How many sources were added.
 * @param changed - How many rows the check passed that were then left out.
 */
export function describeImportOutcome(created: number, changed: number): string {
  const added = `Added ${created} ${created === 1 ? 'source' : 'sources'}.`;
  if (changed === 0) {
    return added;
  }
  return `${added} ${changed} ${changed === 1 ? 'row was' : 'rows were'} not added: ${changed === 1 ? 'it' : 'they'} changed since the check. Each one's reason is below.`;
}

/**
 * Whether the table shows the check before an import or the import itself.
 *
 * After an import, a row the import passed has been created, so it reads
 * "Added" rather than promising to be.
 */
export type ImportPhase = 'check' | 'imported';

/**
 * How one row's verdict reads in the table.
 * @param verdict - The row's verdict.
 * @param phase - Whether the import has run.
 */
export function verdictLabel(verdict: ImportRow['verdict'], phase: ImportPhase): string {
  switch (verdict) {
    case 'ok':
      return phase === 'imported' ? 'Added' : 'Will be added';
    case 'malformed':
      return 'Not valid';
    case 'duplicate-in-file':
      return 'Duplicate';
    case 'already-exists':
      return 'Already configured';
  }
}

/**
 * The counts, as a sentence — only mentioning the categories that occurred.
 *
 * A summary reading "38 will be added · 0 malformed · 0 duplicates" makes the
 * operator read three numbers to learn one thing.
 * @param summary - Counts from the preview, or from the import once it ran.
 * @param phase - Whether the import has run.
 */
export function describeSummary(summary: ImportSummary, phase: ImportPhase = 'check'): string {
  const parts = [`${summary.willAdd} ${phase === 'imported' ? 'added' : 'will be added'}`];
  if (summary.malformed > 0) {
    parts.push(`${summary.malformed} not valid`);
  }
  if (summary.duplicateInFile > 0) {
    parts.push(`${summary.duplicateInFile} duplicated in the file`);
  }
  if (summary.alreadyExists > 0) {
    parts.push(`${summary.alreadyExists} already configured`);
  }
  return `${parts.join(' · ')} (${summary.total} ${summary.total === 1 ? 'row' : 'rows'} read)`;
}

/**
 * What the operator still has to do, for the footer's "still needed" line.
 * @param state - Where the form has got to.
 * @param state.fileChosen - Whether a file has been picked.
 * @param state.previewing - Whether the preview request is in flight.
 * @param state.willAdd - How many rows would be created.
 */
export function describeMissingStep(state: {
  fileChosen: boolean;
  previewing: boolean;
  willAdd: number;
}): string | null {
  if (!state.fileChosen) {
    return 'a filled-in CSV file';
  }
  if (state.previewing) {
    return 'the file check to finish';
  }
  if (state.willAdd === 0) {
    return 'at least one row that can be added';
  }
  return null;
}
