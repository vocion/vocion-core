/**
 * SourceSyncService — drives a connector's `sync()` iterator and
 * pipes each yielded document through IngestionService. Centralized
 * here so connectors stay narrow (just iterate; don't worry about
 * chunking, embedding, dedup, deleting what's gone).
 *
 * Two entrypoints:
 *
 *   - `addSource()` — creates a knowledge_source row from a picker
 *     submission. Persists the config_json blob (validated against
 *     the connector's `configSchema`).
 *
 *   - `runSync()` — fetches the row, instantiates a SourceContext,
 *     iterates `connector.sync()`, ingests the documents it yields a
 *     few at a time, waits for those to finish, then calls
 *     `deleteDocumentsGoneFromSource`. Returns aggregated counts.
 *
 * Ingest processes up to `MAX_CONCURRENT_INGESTS` documents at a time.
 * Almost all of the time spent ingesting one document is spent waiting on a
 * single OpenAI embedding request, so handling them one at a time left a
 * large sync idle on the network for nearly its whole duration. Overlapping
 * a handful of documents reclaims that idle time.
 *
 * One consequence worth knowing: `onProgress` events now arrive
 * interleaved and can finish out of order. Consumers must not assume
 * documents are delivered one at a time.
 *
 * A sync still blocks its caller until it finishes, so a long crawl holds
 * a request open the whole time. Those belong on the Temporal path
 * (`services/background/sourceSync.ts`) rather than the RPC route.
 */

import type { IngestDoc, IngestResult, ProcessorRunMark } from './IngestionService';
import type { DbTransaction } from '@/libs/DbTransaction';
import type { SyncBudget, SyncBudgetLimits } from '@/libs/processors/budget';
import type { RegisteredProcessor } from '@/libs/processors/registry';
import type { ProcessorRunsOn, ProcessorSyncContext } from '@/libs/processors/types';
import type { SourceSyncCompletedPayload } from '@/services/EventService';
import { and, eq, inArray, like, lt, ne, or, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { createSyncBudget } from '@/libs/processors/budget';
import { getProcessor, listProcessorSlugs } from '@/libs/processors/registry';
import { DEFAULT_RUNS_ON, MAX_PROCESSOR_ATTEMPTS } from '@/libs/processors/types';
import { configFieldsFor } from '@/libs/sources/configFields';
import { processorRefOf } from '@/libs/sources/processor';
import { getConnector } from '@/libs/sources/registry';
import { crawlPoliteness } from '@/libs/sources/robots';
import { knowledgeChunkSchema, knowledgeDocumentSchema, knowledgeSourceSchema, sourceSyncCheckpointSchema } from '@/models/Schema';
import { BudgetExceededError } from '@/services/BudgetService';
import { sourceIsOfConnector } from './connect/connectorSources';
import {
  deleteDocumentsGoneFromSource,
  ensureSource,
  ingestDocument,
  markProcessorRun,
  markSourceSynced,
} from './IngestionService';
import { getCredentialsForConnector } from './SourceCredentialService';

/**
 * Log, loading the logger only when it's needed.
 *
 * `libs/Logger` has a top-level await, and this file sits in the import chain
 * of CLI scripts (`sync:source`, `ingest-docs`) that tsx compiles as CommonJS,
 * where a top-level await is fatal. Importing it normally breaks those scripts
 * outright. Same approach as `services/adoption/track.ts`.
 * @param level - How bad it is.
 * @param message - What happened, in plain words.
 * @param properties - Identifiers and context worth keeping.
 */
function log(level: 'warn' | 'error', message: string, properties: Record<string, unknown>): void {
  import('@/libs/Logger')
    .then(({ logger }) => logger[level](message, properties))
    // Nothing useful left to do if logging itself is broken.
    .catch(() => {});
}

export type AddSourceInput = {
  orgId: string;
  /** Connector slug — `web`, `google-drive`, etc. */
  kind: string;
  /** Per-source slug the user picks. Falls back to a generated one. */
  slug?: string;
  configJson: Record<string, unknown>;
  /** The caller's transaction, when the row must land with other writes. */
  tx?: DbTransaction;
};

/**
 * The first slug `taken` does not hold: the base itself, then `-2`, `-3` and so
 * on. The suffix goes on the first 56 characters, so it fits a slug column
 * that a longer base would otherwise overflow.
 * @param taken - Slugs already held in the workspace.
 * @param base - The usual slug for this source.
 */
function firstFreeSlug(taken: ReadonlySet<string>, base: string): string {
  let slug = base;
  for (let suffix = 2; taken.has(slug); suffix += 1) {
    slug = `${base.slice(0, 56)}-${suffix}`;
  }
  return slug;
}

/**
 * Where a slug sits in the series `firstFreeSlug` walks for this base: 1 for
 * the base itself, N for `<first 56 of base>-N` (N of 2 or more, written
 * without leading zeros), null for any other slug.
 * @param slug - A slug held in the workspace.
 * @param base - The slug the series starts from.
 */
function slugSeriesPosition(slug: string, base: string): number | null {
  if (slug === base) {
    return 1;
  }
  const stem = `${base.slice(0, 56)}-`;
  if (!slug.startsWith(stem)) {
    return null;
  }
  const suffix = slug.slice(stem.length);
  const position = Number(suffix);
  return Number.isInteger(position) && position >= 2 && String(position) === suffix ? position : null;
}

/**
 * The earliest slug in the base's series that a source of this connector
 * holds, or null when it holds none of them.
 * @param rows - Sources whose slug starts with the base's first 56 characters.
 * @param base - The slug the series starts from.
 */
function earliestOwnSlugInSeries(rows: ReadonlyArray<{ slug: string; sameConnector: boolean }>, base: string): string | null {
  let earliest: { slug: string; position: number } | null = null;
  for (const row of rows) {
    const position = row.sameConnector ? slugSeriesPosition(row.slug, base) : null;
    if (position !== null && (earliest === null || position < earliest.position)) {
      earliest = { slug: row.slug, position };
    }
  }
  return earliest?.slug ?? null;
}

/**
 * The first slug in the workspace that no source holds: the slug itself, then
 * `-2`, `-3` and so on.
 * @param conn - The caller's transaction, or the database.
 * @param orgId - The workspace.
 * @param base - The usual slug for this source.
 */
export async function uniqueSourceSlug(conn: DbTransaction | typeof db, orgId: string, base: string): Promise<string> {
  const rows = await conn
    .select({ slug: knowledgeSourceSchema.slug })
    .from(knowledgeSourceSchema)
    // The trimmed prefix, so a `-2` cut from a slug longer than 56 is seen too.
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), like(knowledgeSourceSchema.slug, `${base.slice(0, 56)}%`)));
  return firstFreeSlug(new Set(rows.map(row => row.slug)), base);
}

/**
 * The slug a new source of this connector lands on. `ensureSource` hands back
 * whichever row already holds a slug, so a slug held by ANOTHER connector's
 * source (sample data under `local-files` named `zendesk`, say) would give the
 * caller that row, with its config and its connector, and report success.
 *
 * A source of the same connector is still reused, which keeps adding a source
 * safe to repeat and lets a workspace file adopt a source added by hand. That
 * is the one holding the slug, or, when another connector holds it, this
 * connector's earliest source in the `-2`, `-3` series, so adding it again
 * after a move finds the moved source instead of adding a third. With neither,
 * the new source takes the first free slug in that series.
 * @param conn - The caller's transaction, or the database.
 * @param orgId - The workspace.
 * @param wanted - The slug the caller named, or the connector's usual one.
 * @param connectorSlug - The connector the new source runs.
 */
async function slugForNewSource(conn: DbTransaction | typeof db, orgId: string, wanted: string, connectorSlug: string): Promise<string> {
  const rows = await conn
    .select({ slug: knowledgeSourceSchema.slug, sameConnector: sql<boolean>`${sourceIsOfConnector(connectorSlug)}` })
    .from(knowledgeSourceSchema)
    // The trimmed prefix, so a `-2` cut from a slug longer than 56 is seen too.
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), like(knowledgeSourceSchema.slug, `${wanted.slice(0, 56)}%`)));
  const holder = rows.find(row => row.slug === wanted);
  if (!holder || holder.sameConnector) {
    return wanted;
  }
  return earliestOwnSlugInSeries(rows, wanted) ?? firstFreeSlug(new Set(rows.map(row => row.slug)), wanted);
}

export async function addSource(input: AddSourceInput): Promise<{ id: number; slug: string }> {
  const connector = getConnector(input.kind);
  if (!connector) {
    throw new Error(`Unknown source connector: ${input.kind}`);
  }
  // Validate the config blob against the connector's schema. Throws
  // a ZodError with a usable message when the form data is bad.
  connector.configSchema.parse(input.configJson);

  // A sync-less connector takes its connector slug verbatim. `generateSlug`
  // would fall back to `<kind>-<timestamp>` for a config with no URL in it, and
  // `upsertSource` matches on (orgId, slug): a workspace manifest declaring
  // `slug: apollo` would then create a SECOND row rather than adopt the one
  // added by hand here.
  const wanted = input.slug ?? (connector.syncless ? input.kind : generateSlug(input.kind, input.configJson));
  const slug = await slugForNewSource(input.tx ?? db, input.orgId, wanted, input.kind);
  const ref = await ensureSource({
    orgId: input.orgId,
    slug,
    kind: 'plugin',
    configJson: { ...input.configJson, _connector: input.kind },
    tx: input.tx,
  });
  return { id: ref.sourceId, slug };
}

/**
 * Tell a run in progress to stop, because the source it is reading changed.
 *
 * Cooperative, not a kill: the run notices at its next check and unwinds
 * cleanly, leaving the watermark where it was and deleting nothing. Nothing
 * here waits for that to happen — the caller is free to start the replacement
 * run, because `beginSync` can claim a checkpoint that is no longer `running`.
 * @param orgId - Org that owns the source.
 * @param sourceId - Source whose run should stop.
 * @param reason - What to record on the checkpoint, shown in the UI.
 * @returns Whether a running sync was found to stop.
 */
export async function supersedeRunningSync(
  orgId: string,
  sourceId: number,
  reason: string,
): Promise<boolean> {
  const stopped = await db
    .update(sourceSyncCheckpointSchema)
    .set({ status: 'superseded', completedAt: new Date(), error: reason })
    .where(and(
      eq(sourceSyncCheckpointSchema.sourceId, sourceId),
      eq(sourceSyncCheckpointSchema.orgId, orgId),
      eq(sourceSyncCheckpointSchema.status, 'running'),
    ))
    .returning({ id: sourceSyncCheckpointSchema.id });
  return stopped.length > 0;
}

/**
 * What a config replacement keeps from the stored row.
 *
 * The dashboard form rebuilds the blob from the fields it knows, and a key it
 * shows but leaves out is dropped on purpose (see the crud tests: a stale
 * `populate` must not merge forward). Two kinds of key are kept:
 *
 * - The reserved `_`-prefixed keys, which no form ever shows: `_connector`,
 *   `_manifestDir`, `_processor`, `_name`. Written by a manifest apply or the
 *   sources API, they describe what the row IS rather than how it is
 *   configured, so a Save that dropped them would make the next run sync a
 *   different source than the operator has ever configured.
 * - For a connector whose form is declared (`configFieldsFor`), every key that
 *   form does not show. An MCP source's form shows Read tools and Write tools;
 *   its act tools and updates tools come from a manifest or a plugin
 *   (`templates/plugins/factory-desk/sources/factory.yaml`), and a Save from
 *   the form must not take them away. On 2026-12-01 that would have left a
 *   factory desk unable to file a ticket after someone saved its read tools.
 *
 * A connector with a hand-written form declares no fields, so only the
 * reserved keys are kept for it, as before.
 * @param existing - The stored config blob.
 * @param connectorSlug - The row's connector, whose form wrote the new blob.
 */
function preservedConfigKeys(existing: Record<string, unknown>, connectorSlug: string): Record<string, unknown> {
  const shown = new Set(configFieldsFor(connectorSlug).map(field => field.key));
  return Object.fromEntries(Object.entries(existing).filter(([key]) => key.startsWith('_') || (shown.size > 0 && !shown.has(key))));
}

/**
 * Replace one source's configuration.
 *
 * The connector is NOT changeable: a source's documents were ingested by one
 * connector's rules and its stored credential belongs to that connector, so
 * pointing an existing row at a different one would leave both behind. Change
 * the URL, the collections, the page size — not what kind of thing this is.
 * @param input - Org, source and the replacement config.
 * @param input.orgId - Org that owns the source.
 * @param input.sourceId - Source to update.
 * @param input.configJson - The new config, without the internal `_connector` key.
 */
export async function updateSourceConfig(input: {
  orgId: string;
  sourceId: number;
  configJson: Record<string, unknown>;
}): Promise<{ id: number; slug: string }> {
  const [row] = await db
    .select({
      id: knowledgeSourceSchema.id,
      slug: knowledgeSourceSchema.slug,
      configJson: knowledgeSourceSchema.configJson,
    })
    .from(knowledgeSourceSchema)
    .where(and(
      eq(knowledgeSourceSchema.id, input.sourceId),
      eq(knowledgeSourceSchema.orgId, input.orgId),
    ))
    .limit(1);
  if (!row) {
    throw new Error(`No source ${input.sourceId} in this workspace`);
  }
  const existing = row.configJson as Record<string, unknown>;
  const connectorSlug = (existing._connector as string | undefined) ?? row.slug;
  const connector = getConnector(connectorSlug);
  if (!connector) {
    throw new Error(`Unknown source connector: ${connectorSlug}`);
  }
  // Same validation the add path runs, so an edit cannot store a config that a
  // fresh source would have refused.
  connector.configSchema.parse(input.configJson);
  await db
    .update(knowledgeSourceSchema)
    .set({ configJson: { ...preservedConfigKeys(existing, connectorSlug), ...input.configJson, _connector: connectorSlug } })
    .where(and(
      eq(knowledgeSourceSchema.id, input.sourceId),
      eq(knowledgeSourceSchema.orgId, input.orgId),
    ));
  return { id: row.id, slug: row.slug };
}

/**
 * Pause or resume one source. A paused source keeps everything it read and its
 * credential, and reads nothing new: its schedule skips it, Sync now refuses
 * it, and the live tools that read through a source family leave it out
 * (`libs/connectors/families.ts`). A run in progress is told to stop.
 * @param orgId - Org that owns the source.
 * @param sourceId - Source to pause or resume.
 * @param paused - True to pause, false to resume.
 * @returns Whether the source was found.
 */
export async function setSourcePaused(orgId: string, sourceId: number, paused: boolean): Promise<boolean> {
  const updated = await db
    .update(knowledgeSourceSchema)
    .set({ enabled: paused ? 'false' : 'true' })
    .where(and(eq(knowledgeSourceSchema.id, sourceId), eq(knowledgeSourceSchema.orgId, orgId)))
    .returning({ id: knowledgeSourceSchema.id });
  if (updated.length === 0) {
    return false;
  }
  if (paused) {
    await supersedeRunningSync(orgId, sourceId, 'This sync stopped because the connection was paused.');
  }
  return true;
}

/**
 * Whether a source is paused (`enabled` is the TEXT 'false').
 * @param orgId - Org that owns the source.
 * @param sourceId - The source.
 */
export async function isSourcePaused(orgId: string, sourceId: number): Promise<boolean> {
  const [row] = await db
    .select({ enabled: knowledgeSourceSchema.enabled })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.id, sourceId), eq(knowledgeSourceSchema.orgId, orgId)))
    .limit(1);
  return row?.enabled === 'false';
}

/**
 * Delete one source and everything ingested from it.
 *
 * The documents, their chunks and the sync checkpoint go with it through the
 * schema's cascades — this is not recoverable, and the caller is expected to
 * have confirmed with the operator first. The stored CREDENTIAL is left alone
 * on purpose: it belongs to the connector, not to this source, so deleting one
 * HubSpot source must not disconnect its siblings.
 *
 * Its schedules go too, so nothing keeps firing at the deleted row. That is
 * best-effort and logged: a schedule left behind only starts a run that finds
 * no source and does nothing.
 * @param orgId - Org that owns the source.
 * @param sourceId - Source to delete.
 */
export async function deleteSource(orgId: string, sourceId: number): Promise<{ documentsDeleted: number }> {
  const [documents] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(knowledgeDocumentSchema)
    .where(and(
      eq(knowledgeDocumentSchema.orgId, orgId),
      eq(knowledgeDocumentSchema.sourceId, sourceId),
    ));
  const deleted = await db
    .delete(knowledgeSourceSchema)
    .where(and(
      eq(knowledgeSourceSchema.id, sourceId),
      eq(knowledgeSourceSchema.orgId, orgId),
    ))
    .returning({ id: knowledgeSourceSchema.id, slug: knowledgeSourceSchema.slug });
  if (deleted.length === 0) {
    throw new Error(`No source ${sourceId} in this workspace`);
  }
  try {
    const { removeSourceSchedules } = await import('@/services/SourceScheduleService');
    await removeSourceSchedules(orgId, deleted[0]!.slug);
  } catch (error) {
    log('warn', 'a deleted source\'s schedules could not be removed', { orgId, sourceId, reason: error instanceof Error ? error.message : String(error) });
  }
  return { documentsDeleted: Number(documents?.count ?? 0) };
}

/**
 * How many documents `runSync` ingests at the same time.
 *
 * Ingesting a document is almost entirely spent waiting on one OpenAI
 * embedding request, so doing them one at a time meant a 5,000-document sync
 * made 5,000 requests back to back — about 17 minutes, nearly all of it idle.
 *
 * Eight is a middle ground: enough to hide that waiting, not so many that we
 * run into OpenAI's rate limit or run out of database connections.
 *
 * Memory is the other reason not to raise this casually. Every document in
 * progress holds its full text, its chunks, and one 1,536-number vector per
 * chunk. A large document can run to a thousand chunks, so peak memory scales
 * directly with this number — eight big documents at once is on the order of a
 * hundred megabytes.
 */
export const MAX_CONCURRENT_INGESTS = 8;

/**
 * Which layer reported a failure.
 *
 * The distinction matters for what we keep when a run produces more failures
 * than we store. `connector` means a whole slice of the source never arrived —
 * a Strapi collection that would not load, a Drive folder that 403'd. `document`
 * means one item failed to save, usually a rate-limited embedding call. A
 * thousand document failures are one story told a thousand times; a single
 * connector failure is the one nobody can reconstruct afterwards.
 */
export type FailureScope = 'connector' | 'document' | 'processor';

/**
 * One thing that went wrong during a sync without ending it. Stored on the
 * checkpoint so the source detail page can name what was skipped.
 */
export type RecordedFailure = {
  scope: FailureScope;
  /** What failed, when the reporter knew: a document externalId or a collection URL. */
  uri?: string;
  message: string;
  /** ISO timestamp, so the UI can order failures without a separate column. */
  at: string;
};

/**
 * One thing a run read and deliberately did not keep, with the rule that said
 * so — a pull request outside the source's branch prefix, a document the
 * connector yielded twice. Not a failure: nothing went wrong. Stored on the
 * checkpoint so a run that completes with zero documents can say why, instead
 * of a lower count and silence (Noco, 2026-09-30).
 */
export type RecordedSkip = {
  /** What was not kept, when the reporter knew: a pull request URL, an externalId. */
  uri?: string;
  message: string;
  /** ISO timestamp, in step with RecordedFailure. */
  at: string;
};

/**
 * How many failures of each scope one run records.
 *
 * Two separate caps rather than one shared budget, so a source failing to embed
 * hundreds of documents cannot crowd out the record of the collection that
 * never loaded at all. `counts.errors` still reports the true total of both.
 */
const RECORDED_CONNECTOR_FAILURE_LIMIT = 25;
const RECORDED_DOCUMENT_FAILURE_LIMIT = 25;
/**
 * Its own bucket for the same reason the other two are separate: a processor
 * that fails on every document must not push out the record of the collection
 * that never loaded, and must not be pushed out by it either.
 */
const RECORDED_PROCESSOR_FAILURE_LIMIT = 25;
/**
 * Skips are kept the same way: a sample with the reasons, while
 * `counts.skipped` carries the true total. Twenty-five is enough to see the
 * rule at work (every line says "outside the factory/ prefix") without a
 * ten-thousand-row checkpoint for a source whose filter drops nearly everything.
 */
const RECORDED_SKIP_LIMIT = 25;

export type SyncResult = {
  sourceId: number;
  created: number;
  updated: number;
  unchanged: number;
  /** Subset of `unchanged`: content identical, metadata rewritten. */
  metadataRefreshed: number;
  tombstoned: number;
  errors: number;
  /**
   * The first failure this run hit, verbatim. A count alone ("43 errors") does
   * not tell an operator whether to fix a token, a key or a document, and the
   * reason is otherwise only in the server log.
   */
  firstError: string | null;
  /**
   * The first processor failure, verbatim. Kept off `counts`, which is typed
   * `Record<string, number>`, and off `errors`, which decides whether this run
   * may delete documents, a processor that could not read a page says nothing
   * about whether the source still holds it.
   */
  firstProcessorError: string | null;
};

/**
 * How long a sync may sit marked as running before we assume its process died.
 *
 * Without a limit, a crashed or killed sync would leave the source marked busy
 * for good and nobody could ever sync it again. Thirty minutes matches the
 * timeout on the Temporal version of this job, so a run that is genuinely still
 * working is never mistaken for an abandoned one.
 */
const ABANDONED_SYNC_AFTER_MS = 30 * 60 * 1000;

/** Raised when a source is asked to sync while one of its syncs is running. */
export class SyncAlreadyRunningError extends Error {
  constructor(sourceId: number) {
    super(`a sync is already running for source ${sourceId}`);
    this.name = 'SyncAlreadyRunningError';
  }
}

/**
 * The source's settings changed while this run was going, so it stopped.
 *
 * A run reads the config once, at the start. Carrying on after an edit means
 * writing documents from collections the operator just removed, or from an
 * instance they just repointed — and then advancing the watermark as if that
 * were the current picture. Stopping and starting again is both cheaper to
 * reason about and what the operator asked for by saving.
 */
export class SyncSupersededError extends Error {
  constructor(sourceId: number) {
    super(`source ${sourceId} was changed or deleted, so this sync stopped`);
    this.name = 'SyncSupersededError';
  }
}

/**
 * How often a running sync checks whether it has been superseded.
 *
 * The check is one indexed read of the checkpoint row, and the loop can run
 * thousands of times, so it is time-based rather than per-document: two seconds
 * is far shorter than a run the operator would sit and wait through, and adds
 * at most one query every two seconds.
 */
const SUPERSEDE_CHECK_INTERVAL_MS = 2000;

/**
 * Every document failed, so the run achieved nothing.
 *
 * A single bad document is deliberately survivable — it is counted and the run
 * carries on. But when NOTHING was saved, the cause is almost never the
 * documents: it is a missing key, a rejected credential, a misconfigured
 * environment. Reporting that as a successful sync is how an operator ends up
 * staring at "no documents yet" after a run that looked fine, which is exactly
 * what happened with an unset OPENAI_API_KEY on 2026-08-31.
 */
export class SyncSavedNothingError extends Error {
  constructor(
    public readonly failureCount: number,
    public readonly firstError: string,
  ) {
    super(
      `all ${failureCount} document(s) failed, so nothing was saved. First failure: ${firstError}`,
    );
    this.name = 'SyncSavedNothingError';
  }
}

/**
 * Claim the right to sync this source, and read where the last run got to.
 *
 * Only one sync per source may run at a time. Two at once would each pay OpenAI
 * to embed the same documents, and both would write to the one checkpoint row,
 * so whichever finished last would overwrite the other's record of what
 * happened.
 * @param sourceId - Source to claim.
 * @param orgId - Owning org.
 * @param incremental - Whether to return the previous run's watermark, so the
 * connector can ask the source only for what changed since then.
 * @throws SyncAlreadyRunningError when another sync currently holds this source.
 */
export async function beginSync(
  sourceId: number,
  orgId: string,
  incremental: boolean,
): Promise<{ since: Date | null; cursor: string | null }> {
  const [existing] = await db
    .select()
    .from(sourceSyncCheckpointSchema)
    .where(eq(sourceSyncCheckpointSchema.sourceId, sourceId))
    .limit(1);
  const since = incremental ? (existing?.since ?? null) : null;
  const cursor = existing?.cursor ?? null;

  if (existing) {
    // Claim the source with a single conditional UPDATE, rather than checking
    // the status we just read and then writing.
    //
    // That distinction is the whole point. Reading first and deciding in here
    // leaves a gap: two requests can both read `completed`, both decide the
    // source is free, and both start syncing. Postgres would serialise the two
    // writes but neither asks a question, so both simply succeed.
    //
    // Putting the test inside the UPDATE moves the decision in under the row
    // lock. The second request waits for the first to commit, then re-checks
    // its WHERE against the newly committed row, sees `running`, and matches
    // nothing. Zero rows back is how it learns it lost. This also means the
    // rule holds across separate app processes, which no in-memory guard could.
    const takeoverCutoff = new Date(Date.now() - ABANDONED_SYNC_AFTER_MS);
    const claimed = await db
      .update(sourceSyncCheckpointSchema)
      .set({ status: 'running', startedAt: new Date(), error: null })
      .where(and(
        eq(sourceSyncCheckpointSchema.id, existing.id),
        or(
          ne(sourceSyncCheckpointSchema.status, 'running'),
          // A run marked running since before the cutoff had its process die;
          // otherwise the source could never be synced again.
          lt(sourceSyncCheckpointSchema.startedAt, takeoverCutoff),
        ),
      ))
      .returning({ id: sourceSyncCheckpointSchema.id });

    if (claimed.length === 0) {
      throw new SyncAlreadyRunningError(sourceId);
    }
    if (existing.status === 'running') {
      log('warn', 'took over a sync that appears to have been abandoned', {
        sourceId,
        orgId,
        startedMinutesAgo: Math.round((Date.now() - (existing.startedAt?.getTime() ?? 0)) / 60_000),
      });
    }
  } else {
    try {
      await db.insert(sourceSyncCheckpointSchema).values({ orgId, sourceId, status: 'running' });
    } catch (error) {
      // One checkpoint row per source, enforced by a unique index. Landing here
      // usually means another sync of this source inserted the row in the gap
      // between our read above and this write.
      const [nowExists] = await db
        .select({ id: sourceSyncCheckpointSchema.id })
        .from(sourceSyncCheckpointSchema)
        .where(eq(sourceSyncCheckpointSchema.sourceId, sourceId))
        .limit(1);
      if (nowExists) {
        log('warn', 'another sync claimed this source first', {
          sourceId,
          orgId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new SyncAlreadyRunningError(sourceId);
      }
      // Anything else is a real database problem and must not be disguised.
      log('error', 'could not record the start of a sync', {
        sourceId,
        orgId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  return { since, cursor };
}

/**
 * Finish a sync: record status, counts, and (on success) the new watermark.
 * @param sourceId
 * @param orgId
 * @param args
 * @param args.status
 * @param args.counts
 * @param args.watermark - New incremental watermark. Omit to leave the stored one unchanged.
 * @param args.cursor
 * @param args.error
 * @param args.failures
 * @param args.skipped
 */
export async function finishSync(
  sourceId: number,
  orgId: string,
  args: {
    status: 'completed' | 'failed';
    counts?: Record<string, number>;
    watermark?: Date;
    cursor?: string | null;
    error?: string;
    failures?: RecordedFailure[];
    skipped?: RecordedSkip[];
  },
): Promise<void> {
  await db
    .update(sourceSyncCheckpointSchema)
    .set({
      status: args.status,
      completedAt: new Date(),
      counts: args.counts ?? {},
      cursor: args.cursor ?? null,
      error: args.error ?? null,
      failures: args.failures ?? [],
      skipped: args.skipped ?? [],
      // An omitted watermark leaves the stored one untouched. That matters for
      // a run that completed without reading the whole source: it must neither
      // advance the watermark (skipping what it missed) nor clear it (throwing
      // away a good incremental position). Note a full, non-incremental run
      // reads `since` as null by design, so "keep what is stored" cannot be
      // expressed by passing the value back in.
      ...(args.status === 'completed' && args.watermark !== undefined
        ? { since: args.watermark }
        : {}),
    })
    .where(and(
      eq(sourceSyncCheckpointSchema.orgId, orgId),
      eq(sourceSyncCheckpointSchema.sourceId, sourceId),
    ));
}

/**
 * Tell the rest of the system a sync finished.
 *
 * Fresh knowledge is the event most workspaces want to hang work off — reindex
 * a summary, notify a channel, re-run a mission check against what just landed
 * — and `AutomationManifestSchema` has always accepted `when: { event }` for
 * exactly that. Nothing in the sync path ever emitted one, so those automations
 * were declared, validated, stored, and never fired. This is the emitter.
 *
 * Two deliberate choices:
 *
 *   - **Never fails the sync.** The documents are already ingested and the
 *     checkpoint already says `completed`. Throwing here would turn a good sync
 *     into a failed one and, worse, invite a retry that re-walks the source.
 *     A dispatch failure is logged and swallowed.
 *   - **Imported lazily**, like the two API-route emitters. `EventService`
 *     pulls in the workflow and automation runners; this module sits in the
 *     import chain of CLI scripts that tsx compiles as CommonJS, where a
 *     top-level await anywhere downstream is fatal (see `log` above).
 *
 * The dedupe key is the run's cutoff, so a redelivered emit for the same run
 * is a no-op while the next run's event still gets through.
 * @param orgId - Org that owns the source.
 * @param payload - The completed run, as subscribers see it.
 */
async function announceSyncCompleted(orgId: string, payload: SourceSyncCompletedPayload): Promise<void> {
  try {
    const { emitEvent, SOURCE_SYNC_COMPLETED } = await import('@/services/EventService');
    await emitEvent({
      orgId,
      type: SOURCE_SYNC_COMPLETED,
      payload,
      dedupeKey: `source-sync:${payload.sourceId}:${payload.completedAt}`,
      invokedBy: 'source-sync',
    });
  } catch (err) {
    log('error', 'sync completed but its event could not be dispatched', {
      sourceId: payload.sourceId,
      orgId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * How long one document's processor may run when it declares no budget of its
 * own, before the sync stops waiting.
 *
 * A processor talks to things the sync does not control, a model endpoint, a
 * ticket page, so "it will come back eventually" is not something the run can
 * assume. This number is the floor for a processor that never said what its
 * document costs; one that knows says so, in `documentTimeoutMs`. It used to
 * be the only number there was, at 25s, which was BELOW the cost of a single
 * healthy model call and therefore abandoned every real extraction mid-flight.
 * The abandoned work is signalled to stop and its document is counted as a
 * processor failure; the sync carries on.
 *
 * The per-SYNC wall clock (`SYNC_BUDGET_DEFAULTS.maxWallClockMs`) is
 * unchanged and still bounds the whole processor side of a run.
 */
const PROCESSOR_TIMEOUT_MS = 25_000;

/**
 * The timeout in force for one document.
 *
 * The env override wins over everything, including a processor's own
 * declaration, so a test need not wait out a processor's whole budget.
 * @param declared - The processor's own `documentTimeoutMs`, when it has one.
 */
function processorTimeoutMs(declared?: number): number {
  const override = Number(process.env.VOCION_PROCESSOR_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) {
    return override;
  }
  return declared ?? PROCESSOR_TIMEOUT_MS;
}

/** This source's processor, resolved once at the start of a run. */
type ResolvedProcessor = {
  slug: string;
  /** Ingest outcomes it asked to run for. */
  runsOn: Set<ProcessorRunsOn>;
  /** The parsed config, defaults applied. */
  config: unknown;
  /** The manifest's cap lowering, if it declared any. */
  limits: SyncBudgetLimits | undefined;
  /** How long one document of it may take, when it declares a budget of its own. */
  documentTimeoutMs: number | undefined;
  load: RegisteredProcessor['load'];
};

/**
 * Resolve the processor a source declares, or undefined when it declares none.
 *
 * Called before the checkpoint is claimed, so an unknown slug or a config that
 * does not parse fails the same way an unknown connector does: loudly, before
 * a run exists to be half-finished. A source whose whole point is what happens
 * after ingestion is not better off ingesting quietly with that half missing.
 * @param sourceId - Source being resolved, for the error message.
 * @param config - The stored config blob, which may carry `_processor`.
 */
function resolveProcessor(sourceId: number, config: Record<string, unknown>): ResolvedProcessor | undefined {
  const ref = processorRefOf(config);
  if (!ref) {
    return undefined;
  }
  const registered = getProcessor(ref.slug);
  if (!registered) {
    throw new Error(`source ${sourceId} references unknown processor: ${ref.slug}. Registered: ${listProcessorSlugs().join(', ')}`);
  }
  const parsed = registered.configSchema.parse(ref.config) as { limits?: SyncBudgetLimits };
  return {
    slug: ref.slug,
    runsOn: new Set(registered.runsOn ?? DEFAULT_RUNS_ON),
    config: parsed,
    limits: parsed.limits,
    documentTimeoutMs: registered.documentTimeoutMs,
    load: registered.load,
  };
}

/**
 * Sync one source. A connection that belongs to a project syncs as that
 * project's work (`connectionScope.ts`): every credential it reads and the
 * collector that files what it brought are fenced to that project, so client
 * A's sync never files into client B's project.
 * @param opts - What `runSyncInScope` takes.
 */
export async function runSync(opts: Parameters<typeof runSyncInScope>[0]): Promise<SyncResult> {
  const [scoped] = await db.select({ dataRoomId: knowledgeSourceSchema.dataRoomId })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.id, opts.sourceId), eq(knowledgeSourceSchema.orgId, opts.orgId)))
    .limit(1);
  const { withWorkProject } = await import('@/services/connect/connectionScope');
  // A whole-workspace connection's sync is work for no project.
  return withWorkProject(scoped?.dataRoomId ?? null, () => runSyncInScope(opts));
}

async function runSyncInScope(opts: {
  orgId: string;
  sourceId: number;
  /**
   * Incremental sync: ask the source only for documents changed since the last
   * run, and never delete anything (an incremental listing is not a full
   * picture of what the source holds).
   */
  incremental?: boolean;
  onProgress?: (event: { kind: 'fetched' | 'skipped' | 'error'; uri?: string; message?: string }) => void;
}): Promise<SyncResult> {
  const [row] = await db
    .select()
    .from(knowledgeSourceSchema)
    .where(eq(knowledgeSourceSchema.id, opts.sourceId))
    .limit(1);
  if (!row || row.orgId !== opts.orgId) {
    throw new Error(`source ${opts.sourceId} not found for org ${opts.orgId}`);
  }
  const config = row.configJson as Record<string, unknown> & { _connector?: string };
  const connectorSlug = config._connector;
  if (!connectorSlug) {
    throw new Error(`source ${opts.sourceId} has no _connector hint in config_json`);
  }
  const connector = getConnector(connectorSlug);
  if (!connector) {
    throw new Error(`source ${opts.sourceId} references unknown connector: ${connectorSlug}`);
  }
  // Resolved here, beside the connector and before anything is claimed: see
  // `resolveProcessor`. A source that declares none pays for one lookup.
  const processor = resolveProcessor(opts.sourceId, config);

  // Resolve decrypted credentials from the vault so token/OAuth connectors can
  // authenticate. Two shapes of answer, and this row says which:
  //
  //   - `api_token_id` set — the stored workspace credential this connector
  //     names. Per connector row, so a Strapi against staging and one against
  //     production each authenticate with their own key.
  //   - otherwise — the OAuth grant on the org's install of this connector
  //     (config._connector), which one grant serves for every source row of
  //     that kind: one HubSpot grant covers deals, contacts and companies.
  //
  // Undefined for connectors that need no credential (e.g. `web`).
  //
  // Before `beginSync`, deliberately. A credential that has been revoked or
  // has expired throws here, and claiming the checkpoint first would leave a
  // run marked `running` that nothing ever finishes — a spinner on the
  // connectors page with no failure behind it. Failing before any run is
  // claimed also keeps a broken credential out of the sync history, where it
  // would read as an attempt that went wrong rather than one that never
  // started.
  const credentials = await getCredentialsForConnector({
    orgId: opts.orgId,
    connectorSlug,
    apiTokenId: row.apiTokenId,
  });

  const { since, cursor } = await beginSync(opts.sourceId, opts.orgId, !!opts.incremental);
  const cutoff = new Date();
  const result: SyncResult = {
    sourceId: opts.sourceId,
    created: 0,
    updated: 0,
    unchanged: 0,
    metadataRefreshed: 0,
    tombstoned: 0,
    errors: 0,
    firstError: null,
    firstProcessorError: null,
  };
  /**
   * What the processor side of this run did, as stored on the checkpoint row.
   *
   * Numbers and flat keys only: `source_sync_checkpoint.counts` is typed
   * `Record<string, number>` and `finishSync` does not compile against anything
   * else. A processor's own counters are prefixed `extract.` so they can never
   * collide with the six the sync itself reports, and the object stays empty
   * for a source that declares no processor, whose checkpoint then reads
   * exactly as it did before any of this existed.
   */
  const processorCounts: Record<string, number> = processor ? { processorErrors: 0, capHits: 0 } : {};
  /**
   * Add to one of those counters, creating it at zero.
   * @param key - Counter name, already namespaced by the caller.
   * @param by - How much to add.
   */
  const bumpProcessorCount = (key: string, by = 1): void => {
    processorCounts[key] = (processorCounts[key] ?? 0) + by;
  };
  // What the run read and did not keep, with the rule that said so. Only a
  // skip that names what it dropped (`uri`) is one: the connector's and the
  // ingest's run-level remarks ("nothing was deleted", "the watermark was left
  // where it was") also arrive as `skipped` events, and counting those as items
  // would make a run that kept everything say it skipped two things.
  const skippedEntries: RecordedSkip[] = [];
  let skippedCount = 0;
  const recordSkip = (message: string, uri: string): void => {
    skippedCount += 1;
    if (skippedEntries.length < RECORDED_SKIP_LIMIT) {
      skippedEntries.push({ uri, message, at: new Date().toISOString() });
    }
  };

  /** What this run managed to do, as stored on the checkpoint row. */
  const countsForCheckpoint = () => ({
    created: result.created,
    updated: result.updated,
    unchanged: result.unchanged,
    metadataRefreshed: result.metadataRefreshed,
    tombstoned: result.tombstoned,
    errors: result.errors,
    // Everything the run read and did not keep, by rule. The checkpoint's
    // `skipped` list is a capped sample of these; this is the whole number.
    skipped: skippedCount,
    ...processorCounts,
  });

  /**
   * Tell the caller what's happening, without letting it break the sync.
   *
   * These are progress notifications, so whoever is listening matters far less
   * than the work itself — a listener writing to a browser connection that has
   * since closed should not throw away minutes of syncing. Swallowing is
   * deliberate: the alternatives are failing a nearly-finished sync, or leaving
   * a rejected promise nobody handles, which crashes the process.
   * @param event - What just happened.
   * @param event.kind
   * @param event.uri
   * @param event.message
   */
  // What went wrong without stopping the run, persisted to the checkpoint at
  // the end so the source detail page can name it. Kept in two buckets so the
  // caps apply per scope — see FailureScope.
  const connectorFailures: RecordedFailure[] = [];
  const documentFailures: RecordedFailure[] = [];
  const processorFailures: RecordedFailure[] = [];
  const failureBuckets: Record<FailureScope, { entries: RecordedFailure[]; limit: number }> = {
    connector: { entries: connectorFailures, limit: RECORDED_CONNECTOR_FAILURE_LIMIT },
    document: { entries: documentFailures, limit: RECORDED_DOCUMENT_FAILURE_LIMIT },
    processor: { entries: processorFailures, limit: RECORDED_PROCESSOR_FAILURE_LIMIT },
  };

  /**
   * Keep one failure the run survived, up to its scope's cap.
   * @param scope - Which layer reported it.
   * @param message - What went wrong, in the reporter's own words.
   * @param uri - What it was working on, when the reporter knew.
   */
  const recordFailure = (scope: FailureScope, message: string, uri?: string): void => {
    const bucket = failureBuckets[scope];
    if (bucket.entries.length < bucket.limit) {
      bucket.entries.push({ scope, uri, message, at: new Date().toISOString() });
    }
  };

  /** Connector failures first: they are the ones a reader cannot reconstruct. */
  const failuresForCheckpoint = (): RecordedFailure[] => [
    ...connectorFailures,
    ...documentFailures,
    ...processorFailures,
  ];

  const reportProgress = (event: {
    kind: 'fetched' | 'skipped' | 'error';
    uri?: string;
    message?: string;
  }, scope: FailureScope = 'document'): void => {
    // Every error the run survives funnels through here — the connector's own
    // (a collection it could not read) and ingestion's (a document that would
    // not save). Recording in this one place keeps the checkpoint's failure
    // list in step with `counts.errors` no matter which side reported it.
    if (event.kind === 'error') {
      recordFailure(scope, event.message ?? 'no message reported', event.uri);
    } else if (event.kind === 'skipped' && event.uri) {
      recordSkip(event.message ?? 'no reason reported', event.uri);
    }
    try {
      opts.onProgress?.(event);
    } catch (error) {
      // The listener is broken; the sync is not. Log it so a broken listener
      // is still findable, rather than disappearing.
      log('warn', 'sync progress listener threw', {
        sourceId: opts.sourceId,
        orgId: opts.orgId,
        eventKind: event.kind,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /**
   * One budget for the whole run, shared by every processor invocation in it.
   *
   * Per sync, not per document, because up to `MAX_CONCURRENT_INGESTS`
   * documents are in flight at once: a per-document allowance would be eight
   * times what it reads. A spent cap is never an error, the run carries on
   * having done less.
   */
  const capsRecorded = new Set<string>();
  const processorBudget: SyncBudget | undefined = processor
    ? createSyncBudget({
        limits: processor.limits,
        onCapHit: (cap) => {
          bumpProcessorCount('capHits');
          reportProgress({ kind: 'skipped', message: `the sync's ${cap} budget is spent, so the processor did less` });
          // The count says how often, one failure says which: the same
          // sentence forty times would crowd out everything else on the row.
          if (!capsRecorded.has(cap)) {
            capsRecorded.add(cap);
            recordFailure('processor', `the sync's ${cap} budget is spent, so work was skipped`);
          }
        },
      })
    : undefined;
  /** Shared across every processor invocation in this run, see ProcessorSyncContext. */
  const processorSyncContext: ProcessorSyncContext = { cache: new Map() };

  /**
   * Run this source's processor over one document that was just ingested.
   *
   * Never rejects, whatever the processor does. The whole body is one
   * try/catch because this is chained onto the ingest promise: a rejection
   * here would be counted as an ingest failure, which decides whether the
   * document survives tombstoning and whether the watermark moves. A
   * processor is downstream of all of that and must not be able to reach it.
   * @param outcome - What ingesting the document did.
   * @param doc - The document, as the connector yielded it.
   */
  const runProcessorForDocument = async (outcome: IngestResult, doc: IngestDoc): Promise<void> => {
    if (!processor || !processorBudget) {
      return;
    }
    const retrying = outcome.status === 'unchanged'
      && outcome.processorDue
      && outcome.processorAttempts < MAX_PROCESSOR_ATTEMPTS;
    const revisiting = outcome.status === 'unchanged' && outcome.revisitDue === true;
    const mark = async (step: ProcessorRunMark): Promise<void> => {
      let attempts: number;
      try {
        attempts = await markProcessorRun(outcome.documentId, step);
      } catch (markError) {
        log('warn', 'could not record the document processor run', {
          sourceId: opts.sourceId,
          orgId: opts.orgId,
          externalId: doc.externalId,
          error: markError instanceof Error ? markError.message : String(markError),
        });
        return;
      }
      if (step.kind === 'failed' && attempts === MAX_PROCESSOR_ATTEMPTS) {
        bumpProcessorCount('processorRetriesExhausted');
      }
    };
    try {
      if (!processor.runsOn.has(outcome.status) && !retrying && !revisiting) {
        return;
      }
      if (!outcome.documentId) {
        // Nothing to hang the work off. A real ingest always returns an id;
        // a stubbed one in a test harness may not, and that is a skip rather
        // than something to crash over.
        return;
      }
      if (processorBudget.outOfTime()) {
        await mark({ kind: 'deferred', error: 'the sync ran out of time before this document', claimed: false });
        return;
      }
      if (!processor.runsOn.has(outcome.status)) {
        bumpProcessorCount(retrying ? 'processorRetries' : 'processorRevisits');
      }
      await mark({ kind: 'started' });
      const { run } = await processor.load();
      const budgetMs = processorTimeoutMs(processor.documentTimeoutMs);
      const timeout = AbortSignal.timeout(budgetMs);
      const abandoned = new Promise<never>((_resolve, reject) => {
        timeout.addEventListener(
          'abort',
          () => reject(new Error(`the processor did not finish within ${budgetMs}ms`)),
          { once: true },
        );
      });
      const running = run({
        orgId: opts.orgId,
        sourceId: opts.sourceId,
        sourceSlug: row.slug,
        document: doc,
        outcome,
        config: processor.config,
        budget: processorBudget,
        syncContext: processorSyncContext,
        signal: timeout,
        onProgress: event => reportProgress(event),
      });
      // Whichever side loses the race still settles later. Without this, an
      // abandoned processor's rejection would be unhandled, which takes the
      // whole process down rather than one document.
      running.catch(() => {});
      const processed = await Promise.race([running, abandoned]);
      bumpProcessorCount('extract.documents');
      bumpProcessorCount('extract.produced', processed.produced);
      bumpProcessorCount('extract.skipped', processed.skipped);
      for (const [key, value] of Object.entries(processed.counts ?? {})) {
        // Numbers only, the column cannot hold anything else.
        if (Number.isFinite(value)) {
          bumpProcessorCount(`extract.${key}`, value);
        }
      }
      if (!processed.retry) {
        const revisitAt = processed.revisitAt instanceof Date && Number.isFinite(processed.revisitAt.getTime()) ? processed.revisitAt : undefined;
        await mark({ kind: 'finished', contentHash: outcome.contentHash, ...(revisitAt ? { revisitAt } : {}) });
      } else if (processed.retry.countsAsTry) {
        await mark({ kind: 'failed', error: processed.retry.reason });
      } else {
        await mark({ kind: 'deferred', error: processed.retry.reason, claimed: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await mark({ kind: 'failed', error: message });
      bumpProcessorCount('processorErrors');
      result.firstProcessorError ??= message;
      recordFailure('processor', message, doc.externalId);
      log('warn', 'document processor failed', {
        sourceId: opts.sourceId,
        orgId: opts.orgId,
        processor: processor.slug,
        externalId: doc.externalId,
        error: message,
      });
    }
  };

  const activeIngests = new Set<Promise<void>>();

  // Document ids already handled in this run.
  //
  // A connector can yield the same document twice — a URL listed twice in the
  // source config, or a paginated API whose pages overlap by one item. Each
  // document only needs ingesting once per run, and doing it twice at the same
  // time actively breaks: `ingestDocument` checks whether the document already
  // exists before it spends time embedding, so both copies would find nothing,
  // both would insert, and the second would fail on the unique index.
  const handledExternalIds = new Set<string>();

  // Documents the source gave us that we then failed to save.
  //
  // These must survive the delete step at the end. The source still has them —
  // we just couldn't turn them into something searchable, usually because
  // OpenAI rate-limited us. Deleting them would take a document the customer
  // can plainly see in Drive and make it unfindable in search.
  const seenButNotSavedExternalIds = new Set<string>();

  // Errors the connector hit while listing or fetching, as opposed to errors
  // from saving a document. Any of these means we did not get a full picture of
  // what the source holds, so we must not delete anything on the strength of it.
  let connectorFailureCount = 0;

  // The first budget refusal a document hit, if any.
  //
  // Every other document failure is counted and stepped over — one malformed
  // file must not stop a sync. A hard spend cap is the opposite: the next
  // document would be refused for the same reason, and the one after that, so
  // carrying on only burns through the connector's pages producing a run that
  // is one long error list. Recorded here and re-thrown from the loop below,
  // which stops the run through the ordinary failure path: in-flight documents
  // finish, the checkpoint records `failed` with this message, and the
  // watermark stays put so a re-run after the cap is raised picks up where this
  // one stopped.
  let budgetRefusal: Error | null = null;

  /**
   * Start ingesting one document, and keep track of it until it finishes.
   *
   * A document that fails is counted in `result.errors` and otherwise
   * ignored, so one bad document never stops the rest of the sync.
   * @param doc - A document yielded by the connector.
   */
  let lastSupersedeCheck = Date.now();
  /**
   * Throw if this source's settings changed since the run started.
   *
   * Time-boxed rather than per-document: one indexed read every couple of
   * seconds, which is nothing beside the embedding call each document makes.
   */
  const stopIfSuperseded = async (): Promise<void> => {
    if (Date.now() - lastSupersedeCheck < SUPERSEDE_CHECK_INTERVAL_MS) {
      return;
    }
    lastSupersedeCheck = Date.now();
    const [checkpoint] = await db
      .select({ status: sourceSyncCheckpointSchema.status })
      .from(sourceSyncCheckpointSchema)
      .where(eq(sourceSyncCheckpointSchema.sourceId, opts.sourceId))
      .limit(1);
    // No checkpoint means the source itself was deleted under the run (Delete
    // on the Connectors page, Undo in chat), taking its checkpoint with it.
    // Carrying on would embed every remaining document only for each insert
    // to fail against a source that is gone.
    if (!checkpoint || checkpoint.status !== 'running') {
      throw new SyncSupersededError(opts.sourceId);
    }
  };

  const beginIngesting = (doc: IngestDoc): void => {
    const ingesting = ingestDocument(
      { orgId: opts.orgId, sourceId: opts.sourceId, sourceSlug: row.slug },
      doc,
    )
      .then((outcome) => {
        // No locking needed around these counters: JavaScript runs one piece
        // of code at a time, so two documents can never land on `+= 1` at once.
        if (outcome.status === 'created') {
          result.created += 1;
        } else if (outcome.status === 'updated') {
          result.updated += 1;
        } else {
          result.unchanged += 1;
          // Content identical but metadata rewritten — the shape a connector
          // field-widening backfill takes. Counted separately so such a run
          // is visible rather than reading as "nothing happened".
          if (outcome.metadataRefreshed) {
            result.metadataRefreshed += 1;
          }
        }
        // Downstream of a saved document, and only for the outcomes the
        // processor asked for. Chained rather than awaited separately so the
        // document is not considered finished until its processor is: the
        // drain before tombstoning, and the one in the failure path, then
        // cover processor work too.
        return runProcessorForDocument(outcome, doc);
      })
      .catch((error) => {
        result.errors += 1;
        seenButNotSavedExternalIds.add(doc.externalId);
        result.firstError ??= error instanceof Error ? error.message : String(error);
        if (error instanceof BudgetExceededError) {
          budgetRefusal ??= error;
        }
        // The counter alone loses the reason. Log it — a run full of rate-limit
        // failures and a run full of malformed documents need different fixes.
        log('warn', 'could not save a document during sync', {
          sourceId: opts.sourceId,
          orgId: opts.orgId,
          externalId: doc.externalId,
          error: error instanceof Error ? error.message : String(error),
        });
        reportProgress({
          kind: 'error',
          uri: doc.externalId,
          message: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        activeIngests.delete(ingesting);
      });
    activeIngests.add(ingesting);
  };

  try {
    for await (const doc of connector.sync({
      sourceId: opts.sourceId,
      orgId: opts.orgId,
      config,
      credentials,
      since,
      cursor,
      politeness: crawlPoliteness(),
      onProgress: (e) => {
        // Errors the connector reports while fetching, counted alongside the
        // ones ingestion reports. Both end up in the same total.
        if (e.kind === 'error') {
          result.errors += 1;
          connectorFailureCount += 1;
          result.firstError ??= e.message ?? 'the connector reported a failure';
          reportProgress(e, 'connector');
          return;
        }
        reportProgress(e);
      },
    })) {
      // An edit to this source stops the run here rather than letting it write
      // documents the new settings no longer ask for.
      await stopIfSuperseded();
      // A spend cap refused a document. Stop the run rather than asking the
      // connector for another page that would be refused the same way.
      if (budgetRefusal) {
        throw budgetRefusal;
      }
      if (handledExternalIds.has(doc.externalId)) {
        // Already ingested this document in this run — see handledExternalIds.
        reportProgress({
          kind: 'skipped',
          uri: doc.externalId,
          message: 'the connector yielded this document more than once',
        });
        continue;
      }
      handledExternalIds.add(doc.externalId);
      beginIngesting(doc);
      if (activeIngests.size >= MAX_CONCURRENT_INGESTS) {
        // Full. Wait for whichever document finishes first, which frees up a
        // slot for the next one. Not waiting for this document in particular.
        await Promise.race(activeIngests);
      }
    }
    // Wait for the documents that are still being ingested.
    //
    // The delete step below removes any document this run didn't see. A
    // document still being saved hasn't been marked as seen yet, so without
    // this wait it would get deleted and then written straight back — and in
    // between, search couldn't find it.
    //
    // allSettled, not all: `all` stops waiting the moment one document fails.
    // We want to wait for all of them either way.
    await Promise.allSettled(activeIngests);

    // Nothing saved and something failed: fail the run rather than reporting a
    // success with zero documents. Thrown here, before the steps below, so the
    // watermark stays put and nothing gets deleted on the strength of a run
    // that read nothing. Note the ordering — a source that is genuinely empty
    // has no errors, so it still completes.
    const savedSomething = result.created + result.updated + result.unchanged > 0;
    if (result.errors > 0 && !savedSomething) {
      throw new SyncSavedNothingError(result.errors, result.firstError ?? 'no reason was reported');
    }

    // Delete the documents the source no longer has.
    //
    // Only a full run can do this. An incremental run asks the source for
    // recent changes only, so almost nothing comes back and deleting on that
    // basis would wipe out the whole source.
    //
    // Even on a full run, only delete when we're confident we saw the real
    // contents of the source. Deleting is not recoverable from the customer's
    // point of view: the document stays in their Drive but disappears from
    // search, and nothing tells them. So when anything went wrong while
    // listing or fetching, leave everything alone. A document that lingers a
    // few hours too long is a far smaller problem than one that vanishes.
    //
    // A connector whose vendor only ever lists a recent window
    // (`windowedListing`: Google Play's last week of reviews) never deletes:
    // its full run is no evidence that anything older is gone.
    if (!opts.incremental && !connector.windowedListing) {
      const listingLookedComplete = handledExternalIds.size > 0 && connectorFailureCount === 0;
      if (listingLookedComplete) {
        const { deleted } = await deleteDocumentsGoneFromSource(
          { orgId: opts.orgId, sourceId: opts.sourceId, sourceSlug: row.slug },
          cutoff,
          seenButNotSavedExternalIds,
        );
        result.tombstoned = deleted;
      } else {
        reportProgress({
          kind: 'skipped',
          message: handledExternalIds.size === 0
            ? 'the source returned no documents, so nothing was deleted'
            : `the source reported ${connectorFailureCount} failure(s), so nothing was deleted`,
        });
      }
    }
    await markSourceSynced(opts.sourceId);
    // Only move the incremental watermark when the whole source was read.
    //
    // The watermark is one marker for the source, and advancing it asserts
    // "everything up to here has been seen". A connector that lost a slice and
    // carried on has not earned that claim: anything changed in this window
    // inside the failed slice would fall behind the new watermark and never be
    // requested again, because the next incremental run only asks for what is
    // newer. Holding the old watermark costs a re-walk; advancing it loses
    // those documents until a full reconcile.
    //
    // Same condition that guards deletion above, for the same reason: a slice
    // we could not read is a slice we know nothing about.
    const wholeSourceWasRead = connectorFailureCount === 0;
    if (!wholeSourceWasRead) {
      reportProgress({
        kind: 'skipped',
        message: `the source reported ${connectorFailureCount} failure(s), so the incremental watermark was left where it was`,
      });
    }
    await finishSync(opts.sourceId, opts.orgId, {
      status: 'completed',
      counts: countsForCheckpoint(),
      watermark: wholeSourceWasRead ? cutoff : undefined,
      failures: failuresForCheckpoint(),
      skipped: skippedEntries,
    });
    await announceSyncCompleted(opts.orgId, {
      sourceId: opts.sourceId,
      sourceSlug: row.slug,
      connector: connectorSlug,
      incremental: !!opts.incremental,
      created: result.created,
      updated: result.updated,
      unchanged: result.unchanged,
      tombstoned: result.tombstoned,
      errors: result.errors,
      completedAt: cutoff.toISOString(),
    });
    // A fresh HubSpot contacts mirror is when a reply or a booked meeting
    // becomes visible. The watch is lazy-imported and never fails the sync,
    // like the announcement above (ticket 055).
    if (connectorSlug === 'hubspot' && ((config.objectType as string | undefined) ?? 'contacts') === 'contacts') {
      const { refreshInstalledCrm } = await import('@/services/crm/jobs');
      await refreshInstalledCrm(opts.orgId).catch(() => log('error', 'CRM refresh could not be queued; resume it from GTM home', { orgId: opts.orgId }));
      const { watchForHandoffTriggers } = await import('@/services/HandoffTriggerService');
      await watchForHandoffTriggers(opts.orgId, log);
      // Enrollments sent through an inbox connected under another HubSpot
      // user leave that user owning the sequence's tasks; hand them back.
      const { handBackRelayedOwnership } = await import('@/services/personalization/relayOwnership');
      await handBackRelayedOwnership(opts.orgId).catch((error: unknown) => log('error', 'contacts synced but the relay ownership hand-back failed', { orgId: opts.orgId, error: error instanceof Error ? error.message : String(error) }));
    }
    // The projects grow from what just landed: a recording or thread that
    // clearly belongs to a room is filed with its score (undoable on the
    // room), a deal that reached Proposal stage gets its room. Same
    // never-fail-the-sync rule; `VOCION_DATA_ROOM_AUTOFILE=0` switches it off.
    // …and only for a workspace that turned the data-rooms plugin on: with it
    // off there is no room to grow and no page to show the filing.
    const { pluginEnabled } = await import('@/services/PluginService');
    if (process.env.VOCION_DATA_ROOM_AUTOFILE !== '0' && await pluginEnabled(opts.orgId, 'data-rooms').catch(() => false)) {
      try {
        const { collectAfterSync } = await import('@/services/dataRooms/collector');
        await collectAfterSync(opts.orgId, {
          sourceId: opts.sourceId,
          sourceSlug: row.slug,
          connector: connectorSlug,
          incremental: !!opts.incremental,
          created: result.created,
          updated: result.updated,
          unchanged: result.unchanged,
          tombstoned: result.tombstoned,
          errors: result.errors,
          completedAt: cutoff.toISOString(),
        });
      } catch (err) {
        log('error', 'project collection failed after the sync', { sourceId: opts.sourceId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    // A meeting source's settled captures are announced once each
    // (`meeting.transcript_ready`), after the collector so a capture it filed
    // is already in its room. Metadata only, deduped per document, and it
    // never fails the sync (`services/meetings/captures.ts`).
    if (connectorSlug === 'zoom' || connectorSlug === 'granola') {
      const { announceMeetingCaptures } = await import('@/services/meetings/captures');
      await announceMeetingCaptures(opts.orgId, opts.sourceId);
    }
    return result;
  } catch (err) {
    // Wait here too, for the same reason.
    //
    // The connector can fail partway through — an expired token, a 500 from
    // the upstream API. That jumps straight to this block, skipping the wait
    // above. Without this, documents would carry on writing to the database
    // after the sync has been marked failed and the request has ended.
    await Promise.allSettled(activeIngests);
    // The checkpoint already says why this run stopped, and the replacement run
    // may have claimed the row by now — writing `failed` over that would blame
    // the edit for a failure and hide the run that is actually going.
    if (err instanceof SyncSupersededError) {
      log('warn', 'sync stopped because the source changed', {
        sourceId: opts.sourceId,
        orgId: opts.orgId,
        connectorSlug,
        counts: countsForCheckpoint(),
      });
      throw err;
    }
    log('error', 'sync failed', {
      sourceId: opts.sourceId,
      orgId: opts.orgId,
      connectorSlug,
      counts: countsForCheckpoint(),
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    // Record what did get through before the failure. runSync throws from
    // here, so these counts never reach the caller — the checkpoint row is
    // the only place you can see that, say, 1,200 documents were ingested
    // before the connector's token expired.
    await finishSync(opts.sourceId, opts.orgId, {
      status: 'failed',
      counts: countsForCheckpoint(),
      error: err instanceof Error ? err.message : String(err),
      failures: failuresForCheckpoint(),
      skipped: skippedEntries,
    });
    throw err;
  }
}

export async function listSources(orgId: string): Promise<Array<{
  id: number;
  slug: string;
  kind: string | null;
  config: Record<string, unknown>;
  lastSyncedAt: Date | null;
  enabled: string;
  createdAt: Date;
  /** The Project the connection belongs to, or null for the whole workspace (`connectionScope.ts`). */
  projectId: number | null;
}>> {
  const rows = await db
    .select({
      id: knowledgeSourceSchema.id,
      slug: knowledgeSourceSchema.slug,
      kind: knowledgeSourceSchema.kind,
      configJson: knowledgeSourceSchema.configJson,
      lastSyncedAt: knowledgeSourceSchema.lastSyncedAt,
      enabled: knowledgeSourceSchema.enabled,
      createdAt: knowledgeSourceSchema.createdAt,
      dataRoomId: knowledgeSourceSchema.dataRoomId,
    })
    .from(knowledgeSourceSchema)
    .where(eq(knowledgeSourceSchema.orgId, orgId));
  return rows.map(r => ({
    id: r.id,
    slug: r.slug,
    kind: (r.configJson as Record<string, unknown>)?._connector as string ?? r.kind,
    config: r.configJson,
    lastSyncedAt: r.lastSyncedAt,
    enabled: r.enabled,
    createdAt: r.createdAt,
    projectId: r.dataRoomId ?? null,
  }));
}

/**
 * Most-recent documents across the org's corpus — the Search page's default
 * result set (browse-before-you-search). Optional per-source filter; each row
 * carries the first chunk's opening text as a blurb.
 * @param orgId
 * @param opts
 * @param opts.sourceSlug
 * @param opts.limit
 * @param opts.allowedSourceSlugs
 */
export async function listRecentDocuments(
  orgId: string,
  opts: { sourceSlug?: string; limit?: number; allowedSourceSlugs?: string[] } = {},
): Promise<Array<{ id: number; title: string | null; uri: string | null; sourceSlug: string; updatedAt: Date | null; blurb: string | null }>> {
  const limit = Math.min(opts.limit ?? 25, 100);
  const rows = await db
    .select({
      id: knowledgeDocumentSchema.id,
      title: knowledgeDocumentSchema.title,
      uri: knowledgeDocumentSchema.uri,
      sourceSlug: knowledgeSourceSchema.slug,
      lastModifiedAt: knowledgeDocumentSchema.lastModifiedAt,
      ingestedAt: knowledgeDocumentSchema.ingestedAt,
    })
    .from(knowledgeDocumentSchema)
    .innerJoin(knowledgeSourceSchema, eq(knowledgeDocumentSchema.sourceId, knowledgeSourceSchema.id))
    .where(and(
      eq(knowledgeDocumentSchema.orgId, orgId),
      opts.sourceSlug ? eq(knowledgeSourceSchema.slug, opts.sourceSlug) : undefined,
      // Per-user connection ACL — restricted sources drop out of browse too.
      opts.allowedSourceSlugs ? inArray(knowledgeSourceSchema.slug, opts.allowedSourceSlugs) : undefined,
    ))
    .orderBy(sql`coalesce(${knowledgeDocumentSchema.lastModifiedAt}, ${knowledgeDocumentSchema.ingestedAt}) desc`)
    .limit(limit);
  if (rows.length === 0) {
    return [];
  }
  // First-chunk blurbs in one query (content lives on chunks, not documents).
  const ids = rows.map(r => r.id);
  const chunks = await db.execute(sql`
    select document_id, left(content, 220) as blurb
    from knowledge_chunk
    where document_id in (${sql.join(ids.map(i => sql`${i}`), sql`, `)}) and chunk_idx = 0
  `);
  const blurbs = new Map<number, string>();
  for (const c of ((chunks as unknown as { rows?: Array<{ document_id: number; blurb: string }> }).rows ?? (chunks as unknown as Array<{ document_id: number; blurb: string }>))) {
    blurbs.set(Number(c.document_id), c.blurb);
  }
  return rows.map(r => ({
    id: r.id,
    title: r.title,
    uri: r.uri,
    sourceSlug: r.sourceSlug,
    updatedAt: r.lastModifiedAt ?? r.ingestedAt,
    blurb: blurbs.get(r.id) ?? null,
  }));
}

export type KnowledgeDocumentDetail = {
  id: number;
  title: string | null;
  uri: string | null;
  externalId: string;
  sourceSlug: string;
  sourceKind: string | null;
  metadata: Record<string, unknown>;
  lastModifiedAt: Date | null;
  ingestedAt: Date;
  /** The document's chunks in order, joined — the full ingested text. */
  content: string;
  chunkCount: number;
};

/**
 * One ingested document with its full text, for the Search detail page.
 * Content lives on chunks, so the text is the chunks in order; that IS what
 * retrieval reads, which is the honest thing to show (manifesto #12).
 * Returns null when the document is not this org's, or when the person's
 * connection ACL does not reach its source.
 * @param orgId
 * @param id - `knowledge_document.id`.
 * @param opts
 * @param opts.allowedSourceSlugs - Per-user connection ACL; omit for no restriction.
 */
export async function getDocument(
  orgId: string,
  id: number,
  opts: { allowedSourceSlugs?: string[] } = {},
): Promise<KnowledgeDocumentDetail | null> {
  const rows = await db
    .select({
      id: knowledgeDocumentSchema.id,
      title: knowledgeDocumentSchema.title,
      uri: knowledgeDocumentSchema.uri,
      externalId: knowledgeDocumentSchema.externalId,
      metadata: knowledgeDocumentSchema.metadata,
      lastModifiedAt: knowledgeDocumentSchema.lastModifiedAt,
      ingestedAt: knowledgeDocumentSchema.ingestedAt,
      sourceSlug: knowledgeSourceSchema.slug,
      sourceKind: knowledgeSourceSchema.kind,
    })
    .from(knowledgeDocumentSchema)
    .innerJoin(knowledgeSourceSchema, eq(knowledgeDocumentSchema.sourceId, knowledgeSourceSchema.id))
    .where(and(
      eq(knowledgeDocumentSchema.id, id),
      eq(knowledgeDocumentSchema.orgId, orgId),
      opts.allowedSourceSlugs ? inArray(knowledgeSourceSchema.slug, opts.allowedSourceSlugs) : undefined,
    ))
    .limit(1);
  const doc = rows[0];
  if (!doc) {
    return null;
  }
  const chunks = await db
    .select({ content: knowledgeChunkSchema.content })
    .from(knowledgeChunkSchema)
    .where(and(eq(knowledgeChunkSchema.documentId, id), eq(knowledgeChunkSchema.orgId, orgId)))
    .orderBy(knowledgeChunkSchema.chunkIdx);
  return {
    ...doc,
    content: chunks.map(c => c.content).join('\n\n'),
    chunkCount: chunks.length,
  };
}

/**
 * Ingested-document count per source for an org — powers the Sources UI's
 * "N documents" so you can see what each connector actually pulled.
 * @param orgId
 */
export async function documentCountsForOrg(orgId: string): Promise<Record<number, number>> {
  const rows = await db
    .select({ sourceId: knowledgeDocumentSchema.sourceId, count: sql<number>`count(*)::int` })
    .from(knowledgeDocumentSchema)
    .where(eq(knowledgeDocumentSchema.orgId, orgId))
    .groupBy(knowledgeDocumentSchema.sourceId);
  const map: Record<number, number> = {};
  for (const r of rows) {
    map[r.sourceId] = Number(r.count);
  }
  return map;
}

/**
 * Chunks per source — the size a connector actually occupies in retrieval,
 * which a document count alone does not say (one PDF can be 400 chunks).
 * @param orgId - Org whose sources to count for.
 */
export async function chunkCountsForOrg(orgId: string): Promise<Record<number, number>> {
  const rows = await db
    .select({ sourceId: knowledgeDocumentSchema.sourceId, count: sql<number>`count(${knowledgeChunkSchema.id})::int` })
    .from(knowledgeChunkSchema)
    .innerJoin(knowledgeDocumentSchema, eq(knowledgeChunkSchema.documentId, knowledgeDocumentSchema.id))
    .where(eq(knowledgeDocumentSchema.orgId, orgId))
    .groupBy(knowledgeDocumentSchema.sourceId);
  const map: Record<number, number> = {};
  for (const r of rows) {
    map[r.sourceId] = Number(r.count);
  }
  return map;
}

/** What the last (or current) sync run of one source is doing, for the UI. */
export type SourceSyncState = {
  /**
   * `running` while a run holds the source, `completed` / `failed` afterwards,
   * `superseded` for a run stopped because the source's settings changed, and
   * `abandoned` for a run still marked running past the takeover window — its
   * process died, so the UI must not show it as busy for ever.
   */
  status: 'running' | 'completed' | 'failed' | 'superseded' | 'abandoned';
  startedAt: Date;
  completedAt: Date | null;
  /** The fatal error that ended a failed run. */
  error: string | null;
  /** What the run managed to do: created / updated / unchanged / tombstoned / errors. */
  counts: Record<string, number>;
  /**
   * The stored incremental watermark: the cutoff the next incremental run will
   * fetch from, advanced by the last run that completed. Null for a source that
   * has never stored one. Reported so a caller reading this over the API can
   * tell "nothing changed upstream since this point" apart from "the run looked
   * at nothing", which the counts alone cannot say.
   */
  since: Date | null;
  /**
   * The non-fatal failures the run carried on past, capped per scope when
   * written. `errors` in `counts` is the true total; this is the readable
   * record of what was skipped and why, including `processor`-scope failures
   * that never touched the ingest counters.
   */
  failures: RecordedFailure[];
  /**
   * What the run read and did not keep, by rule, with the reason — a sample;
   * `counts.skipped` is the total. The card reads the first reason so a run
   * that kept nothing can say why on the row.
   */
  skipped: RecordedSkip[];
};

/**
 * The sync run per source, so the Sources page can show a run it did not start
 * itself. One row per source — a run updates the source's checkpoint rather
 * than adding another, and a unique index enforces it.
 *
 * Without this the page only knows about syncs from its own tab: a run started
 * in another tab, by the scheduler, or one still going after a page reload was
 * invisible, and the only sign of it was a 409 "already syncing" when the
 * operator pressed Sync now.
 * @param orgId - Org whose sources to report on.
 */
export async function latestSyncStateForOrg(orgId: string): Promise<Record<number, SourceSyncState>> {
  const rows = await db
    .select({
      sourceId: sourceSyncCheckpointSchema.sourceId,
      status: sourceSyncCheckpointSchema.status,
      startedAt: sourceSyncCheckpointSchema.startedAt,
      completedAt: sourceSyncCheckpointSchema.completedAt,
      error: sourceSyncCheckpointSchema.error,
      counts: sourceSyncCheckpointSchema.counts,
      since: sourceSyncCheckpointSchema.since,
      failures: sourceSyncCheckpointSchema.failures,
      skipped: sourceSyncCheckpointSchema.skipped,
    })
    .from(sourceSyncCheckpointSchema)
    .where(eq(sourceSyncCheckpointSchema.orgId, orgId));

  const takeoverCutoff = Date.now() - ABANDONED_SYNC_AFTER_MS;
  // One row per source: `source_sync_checkpoint_source_idx` is unique on
  // source_id, and each run updates that row rather than adding one. So there is
  // no "pick the newest" to do here.
  const latestPerSource: Record<number, SourceSyncState> = {};
  for (const row of rows) {
    // Same rule beginSync uses to take a stuck run over, so the page and the
    // service never disagree about whether a source is busy.
    const isStuck = row.status === 'running' && row.startedAt.getTime() < takeoverCutoff;
    latestPerSource[row.sourceId] = {
      status: isStuck ? 'abandoned' : (row.status as SourceSyncState['status']),
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      error: row.error,
      counts: row.counts,
      since: row.since,
      failures: row.failures ?? [],
      skipped: row.skipped ?? [],
    };
  }
  return latestPerSource;
}

/**
 * Fetch a single org-scoped source by id — used by the credentials route to
 * resolve the connector slug (`config._connector`) before storing a token.
 * @param orgId
 * @param sourceId
 */
export async function getSourceById(orgId: string, sourceId: number): Promise<
  { id: number; slug: string; kind: string | null; config: Record<string, unknown> } | null
> {
  const [row] = await db
    .select({
      id: knowledgeSourceSchema.id,
      slug: knowledgeSourceSchema.slug,
      kind: knowledgeSourceSchema.kind,
      configJson: knowledgeSourceSchema.configJson,
    })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.id, sourceId)))
    .limit(1);
  if (!row) {
    return null;
  }
  return { id: row.id, slug: row.slug, kind: row.kind, config: row.configJson ?? {} };
}

function generateSlug(kind: string, config: Record<string, unknown>): string {
  // Pick a stable, human-readable slug derived from the config when
  // we can — falls back to a kind-prefixed timestamp otherwise.
  const cfg = config as { urls?: string[]; crawl?: { startUrl?: string } };
  const seed = cfg.crawl?.startUrl ?? cfg.urls?.[0];
  if (seed) {
    try {
      const host = new URL(seed).hostname.replace(/\W+/g, '-');
      return `${kind}-${host}`.slice(0, 60);
    } catch (error) {
      // Not a parseable URL, so fall back to the timestamped name below. Worth
      // logging: it usually means the config holds something unexpected.
      log('warn', 'could not derive a source name from its config URL', {
        kind,
        seed,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return `${kind}-${Date.now()}`;
}
