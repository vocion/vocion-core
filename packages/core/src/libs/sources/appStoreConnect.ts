/**
 * App Store Connect connector — the iOS apps of one team, through its API key.
 *
 * A source names the apps it reads (`bundleIds`: usually the app and its dev
 * build), all reached by the one key. A sync files each app's customer reviews as a document, with its
 * star rating, storefront and developer reply as filters
 * (`libs/retrieval/facets.ts`), so "one-star reviews with no reply" is one
 * query. The first run reads every review; later runs read the ones written
 * since, and a weekly full pass picks up replies written elsewhere and drops
 * reviews Apple removed. The rest of the account (releases, builds, crashes,
 * sales) is read live by the app store tools, through the same key
 * (`libs/appStoreConnect/client.ts`).
 *
 * Auth: the `app-store-connect` platform's issuer ID, key ID and `.p8` key.
 */

import type { ConnectorCheck, ConnectorInspection } from './inspect';
import type { SourceConnector, SourceContext } from './types';
import type { AscDeps, AscPage } from '@/libs/appStoreConnect/client';
import type { ReviewedApp } from '@/libs/appStores/reviews';
import type { IngestDoc } from '@/services/IngestionService';
import { z } from 'zod';
import { appStoreConnectCredentialsFrom, ascRequest, ascReviews, ascSalesDay, findAscApp, listAscApps } from '@/libs/appStoreConnect/client';
import { appIdsOf } from '@/libs/appStores/apps';
import { reviewDoc } from '@/libs/appStores/reviews';
import { VendorRequestError } from '@/libs/connectors/vendorHttp';
import { InspectInputError } from './inspect';

export const appStoreConnectConfigSchema = z.object({
  /**
   * The apps' bundle IDs, `com.example.app` and `com.example.app.dev`: the
   * identifiers the builds use. Their shape is not checked here: a bundle ID
   * the key does not see is reported by Test connection and by the sync,
   * naming the apps it does see.
   */
  bundleIds: z.array(z.string().trim().min(1)).min(1),
});

/** An incremental run re-reads a day before its watermark, for clock skew and slow indexing on Apple's side. */
const SINCE_OVERLAP_MS = 24 * 60 * 60 * 1000;

function check(key: string, label: string, ok: boolean, detail: string | null): ConnectorCheck {
  return { key, label, ok, detail };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Test connection: the key signs and is accepted, it sees the app, and it can
 * read the app's reviews. Read-only. Nothing is saved.
 * @param input - Config and credential, as typed or as vaulted.
 * @param input.config - The source config (`bundleIds`).
 * @param input.credentials - The credential values.
 * @param deps - The network, injected in tests.
 */
export async function inspectAppStoreConnect(input: { config: Record<string, unknown>; credentials: Record<string, unknown> }, deps?: AscDeps): Promise<ConnectorInspection> {
  const parsed = appStoreConnectCredentialsFrom(input.credentials);
  if (!parsed.ok) {
    throw new InspectInputError(parsed.message);
  }
  const credentials = parsed.credentials;
  const checks: ConnectorCheck[] = [];

  let apps;
  try {
    apps = await listAscApps(credentials, deps);
  } catch (err) {
    const status = err instanceof VendorRequestError ? err.status : null;
    checks.push(check('key', 'App Store Connect accepts the key', false, messageOf(err)));
    return { reachable: status !== null, authorized: false, checks, note: null, error: messageOf(err) };
  }
  checks.push(check('key', 'App Store Connect accepts the key', true, `Key ${credentials.keyId}.`));
  const listed = apps.slice(0, 10).map(app => `${app.name ?? app.bundleId} (${app.bundleId})`).join(', ');
  checks.push(check('apps', 'Lists the apps the key sees', apps.length > 0, apps.length > 0 ? `${apps.length} app${apps.length === 1 ? '' : 's'}: ${listed}${apps.length > 10 ? ', …' : ''}.` : 'The key sees no apps. Give it a role with access to the app (Admin covers every read and write).'));

  const bundleIds = appIdsOf(input.config, 'bundleIds');
  if (bundleIds.length === 0) {
    return { reachable: true, authorized: true, checks, note: 'Add the apps\' bundle IDs to check that the key sees them and can read their reviews.', error: null };
  }
  const found: Array<{ id: string; sku: string | null }> = [];
  for (const bundleId of bundleIds) {
    const app = apps.find(a => a.bundleId === bundleId) ?? await findAscApp(credentials, bundleId, deps).catch(() => null);
    if (!app) {
      checks.push(check(`app:${bundleId}`, `Finds ${bundleId}`, false, `The key sees no app with bundle ID ${bundleId}.`));
      continue;
    }
    found.push(app);
    checks.push(check(`app:${bundleId}`, `Finds ${bundleId}`, true, `${app.name ?? bundleId}, Apple ID ${app.id}.`));
    try {
      const page = await ascRequest<AscPage>(credentials, { path: `/v1/apps/${encodeURIComponent(app.id)}/customerReviews`, query: { 'sort': '-createdDate', 'limit': 1, 'fields[customerReviews]': 'createdDate,rating' }, what: `${bundleId}'s reviews` }, deps);
      const latest = page?.data?.[0]?.attributes?.createdDate;
      checks.push(check(`reviews:${bundleId}`, `Reads ${bundleId}'s reviews`, true, typeof latest === 'string' ? `Latest review written ${latest.slice(0, 10)}.` : 'No reviews yet.'));
    } catch (err) {
      checks.push(check(`reviews:${bundleId}`, `Reads ${bundleId}'s reviews`, false, messageOf(err)));
    }
  }
  // The sales report is the vendor's, one for every app: one app found is enough to check it.
  const first = found[0];
  if (credentials.vendorNumber && first) {
    // Three days back: a day Apple has surely made its report for.
    const date = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    try {
      const day = await ascSalesDay(credentials, credentials.vendorNumber, { id: first.id, sku: first.sku }, date, deps);
      checks.push(check('sales', `Reads the sales report for vendor ${credentials.vendorNumber}`, true, day ? `${date}: ${day.downloads ?? 0} downloads, ${day.updates ?? 0} updates.` : `No report for ${date} yet.`));
    } catch (err) {
      checks.push(check('sales', `Reads the sales report for vendor ${credentials.vendorNumber}`, false, messageOf(err)));
    }
  }
  const failed = checks.filter(c => !c.ok);
  return {
    reachable: true,
    authorized: true,
    checks,
    note: credentials.vendorNumber ? 'Read-only. Nothing was saved by this test.' : 'Read-only. Nothing was saved by this test. Add the vendor number to read downloads and proceeds.',
    error: failed.length > 0 ? failed.map(c => c.detail).filter(Boolean).join(' ') : null,
  };
}

/**
 * The reviews of each of the source's apps, as documents.
 * @param ctx - The run.
 * @param deps - The network, injected in tests.
 * @yields {IngestDoc} One document per review.
 */
export async function* syncAppStoreReviews(ctx: SourceContext, deps?: AscDeps): AsyncIterable<IngestDoc> {
  const parsed = appStoreConnectCredentialsFrom(ctx.credentials);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  const config = appStoreConnectConfigSchema.parse(ctx.config);
  const since = ctx.since ? new Date(ctx.since.getTime() - SINCE_OVERLAP_MS) : null;
  for (const bundleId of config.bundleIds) {
    const found = await findAscApp(parsed.credentials, bundleId, deps);
    if (!found) {
      throw new Error(`The App Store Connect key sees no app with bundle ID ${bundleId}. Check the bundle IDs on the source, and that the key's role reaches the app.`);
    }
    const app: ReviewedApp = { store: 'app-store', appId: found.id, identifier: found.bundleId, name: found.name };
    const reviews = ascReviews(parsed.credentials, found.id, {
      since,
      onTruncated: () => ctx.onProgress?.({ kind: 'error', message: `Stopped after 500 pages of ${bundleId}'s reviews; the rest are read on the next run.` }),
    }, deps);
    for await (const review of reviews) {
      ctx.onProgress?.({ kind: 'fetched', uri: `review:${review.id}` });
      yield reviewDoc(review, app);
    }
  }
}

export const appStoreConnectConnector: SourceConnector<typeof appStoreConnectConfigSchema> = {
  slug: 'app-store-connect',
  name: 'App Store Connect',
  description: 'Your iOS apps on the App Store (an app and its dev build, say): their reviews and ratings, filed and searchable, plus releases, TestFlight builds, crashes and sales read live. Connects with a team API key.',
  icon: 'Smartphone',
  category: 'engineering',
  brand: 'appstore',
  authKind: 'apikey',
  configSchema: appStoreConnectConfigSchema,
  // Weekly: picks up replies written in App Store Connect and drops reviews Apple removed.
  defaultReconcileCron: '0 5 * * 0',
  inspectNote: 'Checks the key, lists the apps it sees, and reads a review of each app named. Read-only. Nothing is saved.',
  recordNoun: () => ({ one: 'review', other: 'reviews' }),

  async inspect({ config, credentials }) {
    return inspectAppStoreConnect({ config, credentials });
  },

  sync(ctx: SourceContext): AsyncIterable<IngestDoc> {
    return syncAppStoreReviews(ctx);
  },
};
