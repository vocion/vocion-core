/**
 * `/rpc/sources/import` — create many sources from an uploaded CSV.
 *
 *   POST { kind, csv } → { created, preview, firstSyncs } | { error }   (admins only)
 *
 * The file is re-read and re-judged here rather than trusting the verdicts the
 * preview handed the browser, so the only thing a caller controls is the file.
 * Rows that are not importable are reported back untouched alongside the ones
 * that were created — a partial outcome is always visible, never silent.
 */

import { logger } from '@/libs/Logger';
import { commitSourceImportForOrg, startImportedSourcesSyncing } from '@/services/SourceImportService';
import { SourceSlugTakenError } from '@/services/SourceSyncService';
import { readImportRequest } from './requestBody';

export async function POST(req: Request) {
  const request = await readImportRequest(req);
  if (request.refusal) {
    return request.refusal;
  }
  const { orgId } = request;

  try {
    const result = await commitSourceImportForOrg({
      orgId,
      kind: request.kind,
      csvText: request.csvText,
    });
    if (result.error) {
      return Response.json({ error: result.error }, { status: 400 });
    }
    // Like a source added one at a time, each gets its schedules and starts reading now.
    const firstSyncs = await startImportedSourcesSyncing({ orgId, kind: request.kind, created: result.created });
    return Response.json({ created: result.created, preview: result.preview, firstSyncs });
  } catch (error) {
    // A slug taken between the preview and the write — another tab, or a
    // second import of the same file racing this one. Nothing was created.
    if (error instanceof SourceSlugTakenError) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    // Driver text is no answer for a person; the log keeps it.
    logger.error('an import failed', { orgId, kind: request.kind, reason: error instanceof Error ? error.message : String(error) });
    return Response.json({ error: 'Those sources could not be added. Nothing was added.' }, { status: 500 });
  }
}
