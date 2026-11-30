import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { artifactSchema } from '@/models/Schema';

/**
 * The bytes of one stored artifact image, read the way its own route serves
 * it, scoped to this org. Null for a file this org cannot open, a card
 * artifact with no file, or one kept to its owner (`me`).
 * @param orgId - The workspace.
 * @param artifactId - The artifact row.
 */
export async function artifactImageBytes(orgId: string, artifactId: number): Promise<Uint8Array | null> {
  const { resolveArtifactFile } = await import('@/libs/tools/artifacts/serve');
  const { toPayload } = await import('@/services/ArtifactService');
  const out = await resolveArtifactFile({
    callerOrgId: orgId,
    id: String(artifactId),
    viewer: { userId: null, hasToken: false },
    lookupRow: async (rowId) => {
      const [row] = await db.select().from(artifactSchema).where(eq(artifactSchema.id, rowId));
      return row ? { orgId: row.orgId, kind: row.kind, url: row.url, spec: row.spec, title: row.title, payload: toPayload(row), shareAudience: row.shareAudience, shareOwnerId: row.shareOwnerId } : null;
    },
  });
  return out.status === 200 && 'body' in out && out.headers['Content-Type']?.startsWith('image/') ? new Uint8Array(out.body) : null;
}
