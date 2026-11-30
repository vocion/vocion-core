import type { TypeCodes } from '@/libs/codes';
import { recordCode } from '@/libs/codes';
import { workspaceUrl } from '@/libs/links';

/**
 * ONE LINK FOR EVERY RECORD.
 *
 * Every surface that names a record links to the one record view,
 * `/dashboard/objects/<id>`, prefixed with the workspace it lives in, and
 * names it by its code (FE-294). Before this, each surface wrote the path by
 * hand and named the record however it liked (principle 6: one shape; value
 * 3: evidence you can reach).
 *
 * Pure, and safe on the client. The server half — reading this org's slug
 * and type codes once per request — is `services/objects/recordHref.ts`.
 */

/** A record to link to: its object type's slug, and its id. */
export type RecordLinkRef = { objectType: string | null | undefined; id: string | number };

/** What the resolver needs, built once per request. */
export type RecordLinks = {
  /** The workspace the links are for; null leaves them bare (the `Link` wrapper and the proxy canonicalise a bare path). */
  workspaceSlug: string | null;
  /**
   * Object type → the code its records read by (FE → FE-294, `libs/codes.ts`).
   * Absent, a type's code is derived from its slug.
   */
  codes?: TypeCodes;
};

/** No workspace known: every link is a bare path. */
export const BARE_RECORD_LINKS: RecordLinks = { workspaceSlug: null };

/**
 * The record view's path.
 * @param id - The record id.
 */
export function rawRecordPath(id: string | number): string {
  return `/dashboard/objects/${encodeURIComponent(String(id))}`;
}

/**
 * Build the resolver's input.
 * @param workspaceSlug - `project.slug`, to prefix each link; null for bare paths.
 */
export function recordLinksOf(workspaceSlug: string | null = null): RecordLinks {
  return { workspaceSlug };
}

/**
 * The link to one record, workspace-prefixed when the workspace is known.
 * @param links - From {@link recordLinksOf}; {@link BARE_RECORD_LINKS} for a bare path.
 * @param ref - The record.
 */
export function recordHrefFrom(links: RecordLinks, ref: RecordLinkRef): string {
  const path = rawRecordPath(ref.id);
  return links.workspaceSlug ? workspaceUrl(links.workspaceSlug, path) : path;
}

/**
 * The code a person reads one record by — FE-294 — from the same links the
 * record's href comes from, so a surface that can link a record can name it.
 * @param links - From {@link recordLinksOf}, with the workspace's type codes.
 * @param ref - The record.
 */
export function recordCodeFrom(links: RecordLinks, ref: RecordLinkRef): string {
  return recordCode(links.codes, ref.objectType, ref.id);
}

/**
 * A bound resolver, for pure assemblers that take one function rather than
 * the links: `link({ objectType: 'incident', id })`.
 */
export type RecordLinker = (ref: RecordLinkRef) => string;

/**
 * Bind {@link recordHrefFrom} to one workspace's links.
 * @param links - From {@link recordLinksOf}.
 */
export function recordLinker(links: RecordLinks): RecordLinker {
  return ref => recordHrefFrom(links, ref);
}

/** The resolver with no workspace — what a pure assembler uses when its caller passed none. */
export const genericRecordLinker: RecordLinker = recordLinker(BARE_RECORD_LINKS);
