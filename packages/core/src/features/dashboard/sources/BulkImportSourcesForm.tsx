'use client';

/**
 * The "Import many" tab of the Add-source dialog: download a template, upload a
 * filled-in CSV, see what it would do, then create the sources.
 *
 * The file is previewed the moment it is chosen — the server reads it and
 * returns a verdict per row, writing nothing — so the operator agrees to a
 * concrete outcome ("38 will be added, 2 malformed, 1 already configured")
 * rather than to a file they cannot see inside.
 *
 * Nothing about a connector's columns is hard-coded here. Which columns exist,
 * what they mean and how they validate all live with the connector
 * (`libs/sources/bulkImport`), so this form works unchanged for every source
 * type that opts in.
 */

import type { ImportPhase, ImportPreview, ImportRow } from './bulkImportOutcome';
import { CircleCheck, CircleX, Download, Loader2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { toast } from '@/components/ui/toast';
import { AddSourceDialogFrame } from './AddSourceDialogFrame';
import { describeImportOutcome, describeMissingStep, describeSummary, rowName, rowsChangedSinceCheck, verdictLabel } from './bulkImportOutcome';

/** Largest file the browser will even send, matching the server's limit. */
const MAX_UPLOAD_BYTES = 1_048_576;

export function BulkImportSourcesForm({ kind, connectorName, title, lead, tabs, onClose, onImported }: {
  /** Connector slug the rows belong to. */
  kind: string;
  /** Human name of the connector, for the copy. */
  connectorName: string;
  title: string;
  /** The connector's tile, drawn before the title. */
  lead?: React.ReactNode;
  /** Tab switcher rendered by the dialog that owns both tabs. */
  tabs?: React.ReactNode;
  onClose: () => void;
  onImported: () => Promise<void> | void;
}) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [csvText, setCsvText] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set once an import ran but left rows out that the check had passed. */
  const [afterImport, setAfterImport] = useState<string | null>(null);

  const chooseFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    setPreview(null);
    setError(null);
    setAfterImport(null);
    setCsvText(null);
    setFileName(file?.name ?? null);
    if (!file) {
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(`That file is larger than the ${Math.round(MAX_UPLOAD_BYTES / 1_048_576)} MB limit.`);
      return;
    }

    setPreviewing(true);
    try {
      const text = await file.text();
      const result = await requestPreview(kind, text);
      if (result.error) {
        setError(result.error);
        return;
      }
      setCsvText(text);
      setPreview(result.preview);
    } finally {
      setPreviewing(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    // After an import that left rows out, the only thing left to do is close.
    if (afterImport !== null) {
      await onImported();
      return;
    }
    if (!csvText) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await requestImport(kind, csvText);
      if (result.error) {
        setError(result.error);
        return;
      }
      // Created either way; say so when some were left waiting for Sync now.
      if (result.notStarted > 0) {
        toast.error(`${result.notStarted} of the new sources did not start syncing. Use Sync now on each.`);
      }
      const changed = rowsChangedSinceCheck(preview, result.preview);
      if (changed > 0) {
        // The file was judged again on the way in, and something moved since
        // the check the person agreed to. Leave the dialog open on the new
        // verdicts, so the rows that were not added are read where they are.
        setPreview(result.preview);
        setCsvText(null);
        setAfterImport(describeImportOutcome(result.created, changed));
        return;
      }
      toast.success(describeImportOutcome(result.created, 0));
      await onImported();
    } finally {
      setSubmitting(false);
    }
  };

  const willAdd = preview?.summary.willAdd ?? 0;

  return (
    <AddSourceDialogFrame
      title={title}
      lead={lead}
      error={error}
      tabs={tabs}
      requirement={afterImport === null ? describeMissingStep({ fileChosen: fileName !== null, previewing, willAdd }) : null}
      notice={afterImport}
      submitLabel={afterImport !== null ? 'Done' : willAdd > 0 ? `Add ${willAdd} ${willAdd === 1 ? 'source' : 'sources'}` : 'Add sources'}
      submitting={submitting}
      canSubmit={afterImport !== null || (willAdd > 0 && !previewing)}
      showCancel={afterImport === null}
      onClose={afterImport === null ? onClose : () => void onImported()}
      onSubmit={submit}
    >
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {`Add one ${connectorName} source per row. Download the template, fill in a row for each source, then upload it back.`}
        </p>
        <a
          href={`/rpc/sources/import-template?kind=${encodeURIComponent(kind)}`}
          download
          className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium hover:bg-muted"
        >
          <Download className="size-3.5" />
          Download CSV template
        </a>
      </div>

      <label className="block">
        <span className="text-sm font-medium text-foreground/80">CSV file</span>
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={chooseFile}
          aria-label="CSV file"
          className="mt-1 w-full cursor-pointer rounded-md border border-input bg-background px-3 py-2 text-sm file:mr-3 file:rounded-full file:border-0 file:bg-muted file:px-3 file:py-1 file:text-sm"
        />
      </label>

      {previewing
        ? (
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              Checking that file…
            </p>
          )
        : null}

      {preview ? <ImportPreviewTable preview={preview} phase={afterImport === null ? 'check' : 'imported'} /> : null}
    </AddSourceDialogFrame>
  );
}

/**
 * The per-row verdict table plus the one-line summary above it.
 *
 * Every row is listed, not only the problems: an operator confirming a
 * 40-source import should be able to see the forty names they are about to
 * create, and the rows that were skipped sit in the same list rather than in a
 * separate place they have to go looking for.
 * @param root0 - Component props.
 * @param root0.preview - The server's verdict for the uploaded file.
 * @param root0.phase - Whether the import has run: its passed rows then read "Added".
 */
function ImportPreviewTable({ preview, phase }: { preview: ImportPreview; phase: ImportPhase }) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium" data-testid="import-summary">
        {describeSummary(preview.summary, phase)}
      </p>
      <div className="max-h-64 overflow-auto rounded-lg border">
        <table className="w-full text-left text-xs">
          {/* Below `sm` each row stacks — line, name, outcome — so the outcome
              is read where the name is, not in a column scrolled out of view. */}
          <thead className="sticky top-0 hidden bg-muted/60 sm:table-header-group">
            <tr>
              <th className="px-2 py-1.5 font-medium">Line</th>
              <th className="px-2 py-1.5 font-medium">Source</th>
              <th className="px-2 py-1.5 font-medium">Outcome</th>
            </tr>
          </thead>
          <tbody>
            {preview.rows.map(row => (
              <tr key={row.line} className="block border-t py-1 first:border-t-0 sm:table-row sm:py-0 sm:first:border-t" data-testid={`import-row-${row.verdict}`}>
                <td className="block px-2 pt-1 align-top text-muted-foreground sm:table-cell sm:py-1.5">
                  <span className="sm:hidden">Line </span>
                  {row.line}
                </td>
                <td className="block px-2 align-top sm:table-cell sm:py-1.5">
                  <span className="font-mono [overflow-wrap:anywhere]">{rowName(row)}</span>
                </td>
                <td className="block px-2 pb-1 align-top sm:table-cell sm:py-1.5">
                  <RowOutcome row={row} phase={phase} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * A row's verdict and, when it is not importable, why.
 * @param root0 - Component props.
 * @param root0.row - The previewed row.
 * @param root0.phase - Whether the import has run.
 */
function RowOutcome({ row, phase }: { row: ImportRow; phase: ImportPhase }) {
  return (
    <span className="flex items-start gap-1.5">
      <VerdictIcon verdict={row.verdict} />
      <span>
        {verdictLabel(row.verdict, phase)}
        {row.problem ? <span className="text-muted-foreground">{` — ${row.problem}`}</span> : null}
      </span>
    </span>
  );
}

/**
 * The icon that goes with one verdict.
 * @param root0 - Component props.
 * @param root0.verdict - The row's verdict.
 */
function VerdictIcon({ verdict }: { verdict: ImportRow['verdict'] }) {
  if (verdict === 'ok') {
    return <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />;
  }
  if (verdict === 'malformed') {
    return <CircleX className="mt-0.5 size-3.5 shrink-0 text-destructive" />;
  }
  return <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600" />;
}

/**
 * Ask the server what the file would do. Writes nothing.
 * @param kind - Connector slug.
 * @param csvText - The file's text.
 */
async function requestPreview(kind: string, csvText: string): Promise<{ preview: ImportPreview | null; error: string | null }> {
  const res = await fetch('/rpc/sources/import/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, csv: csvText }),
  });
  const data = await res.json();
  if (!res.ok) {
    return { preview: null, error: data.error ?? 'Could not read that file' };
  }
  return { preview: data.preview as ImportPreview, error: null };
}

/**
 * Create the sources the preview judged importable.
 * @param kind - Connector slug.
 * @param csvText - The file's text, re-judged server-side.
 */
async function requestImport(kind: string, csvText: string): Promise<{ error: string | null; notStarted: number; created: number; preview: ImportPreview | null }> {
  const res = await fetch('/rpc/sources/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, csv: csvText }),
  });
  const data = await res.json();
  if (!res.ok) {
    return { error: data.error ?? 'Could not import those sources', notStarted: 0, created: 0, preview: null };
  }
  return {
    error: null,
    notStarted: typeof data.firstSyncs?.notStarted === 'number' ? data.firstSyncs.notStarted : 0,
    created: Array.isArray(data.created) ? data.created.length : 0,
    preview: (data.preview as ImportPreview | undefined) ?? null,
  };
}
