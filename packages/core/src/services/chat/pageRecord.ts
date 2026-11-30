/**
 * THE PAGE'S RECORD, TYPED. A page hands chat `{type: 'object', id}` and its
 * path; what the record IS lives in the row, which the client does not read.
 * An agent given `object 124` and a page path once read a page slug as the
 * record's type and refused a record it could read (conversation 355,
 * 2026-09-28).
 *
 * So before the turn runs, an `object` ref is resolved here: the row gives
 * the record's type and its own title. A type is never made up from a page
 * slug.
 */

import type { PageContext, RecordRef } from './pageContext';
import type { RecordLinks } from '@/libs/workspace/recordHref';
import { BARE_RECORD_LINKS, recordCodeFrom } from '@/libs/workspace/recordHref';

/** What the resolver reads outside itself — real in production, literal in tests. */
export type PageRecordDeps = {
  /** This workspace's links and type codes (`recordLinksForOrg`). */
  links: () => Promise<RecordLinks>;
  /** The row's type slug and title, or null when no such record is in this workspace. */
  row: (id: number) => Promise<{ typeSlug: string; title: string } | null>;
};

/**
 * Type one `object` ref. Anything else, or a ref already typed, is returned as it was.
 * @param ref - The ref.
 * @param deps - The links and the row.
 */
export async function typeRecordRef(ref: RecordRef, deps: PageRecordDeps): Promise<RecordRef> {
  if (ref.type !== 'object' || ref.objectType || !/^\d+$/.test(ref.id)) {
    return ref;
  }
  const links: RecordLinks = await deps.links().catch(() => BARE_RECORD_LINKS);
  const row = await deps.row(Number(ref.id)).catch(() => null);
  const objectType = row?.typeSlug;
  if (!objectType) {
    return ref;
  }
  // A page title is often the app's ("Vocion Dashboard"); the row has the record's.
  // Named by its code (FE-294), as every tool names it.
  return { ...ref, objectType, code: recordCodeFrom(links, { objectType, id: ref.id }), ...(row?.title ? { label: row.title } : {}) };
}

/**
 * Type the page's record (and the records it names) before the turn runs.
 * Never throws: an untyped ref is still the page's record.
 * @param ctx - The page context, as `readPageContext` read it.
 * @param deps - The links and the row.
 */
export async function typePageRecord(ctx: PageContext | null, deps: PageRecordDeps): Promise<PageContext | null> {
  if (!ctx?.record) {
    return ctx;
  }
  try {
    return { ...ctx, record: await typeRecordRef(ctx.record, deps) };
  } catch {
    return ctx;
  }
}

/**
 * The resolver wired to this org: its links and its rows.
 * @param orgId - The workspace.
 */
export function pageRecordDepsFor(orgId: string): PageRecordDeps {
  return {
    links: async () => {
      const { recordLinksForOrg } = await import('@/services/objects/recordHref');
      return recordLinksForOrg(orgId);
    },
    row: async (id) => {
      const { readRecord } = await import('@/services/objects/recordMeta');
      const r = await readRecord(orgId, id);
      return r ? { typeSlug: r.typeSlug, title: r.title } : null;
    },
  };
}
