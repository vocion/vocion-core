/**
 * Google Play connector — one Android app, through a service account.
 *
 * A sync files each review as a document, with its star rating, language, app
 * version and developer reply as filters (`libs/retrieval/facets.ts`). Play's
 * API returns only the reviews written or changed in the last week, so this
 * connector keeps every review it has read (`windowedListing`): a review
 * older than a week is still in Vocion, as it was when last read. That also
 * means the source needs a schedule more often than weekly, or reviews are
 * missed for good. The rest of the account (releases, vitals, sales) is read
 * live by the app store tools, through the same service account
 * (`libs/googlePlay/client.ts`).
 *
 * Auth: the `google-play` platform's service account email and private key.
 */

import type { ConnectorCheck, ConnectorInspection } from './inspect';
import type { SourceConnector, SourceContext } from './types';
import type { ReviewedApp } from '@/libs/appStores/reviews';
import type { PlayDeps } from '@/libs/googlePlay/client';
import type { IngestDoc } from '@/services/IngestionService';
import { z } from 'zod';
import { reviewDoc } from '@/libs/appStores/reviews';
import { VendorRequestError } from '@/libs/connectors/vendorHttp';
import { ANDROID_PUBLISHER_API, checkedPackage, googlePlayCredentialsFrom, PLAY_SCOPES, playReportNames, playRequest, playReviews, searchPlayApps } from '@/libs/googlePlay/client';
import { InspectInputError } from './inspect';

export const googlePlayConfigSchema = z.object({
  /**
   * The app's package name, `com.example.app`: its application ID. Its shape
   * is checked before it goes into a request (`checkedPackage`), with a
   * sentence saying what a package name looks like.
   */
  packageName: z.string().trim().min(1),
});

function check(key: string, label: string, ok: boolean, detail: string | null): ConnectorCheck {
  return { key, label, ok, detail };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Test connection: Google issues a token for the service account, the account
 * sees the app, and it can read the app's reviews. Read-only. Nothing is saved.
 * @param input - Config and credential, as typed or as vaulted.
 * @param input.config - The source config (`packageName`).
 * @param input.credentials - The credential values.
 * @param deps - The network, injected in tests.
 */
export async function inspectGooglePlay(input: { config: Record<string, unknown>; credentials: Record<string, unknown> }, deps?: PlayDeps): Promise<ConnectorInspection> {
  const parsed = googlePlayCredentialsFrom(input.credentials);
  if (!parsed.ok) {
    throw new InspectInputError(parsed.message);
  }
  const credentials = parsed.credentials;
  const checks: ConnectorCheck[] = [];
  const packageName = typeof input.config.packageName === 'string' ? input.config.packageName.trim() : '';

  let listed: Array<{ packageName: string; name: string | null }> | null = null;
  try {
    listed = await searchPlayApps(credentials, deps);
    checks.push(check('apps', 'Lists the apps the service account sees (Play Developer Reporting API)', listed.length > 0, listed.length > 0
      ? `${listed.length} app${listed.length === 1 ? '' : 's'}: ${listed.slice(0, 10).map(a => `${a.name ?? a.packageName} (${a.packageName})`).join(', ')}${listed.length > 10 ? ', …' : ''}.`
      : 'The service account sees no apps. Invite its email in Play Console → Users and permissions, with access to the app.'));
  } catch (err) {
    // A refused token fails every call, so nothing else is worth trying.
    if (err instanceof VendorRequestError && err.fatal && err.status !== 429) {
      checks.push(check('apps', 'Google accepts the service account', false, messageOf(err)));
      return { reachable: err.status !== null, authorized: false, checks, note: null, error: messageOf(err) };
    }
    checks.push(check('apps', 'Lists the apps the service account sees (Play Developer Reporting API)', false, messageOf(err)));
  }

  if (!packageName) {
    return { reachable: true, authorized: true, checks, note: 'Add the app\'s package name to check that the service account can read its reviews.', error: checks.some(c => !c.ok) ? checks.filter(c => !c.ok).map(c => c.detail).join(' ') : null };
  }
  if (listed && listed.length > 0) {
    const app = listed.find(a => a.packageName === packageName);
    checks.push(check('app', `Finds ${packageName}`, Boolean(app), app ? `${app.name ?? packageName}.` : `Not among the apps the service account sees.`));
  }
  try {
    const url = `${ANDROID_PUBLISHER_API}/applications/${encodeURIComponent(checkedPackage(packageName))}/reviews?maxResults=1`;
    const body = await playRequest<{ reviews?: unknown[] } | null>(credentials, { url, scope: PLAY_SCOPES.publisher, what: 'the app\'s reviews' }, deps);
    const count = body?.reviews?.length ?? 0;
    checks.push(check('reviews', 'Reads the app\'s reviews (Android Publisher API)', true, count > 0 ? 'At least one review from the last week.' : 'No reviews written or changed in the last week, which is all Play\'s API returns.'));
  } catch (err) {
    checks.push(check('reviews', 'Reads the app\'s reviews (Android Publisher API)', false, messageOf(err)));
  }
  if (credentials.reportsBucket) {
    try {
      const names = await playReportNames(credentials, `stats/installs/installs_${packageName}_`, deps);
      checks.push(check('reports', `Reads the reports bucket ${credentials.reportsBucket}`, true, names.length > 0 ? `${names.length} monthly installs file${names.length === 1 ? '' : 's'} for ${packageName}.` : `No installs files for ${packageName} yet.`));
    } catch (err) {
      // Play opens the bucket to a newly invited service account on its own schedule, up to a day later.
      const refused = err instanceof VendorRequestError && err.status === 403;
      checks.push(check('reports', `Reads the reports bucket ${credentials.reportsBucket}`, false, refused
        ? `${messageOf(err)} Google can take up to a day to open the reports to a newly invited service account. If it was invited longer ago, check that it has View app information and download bulk reports as an account permission in Play Console → Users and permissions.`
        : messageOf(err)));
    }
  }
  const failed = checks.filter(c => !c.ok);
  return {
    reachable: true,
    authorized: true,
    checks,
    note: credentials.reportsBucket ? 'Read-only. Nothing was saved by this test.' : 'Read-only. Nothing was saved by this test. Add the reports bucket to read installs, ratings and earnings.',
    error: failed.length > 0 ? failed.map(c => c.detail).filter(Boolean).join(' ') : null,
  };
}

/**
 * The reviews Play returns for the source's app (the last week's), as documents.
 * @param ctx - The run.
 * @param deps - The network, injected in tests.
 * @yields {IngestDoc} One document per review.
 */
export async function* syncGooglePlayReviews(ctx: SourceContext, deps?: PlayDeps): AsyncIterable<IngestDoc> {
  const parsed = googlePlayCredentialsFrom(ctx.credentials);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  const config = googlePlayConfigSchema.parse(ctx.config);
  // The app's name only labels the documents, and needs a second API, so a
  // failure to read it leaves the package name in its place.
  const name = await searchPlayApps(parsed.credentials, deps)
    .then(apps => apps.find(a => a.packageName === config.packageName)?.name ?? null)
    .catch(() => null);
  const app: ReviewedApp = { store: 'google-play', appId: config.packageName, identifier: config.packageName, name };
  for await (const review of playReviews(parsed.credentials, config.packageName, deps)) {
    ctx.onProgress?.({ kind: 'fetched', uri: `review:${review.id}` });
    yield reviewDoc(review, app);
  }
}

export const googlePlayConnector: SourceConnector<typeof googlePlayConfigSchema> = {
  slug: 'google-play',
  name: 'Google Play',
  description: 'An Android app on Google Play: its reviews and ratings, filed and searchable, plus releases, vitals and sales read live. Connects with a service account.',
  icon: 'Smartphone',
  category: 'engineering',
  brand: 'googleplay',
  authKind: 'apikey',
  configSchema: googlePlayConfigSchema,
  windowedListing: true,
  inspectNote: 'Gets a token for the service account, lists the apps it sees, and reads one review. Read-only. Nothing is saved.',
  recordNoun: () => ({ one: 'review', other: 'reviews' }),

  async inspect({ config, credentials }) {
    return inspectGooglePlay({ config, credentials });
  },

  sync(ctx: SourceContext): AsyncIterable<IngestDoc> {
    return syncGooglePlayReviews(ctx);
  },
};
