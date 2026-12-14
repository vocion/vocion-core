/**
 * SourceConnector — the plugin shape every data source implements.
 *
 * Designed so the same interface works for OAuth services (Drive,
 * GitHub), API-key services (Notion, HubSpot), and zero-auth crawlers
 * (web URLs, public RSS). The runtime owns chunking + embedding +
 * dedup via IngestionService; connectors just emit document records.
 *
 * Sync is modeled as an async iterator so memory stays bounded for
 * sources that walk millions of files (Drive folders, S3 buckets).
 * The orchestrator (`SourceSyncService.runSync`) loops the iterator
 * and calls `ingestDocument` per yield, then `deleteDocumentsGoneFromSource` at
 * the end to prune deleted upstream rows.
 */

import type { z } from 'zod';
import type { FetchFailureDetail } from './fetchFailure';
import type { InspectInput } from './inspect';
import type { CrawlPoliteness } from './robots';
import type { BrandKey } from '@/libs/brands/catalog';
import type { IngestDoc } from '@/services/IngestionService';

export type SourceAuthKind = 'none' | 'apikey' | 'oauth';

/**
 * One step a connector reports while it syncs. `detail` is what a failed HTTP
 * fetch said about itself (status, allowlisted headers, title), set only on
 * such a failure; `message` already carries it as one line.
 *
 * `reader` is set only when the page was not read directly: the site refused
 * us (`blockedBy` says how) and the source's fallback reader read it instead,
 * at the `creditsUsed` it reported. It rides the `fetched` event, or the
 * `skipped` one when the page it read was then unusable (credits still spent).
 */
export type SourceProgressEvent = {
  kind: 'fetched' | 'skipped' | 'error';
  uri?: string;
  message?: string;
  detail?: FetchFailureDetail;
  reader?: 'firecrawl';
  blockedBy?: string;
  creditsUsed?: number;
};

export type SourceContext = {
  /** The knowledge_source row id this run is scoped to. */
  sourceId: number;
  orgId: string;
  /** Resolved per-connector config (parsed via `configSchema`). */
  config: Record<string, unknown>;
  /** Decrypted credential bag, when `authKind !== 'none'`. */
  credentials?: Record<string, unknown>;
  /**
   * Incremental watermark for a durable/resumable sync. When set, connectors
   * SHOULD fetch only documents changed at/after this time (via upstream
   * `modifiedTime`/etag), falling back to a full walk when unsupported.
   */
  since?: Date | null;
  /** Opaque resume position from the prior run's checkpoint (connector-defined). */
  cursor?: string | null;
  /**
   * Optional progress callback — connectors call this between yields
   *  so the UI can show "12 / 47 documents".
   */
  onProgress?: (event: SourceProgressEvent) => void;
  /**
   * How a connector that reads other people's websites paces itself and obeys
   * their robots.txt (`libs/sources/robots.ts`). The sync runner sets it on
   * every real run; without it a connector fetches unpaced.
   */
  politeness?: CrawlPoliteness;
};

/**
 * The shelves the Connectors page's catalog is sorted onto, in the order it
 * shows them. Named for what a person keeps there, never for a vendor.
 */
export const CONNECTOR_CATEGORIES = ['mail-calendar', 'docs-files', 'chat-meetings', 'sales-marketing', 'engineering', 'finance-people', 'data-analytics', 'other'] as const;
export type ConnectorCategory = (typeof CONNECTOR_CATEGORIES)[number];

/** What kind of value one CSV column holds, so a text cell can be coerced before validation. */
export type BulkImportColumnType = 'text' | 'number' | 'boolean' | 'list';

/**
 * One column of a connector's bulk-import CSV.
 *
 * `configPath` is a dotted path into the connector's config object, so
 * `crawl.maxPages` writes `{ crawl: { maxPages: 20 } }`. Connectors whose
 * config shape cannot be expressed as flat path assignments leave it off and
 * supply `buildConfig` instead.
 */
export type BulkImportColumn = {
  /** Header text in the template, e.g. `max_pages`. Lower snake case. */
  column: string;
  type: BulkImportColumnType;
  /** Whether a row with this cell empty is rejected. */
  required: boolean;
  /**
   * Dotted path into the config object this cell lands at.
   *
   * Also how a schema rejection is traced back to the column the operator
   * typed into. A connector with a `buildConfig` still declares it for that
   * reason — `buildConfig` decides what is written, `configPath` says where the
   * value ends up. Omitted only by a column that lands nowhere, such as a flag
   * choosing between two config shapes.
   */
  configPath?: string;
  /** The value written into the template's example row. */
  example: string;
};

/**
 * Opts a connector into CSV bulk import: one source per row, a downloadable
 * template, and a preview that validates every row before anything is written.
 *
 * The template, the cell coercion and the preview all read from this one
 * descriptor plus the connector's existing `configSchema`, so a connector
 * added later gets bulk import by declaring a descriptor and nothing else.
 */
export type BulkImportDescriptor = {
  /** Columns in template order. The `slug` column is prepended automatically. */
  columns: BulkImportColumn[];
  /**
   * The columns whose combined value identifies the source — used to name it
   * and to recognise a row that is already configured. All must be required
   * columns. Usually one (a URL, a channel id); more when a single column is
   * not enough on its own, as two Jira sources on the same site pulling
   * different projects are two different sources.
   *
   * The first column also seeds the generated slug.
   */
  identityColumns: string[];
  /**
   * Build one row's config when a flat column-to-path mapping cannot express
   * it (the web connector picks between a crawl and a single-URL fetch, say).
   * Receives the already-coerced cell values keyed by column name.
   */
  buildConfig?: (cells: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Read the identity parts back out of a stored config, so an import can tell
   * that a row is already configured. One entry per `identityColumns` entry.
   * Defaults to reading each identity column's `configPath`.
   */
  identityFromConfig?: (config: Record<string, unknown>) => string[] | null;
};

export type SourceConnector<TConfigSchema extends z.ZodTypeAny = z.ZodTypeAny> = {
  /** Stable slug — `web`, `google-drive`, `github`. */
  slug: string;
  /** Human label for the UI. */
  name: string;
  /** One-line description rendered on the "Add source" picker. */
  description: string;
  /** Lucide icon name for the picker tile. */
  icon: string;
  /**
   * The vendor's brand, a key in `libs/brands/catalog.ts`. The tile draws its
   * mark when the catalog has one and `icon` when it does not. Absent for a
   * connector that is not one vendor (web, files, a REST API).
   */
  brand?: BrandKey;
  /**
   * The shelf the Connectors page files it under (`CONNECTOR_CATEGORIES`).
   * Absent files it under Other.
   */
  category?: ConnectorCategory;
  authKind: SourceAuthKind;
  /**
   * Zod schema validating the config_json blob the user enters when
   * adding the source.
   *
   * The Add-Source form does not read this schema directly — a zod schema
   * carries no wording — so a connector added here also needs an entry in
   * `configFields.ts` saying how to ask for each setting. A test pairs the two
   * so neither can drift from the other.
   */
  configSchema: TConfigSchema;
  /**
   * Default cron for a periodic FULL sync (a reconcile pass). Incremental
   * syncs can never observe upstream deletions — a deleted record simply
   * stops matching `updated >=` — so connectors whose upstream can delete
   * records should set this; the full run re-yields everything in scope and
   * the tombstone pass prunes the rest. Workspaces override (or disable)
   * per source via the manifest's `reconcileSchedule`.
   */
  defaultReconcileCron?: string;
  /**
   * Opts this connector into CSV bulk import. Omitted = the connector is
   * added one at a time only, which is right for anything needing an
   * interactive verification step (Strapi) or existing once per org (Zoom).
   */
  bulkImport?: BulkImportDescriptor;
  /**
   * Yield each document the source currently exposes. Order doesn't
   * matter; idempotency is handled by IngestionService's content-hash
   * dedup. Throw to abort the whole sync (rolls back nothing — partial
   * progress is intentional so a 1000-doc sync that fails on doc 487
   * still keeps the first 486).
   *
   * A connector that fetches several independent slices (Strapi's
   * collections, say) may instead catch a slice's failure, report it via
   * `onProgress({ kind: 'error' })`, and carry on with the rest — losing
   * one slice should not cost the others. SourceSyncService counts those
   * reports into `result.errors`, records them on the checkpoint for the
   * UI, and — importantly — suppresses tombstoning for the whole run,
   * since a slice we could not read is not a slice whose documents we can
   * safely call deleted.
   */
  sync: (ctx: SourceContext) => AsyncIterable<IngestDoc>;
  /**
   * True for a connector that ingests nothing — Apollo is queried live at chat
   * time and mirrors nothing locally. Its `sync` still exists and yields no
   * documents, but the Sources page offers Test connection where a syncing
   * source offers Sync now: a Sync button that does nothing reads as a broken
   * source. Sync-less rows also take their connector slug verbatim, so the row
   * added by hand is the row a workspace manifest later adopts.
   */
  syncless?: boolean;
  /**
   * Look at the third party with candidate connection details, before any
   * source row or credential exists — what `POST /rpc/connectors/[slug]/inspect`
   * dispatches to. Persists nothing.
   *
   * Optional: a connector declaring none answers 501, and its Add-source dialog
   * falls back to its plain form. Throw `InspectInputError` for input the
   * connector cannot work with; the route answers 400 with the message.
   *
   * The return value is passed through verbatim, so a connector with a bespoke
   * renderer (Strapi's collection pick-list) keeps its own richer shape. Return
   * `ConnectorInspection` to get the generic checklist renderer.
   */
  inspect?: (input: InspectInput) => Promise<unknown>;
  /**
   * One line shown beside the Test connection button, BEFORE it is pressed.
   * For anything the test costs — Apollo's probe spends one credit on the
   * company-search check — so nobody spends it without being told.
   */
  inspectNote?: string;
  /**
   * What one synced document is, in the words a person counts it in, for the
   * first-sync preview ("Found 1,284 deals"). Optional: a connector without
   * one is counted in documents. Read from the source's config when the noun
   * depends on what it was set to sync.
   */
  recordNoun?: (config: Record<string, unknown>) => { one: string; other: string };
  /**
   * The OAuth scopes the third party must grant for `sync` to work, when the
   * connector knows them. The Connectors page lists them on the connected row
   * and marks the ones a failed run's error named as missing, so "scope
   * missing" is fixed from the page rather than from a support thread.
   */
  requiredScopes?: readonly string[];
};
