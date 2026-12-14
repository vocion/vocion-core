/**
 * SourceImportService — turns an uploaded CSV into many sources.
 *
 * Two entrypoints that read the same file the same way:
 *
 *   - `previewSourceImportForOrg()` — says what would happen, per row, and
 *     writes nothing. The Sources dialog calls this before showing a confirm
 *     button.
 *   - `commitSourceImportForOrg()` — re-runs that same preview server-side and
 *     creates the rows it judged importable.
 *
 * The commit deliberately does not trust a preview the client hands back. A
 * caller could otherwise post a row the preview had marked "already exists" and
 * get a duplicate source; re-deriving the verdicts here means the only thing
 * the client controls is the file itself.
 *
 *   - `startImportedSourcesSyncing()` — gives the created sources their
 *     schedules and first sync, as adding one by hand does.
 *
 * Row parsing, coercion and validation live in `libs/sources/bulkImport`, which
 * is pure. This module is the thin layer that supplies what the database knows
 * (which sources already exist) and performs the write.
 */

import type { ExistingSource, SourceImportPreview } from '@/libs/sources/bulkImport';
import { previewSourceImport } from '@/libs/sources/bulkImport';
import { getConnector } from '@/libs/sources/registry';
import { startSourceSyncing } from './connect/newSourceSync';
import { credentialStatusForOrg } from './SourceCredentialService';
import { addSourcesFromImport, listSources } from './SourceSyncService';

export type SourceImportResult = {
  preview: SourceImportPreview | null;
  /** The sources actually created. Empty on a preview, or when no row was importable. */
  created: Array<{ id: number; slug: string }>;
  /** A file-level problem — an unusable file, an unknown connector. Null when the rows were read. */
  error: string | null;
};

/**
 * What an uploaded CSV would do for this org, without doing any of it.
 * @param input - Org, connector and file text.
 * @param input.orgId - Org whose existing sources the rows are checked against.
 * @param input.kind - Connector slug the rows belong to.
 * @param input.csvText - Raw text of the uploaded file.
 */
export async function previewSourceImportForOrg(input: {
  orgId: string;
  kind: string;
  csvText: string;
}): Promise<SourceImportResult> {
  const connector = getConnector(input.kind);
  if (!connector?.bulkImport) {
    return { preview: null, created: [], error: `${input.kind} sources cannot be imported from a file.` };
  }

  // A row carries no credential, so every source it makes reads with the
  // workspace's own connection to the system. Without one, each would be a
  // source that cannot sync; say so before anything is made.
  if (connector.authKind !== 'none' && !await workspaceIsConnected(input.orgId, connector.slug)) {
    return { preview: null, created: [], error: `Connect ${connector.name} for this workspace first, then import. A row in the file carries no key of its own.` };
  }

  const sources = await listSources(input.orgId);
  const { preview, error } = previewSourceImport({
    connector,
    csvText: input.csvText,
    existingSources: sourcesOfConnector(sources, input.kind),
    // A slug is unique across every source in the workspace, not per connector.
    takenSlugs: sources.map(source => source.slug),
  });
  return { preview, created: [], error };
}

/**
 * Create every importable row in an uploaded CSV.
 *
 * Rows the preview rejected are left alone and still reported, so the caller
 * can tell the operator exactly which lines did not become sources and why.
 * @param input - Org, connector and file text.
 * @param input.orgId - Org that will own the new sources.
 * @param input.kind - Connector slug the rows belong to.
 * @param input.csvText - Raw text of the uploaded file.
 */
export async function commitSourceImportForOrg(input: {
  orgId: string;
  kind: string;
  csvText: string;
}): Promise<SourceImportResult> {
  const previewed = await previewSourceImportForOrg(input);
  if (previewed.error || !previewed.preview) {
    return previewed;
  }

  const importableRows = previewed.preview.rows
    .filter(row => row.verdict === 'ok' && row.slug !== null && row.config !== null)
    .map(row => ({ slug: row.slug!, configJson: row.config! }));

  if (importableRows.length === 0) {
    return { preview: previewed.preview, created: [], error: null };
  }

  const created = await addSourcesFromImport({
    orgId: input.orgId,
    kind: input.kind,
    rows: importableRows,
  });
  return { preview: previewed.preview, created, error: null };
}

/** How many imported sources are given their schedules at once. */
const START_CONCURRENCY = 5;

export type ImportedFirstSyncs = {
  /** Sources whose schedules were set and whose first sync was started. */
  started: number;
  /** Sources left with their Sync now button: the scheduler failed, or was not asked after it failed. */
  notStarted: number;
};

/**
 * Give every imported source what a source added by hand gets: its schedules
 * and a first sync.
 *
 * A few at a time, and it stops asking at the first failure: a scheduler that
 * is down takes seconds to say so, and asking it a thousand more times would
 * hold the request for that long to learn nothing. The sources it did not
 * reach are counted, and each keeps its Sync now button.
 * @param input - What was imported.
 * @param input.orgId - Org that owns the sources.
 * @param input.kind - Connector slug they all belong to.
 * @param input.created - The rows the import created.
 */
export async function startImportedSourcesSyncing(input: {
  orgId: string;
  kind: string;
  created: Array<{ id: number; slug: string }>;
}): Promise<ImportedFirstSyncs> {
  let next = 0;
  let started = 0;
  let schedulerFailed = false;
  const worker = async (): Promise<void> => {
    while (!schedulerFailed && next < input.created.length) {
      const source = input.created[next++]!;
      const outcome = await startSourceSyncing({ orgId: input.orgId, sourceId: source.id, sourceSlug: source.slug, connectorSlug: input.kind });
      if (outcome === 'started') {
        started += 1;
      } else if (outcome === 'failed') {
        schedulerFailed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(START_CONCURRENCY, input.created.length) }, worker));
  return { started, notStarted: schedulerFailed ? input.created.length - started : 0 };
}

/**
 * Whether the workspace holds a live connection for this connector that every
 * source of it can read with: the grant on its install.
 * @param orgId - The workspace.
 * @param connectorSlug - The connector.
 */
async function workspaceIsConnected(orgId: string, connectorSlug: string): Promise<boolean> {
  const status = await credentialStatusForOrg(orgId);
  return status.byConnectorSlug[connectorSlug]?.connected === true;
}

/**
 * The org's already-configured sources for one connector.
 *
 * A source records which connector created it in `config._connector`, not in
 * the `kind` column (every connector source is stored as kind `plugin`), so the
 * filter reads that key.
 * @param sources - Every source the org has.
 * @param kind - Connector slug to filter on.
 */
function sourcesOfConnector(sources: Awaited<ReturnType<typeof listSources>>, kind: string): ExistingSource[] {
  return sources
    .filter(source => (source.config?._connector ?? source.slug) === kind)
    .map(source => ({ slug: source.slug, config: source.config ?? {} }));
}
