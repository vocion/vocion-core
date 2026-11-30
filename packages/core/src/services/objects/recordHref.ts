import type { RecordLinker, RecordLinkRef, RecordLinks } from '@/libs/workspace/recordHref';
import { eq } from 'drizzle-orm';
import { cache } from 'react';
import { db } from '@/libs/DB';
import { BARE_RECORD_LINKS, recordHrefFrom, recordLinker } from '@/libs/workspace/recordHref';
import { projectSchema } from '@/models/Schema';
import { typeCodesForOrg } from '@/services/codes';

/**
 * The server half of ONE LINK FOR EVERY RECORD (`libs/workspace/recordHref.ts`):
 * the workspace's slug, so every link is canonical (`/w/<slug>/…`), and its
 * type codes, so every record is named the same way.
 *
 * Read once per request: React's `cache` dedupes the read across every
 * surface a server render draws. Outside a render (a route handler, the
 * worker) it is a plain call, so a caller drawing many links builds the
 * linker once ({@link recordLinkerForOrg}) and hands it down.
 */

/**
 * This org's slug and type codes. Never throws: a workspace whose slug cannot
 * be read links every record by its bare path, which still works.
 * @param orgId - The project.
 */
export const recordLinksForOrg = cache(async (orgId: string): Promise<RecordLinks> => {
  try {
    const [project] = await db.select({ slug: projectSchema.slug }).from(projectSchema).where(eq(projectSchema.id, orgId)).limit(1);
    const codes = await typeCodesForOrg(orgId).catch(() => undefined);
    return { workspaceSlug: project?.slug ?? null, codes };
  } catch (error) {
    console.warn('[recordHref] could not read the workspace; records link by their bare path', { orgId, error: (error as Error).message });
    return BARE_RECORD_LINKS;
  }
});

/**
 * One resolver bound to this org, for a surface that draws many links.
 * @param orgId - The project.
 */
export async function recordLinkerForOrg(orgId: string): Promise<RecordLinker> {
  return recordLinker(await recordLinksForOrg(orgId));
}

/**
 * The link to one record, `/dashboard/objects/<id>`, workspace-prefixed.
 * @param orgId - The org id.
 * @param ref - The record's type and id.
 */
export async function recordHref(orgId: string, ref: RecordLinkRef): Promise<string> {
  return recordHrefFrom(await recordLinksForOrg(orgId), ref);
}
