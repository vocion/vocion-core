/**
 * `/rpc/sources/import/preview` — say what a CSV would create, and write nothing.
 *
 *   POST { kind, csv } → { preview: { rows, summary } } | { error }
 *
 * Separate from the commit route so the dialog can show a per-row verdict
 * before the operator agrees to anything. Running this twice on the same file
 * gives the same answer and leaves the org untouched.
 */

import { previewSourceImportForOrg } from '@/services/SourceImportService';
import { readImportRequest } from '../requestBody';

export async function POST(req: Request) {
  const request = await readImportRequest(req);
  if (request.refusal) {
    return request.refusal;
  }

  const result = await previewSourceImportForOrg({
    orgId: request.orgId,
    kind: request.kind,
    csvText: request.csvText,
  });
  if (result.error) {
    return Response.json({ error: result.error }, { status: 400 });
  }
  return Response.json({ preview: result.preview });
}
