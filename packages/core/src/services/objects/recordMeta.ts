/**
 * One record's metadata, read and merged in place, scoped to the org. The
 * small read every step that stamps a record uses (a pull request it opened,
 * a page it published, a conversation that follows it), so none of them
 * reaches through `BusinessObjectService` for one field.
 */

type Meta = Record<string, unknown>;

/** A record with its type's slug and its metadata. */
export type TypedRecord = { id: number; title: string; typeId: number; status: string | null; meta: Meta; typeSlug: string };

/**
 * One record, scoped to the org.
 * @param orgId - Tenant.
 * @param id - The object id.
 */
export async function readRecord(orgId: string, id: number): Promise<TypedRecord | null> {
  const { and, eq } = await import('drizzle-orm');
  const { db } = await import('@/libs/DB');
  const { businessObjectSchema, businessObjectTypeSchema } = await import('@/models/Schema');
  const [row] = await db
    .select({ id: businessObjectSchema.id, title: businessObjectSchema.title, typeId: businessObjectSchema.typeId, status: businessObjectSchema.status, meta: businessObjectSchema.metadata, typeSlug: businessObjectTypeSchema.slug })
    .from(businessObjectSchema)
    .innerJoin(businessObjectTypeSchema, eq(businessObjectTypeSchema.id, businessObjectSchema.typeId))
    .where(and(eq(businessObjectSchema.orgId, orgId), eq(businessObjectSchema.id, id)))
    .limit(1);
  if (!row) {
    return null;
  }
  return { ...row, meta: (row.meta ?? {}) as Meta };
}

/**
 * Merge fields onto a record's metadata.
 * @param orgId - Tenant.
 * @param id - The object id.
 * @param set - The fields.
 */
export async function writeMeta(orgId: string, id: number, set: Meta): Promise<void> {
  const { and, eq, sql } = await import('drizzle-orm');
  const { db } = await import('@/libs/DB');
  const { businessObjectSchema } = await import('@/models/Schema');
  await db
    .update(businessObjectSchema)
    .set({ metadata: sql`coalesce(${businessObjectSchema.metadata}, '{}'::jsonb) || ${JSON.stringify(set)}::jsonb`, updatedAt: new Date() })
    .where(and(eq(businessObjectSchema.orgId, orgId), eq(businessObjectSchema.id, id)));
}

/** The most lines a record's own log keeps. */
const LOG_MAX = 20;

/**
 * One line on a record's own log (`metadata.pipelineLog`): what a step outside
 * the record did to it — a pull request opened, a pipeline run started, an
 * issue filed — with the action run behind it (its Undo) and the link that
 * proves it. An agent reading the record reads the line.
 * @param orgId - The workspace.
 * @param recordId - The record.
 * @param line - What happened, in a sentence.
 * @param o - Where it came from.
 * @param o.runId - The action run, when an action did it.
 * @param o.url - The run, pull request or page that shows it.
 * @param o.at - When.
 */
export async function noteOnRecord(orgId: string, recordId: number, line: string, o: { runId?: number | null; url?: string | null; at?: string } = {}): Promise<void> {
  const record = await readRecord(orgId, recordId);
  if (!record) {
    return;
  }
  const at = o.at ?? new Date().toISOString();
  const prior = Array.isArray(record.meta.pipelineLog) ? record.meta.pipelineLog as Meta[] : [];
  const entry = { at, line: line.slice(0, 600), ...(o.runId ? { actionRunId: o.runId } : {}), ...(o.url ? { url: o.url } : {}) };
  await writeMeta(orgId, recordId, { pipelineLog: [...prior, entry].slice(-LOG_MAX), lastPipelineLine: entry.line, lastPipelineAt: at });
}
