/**
 * THE APP STORE FAMILY — an app on a store, as an agent reads and changes it.
 *
 * "Reply to the one-star reviews about uploads", "is 1.4 still in review",
 * "what did crashes do after the release" are one question on either store,
 * so the agent has one set of tools and actions, and this interface is what
 * each store fills in. The source decides which store answers; the agent
 * never names a vendor.
 *
 * One source is one app (`app-store-connect` by bundle ID, `google-play` by
 * package name). Reviews are also filed as documents by the sync
 * (`libs/appStores/reviews.ts`), which is how an agent finds them; this
 * provider is the live side: one review as it stands, and the writes.
 */

import type { AppStoreConnectCredentials, AscBetaGroup } from '@/libs/appStoreConnect/client';
import type { AppBuild, AppRelease, ReleaseTarget, RolloutChange } from '@/libs/appStores/releases';
import type { AppReview, AppReviewReply, AppStore, ReviewedApp } from '@/libs/appStores/reviews';
import type { AppSales, DownloadsDay } from '@/libs/appStores/sales';
import type { AppStability } from '@/libs/appStores/stability';
import type { FamilySource } from '@/libs/connectors/families';
import type { GooglePlayCredentials } from '@/libs/googlePlay/client';
import { APP_STORE_NOTES_MAX, APP_STORE_REPLY_MAX, appStoreConnectCredentialsFrom, appStoreRatings, ascBetaGroups, ascBuilds, ascCancelReviewSubmission, ascDeleteReply, ascDiagnostics, ascGroupBuild, ascInviteTester, ascReleaseVersion, ascRemoveTester, ascReply, ascReview, ascSalesDay, ascSetPhasedRelease, ascSetWhatsNew, ascSubmitForReview, ascTesterCrashes, ascVersionLocalizations, ascVersions, findAscApp } from '@/libs/appStoreConnect/client';
import { appHandle, appIdsOf } from '@/libs/appStores/apps';
import { releaseRefusal, rolloutRefusal, submitRefusal } from '@/libs/appStores/releases';
import { reviewDoc, STORE_LABEL } from '@/libs/appStores/reviews';
import { proceedsByCurrency } from '@/libs/appStores/sales';
import { familySourcesForOrg } from '@/libs/connectors/families';
import { googlePlayCredentialsFrom, PLAY_NOTES_MAX, PLAY_REPLY_MAX, playAnomalies, playErrorIssues, playMonthEarnings, playMonthStats, playPromote, playReleasesAndBuilds, playReply, playReview, playSetReleaseNotes, playSetRollout, playVitals, searchPlayApps } from '@/libs/googlePlay/client';
import { familySourceCredentials, noCredentialMessage } from '@/services/connectors/familyCredentials';

export type AppStoreKind = 'app-store-connect' | 'google-play';

export type AppStoreProvider = {
  kind: AppStoreKind;
  store: AppStore;
  /** The store, as a person says it: "App Store". */
  vendor: string;
  /** The source this provider answers for. */
  source: { id: number; slug: string };
  app: ReviewedApp;
  /** The longest reply the store accepts. */
  replyMaxLength: number;
  /** One review as it stands now, or null when the store has no such review. */
  review: (reviewId: string) => Promise<AppReview | null>;
  /** Write the developer's public reply, replacing one already there. */
  reply: (reviewId: string, text: string) => Promise<AppReviewReply>;
  /** Take a reply off the store. Absent on Google Play, whose API cannot delete one. */
  deleteReply?: (replyId: string) => Promise<void>;
  /** Apple: the versions, newest first. Google: every release on every track. */
  releases: () => Promise<AppRelease[]>;
  /** The uploaded builds, newest first. */
  builds: () => Promise<AppBuild[]>;
  /** TestFlight's groups. Absent on Google Play, whose testers belong to a track. */
  testGroups?: () => Promise<AscBetaGroup[]>;
  /**
   * Why this rollout change cannot be made, or null when it can: a release
   * with no rollout, a share Apple has no word for, a share smaller than now.
   */
  rolloutRefusal: (release: AppRelease, change: RolloutChange) => string | null;
  /** Make the rollout change, and return the release as it stands after. */
  setRollout: (release: AppRelease, change: RolloutChange) => Promise<AppRelease>;
  /** Why this release cannot be released now, or null. */
  releaseRefusal: (release: AppRelease, target: ReleaseTarget) => string | null;
  /** App Store: release a version Apple is holding. Google Play: put a release on another track. Returns it as it stands after. */
  release: (release: AppRelease, target: ReleaseTarget) => Promise<AppRelease>;
  /** The longest release notes the store takes, per language. */
  notesMaxLength: number;
  /** Set one language's release notes ("What's New"), and return the text it replaced. */
  setReleaseNotes: (release: AppRelease, language: string, text: string) => Promise<string | null>;
  /** App Store only: App Review, and TestFlight. Google Play has no review step to start and no TestFlight. */
  appReview?: {
    refusal: (release: AppRelease) => string | null;
    /** Submit a version; returns the submission's id. */
    submit: (release: AppRelease) => Promise<string>;
    /** Take a submission back while it waits. */
    cancel: (submissionId: string) => Promise<void>;
  };
  /** Downloads, revenue and ratings over the last `days` days; each part read separately, as for stability. */
  sales: (opts: { days: number; storefront: string }) => Promise<AppSales>;
  /** Crashes and stability over the last `days` days; each part read separately, so one the store refuses does not hide the rest. */
  stability: (opts: { days: number; byVersion: boolean }) => Promise<AppStability>;
  testflight?: {
    groupBuild: (groupId: string, buildId: string, add: boolean) => Promise<void>;
    invite: (groupId: string, person: { email: string; firstName?: string; lastName?: string }) => Promise<{ testerId: string; existing: boolean }>;
    removeTester: (groupId: string, testerId: string) => Promise<void>;
  };
};

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The most days of Apple's daily sales one read asks for: one report a day. */
const APPLE_SALES_DAYS_MAX = 31;

/**
 * The days of a window ending yesterday, oldest first, as YYYY-MM-DD.
 * @param days - How many.
 * @param now - The clock.
 */
function windowDays(days: number, now: Date = new Date()): string[] {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 86_400_000;
  return Array.from({ length: days }, (_, i) => new Date(end - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

/**
 * Run `work` over `items`, at most `limit` at once.
 * @param items - The inputs.
 * @param limit - How many at once.
 * @param work - What to do with each.
 */
async function inBatches<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    out.push(...await Promise.all(items.slice(i, i + limit).map(work)));
  }
  return out;
}

/** Credentials parsed per store, from the source's stored bag. */
type Parsed<T> = { ok: true; credentials: T } | { ok: false; message: string };

async function credentialsFor<T>(orgId: string, source: FamilySource, vendor: string, parse: (bag: Record<string, unknown>) => Parsed<T>): Promise<T> {
  const bag = await familySourceCredentials(orgId, source);
  if (!bag) {
    throw new Error(noCredentialMessage(source, vendor));
  }
  const parsed = parse(bag);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  return parsed.credentials;
}

async function appStoreConnectProvider(orgId: string, source: FamilySource, bundleId: string): Promise<AppStoreProvider> {
  const credentials: AppStoreConnectCredentials = await credentialsFor(orgId, source, 'App Store Connect', appStoreConnectCredentialsFrom);
  const found = await findAscApp(credentials, bundleId);
  if (!found) {
    throw new Error(`The App Store Connect key sees no app with bundle ID ${bundleId} (source ${source.slug}).`);
  }
  return {
    kind: 'app-store-connect',
    store: 'app-store',
    vendor: STORE_LABEL['app-store'],
    source: { id: source.id, slug: source.slug },
    app: { store: 'app-store', appId: found.id, identifier: found.bundleId, name: found.name },
    replyMaxLength: APP_STORE_REPLY_MAX,
    review: reviewId => ascReview(credentials, reviewId),
    reply: async (reviewId, text) => {
      const made = await ascReply(credentials, reviewId, text);
      return { id: made.id, body: made.body, updatedAt: made.updatedAt, state: made.state };
    },
    deleteReply: replyId => ascDeleteReply(credentials, replyId),
    releases: () => ascVersions(credentials, found.id),
    builds: () => ascBuilds(credentials, found.id),
    testGroups: () => ascBetaGroups(credentials, found.id),
    rolloutRefusal: (release, change) => rolloutRefusal('app-store', release, change),
    setRollout: async (release, change) => {
      const target = change.to === 'pause' ? 'PAUSED' : change.to === 'resume' ? 'ACTIVE' : 'COMPLETE';
      await ascSetPhasedRelease(credentials, release.rollout!.handle, target);
      const after = (await ascVersions(credentials, found.id)).find(r => r.id === release.id);
      return after ?? release;
    },
    releaseRefusal: (release, target) => releaseRefusal('app-store', release, target),
    release: async (release) => {
      await ascReleaseVersion(credentials, release.id);
      return (await ascVersions(credentials, found.id)).find(r => r.id === release.id) ?? release;
    },
    notesMaxLength: APP_STORE_NOTES_MAX,
    setReleaseNotes: async (release, language, text) => {
      const localizations = await ascVersionLocalizations(credentials, release.id);
      const localization = localizations.find(l => l.locale.toLowerCase() === language.toLowerCase());
      if (!localization) {
        throw new Error(`${release.version ?? 'This version'} has no ${language} localization. It has: ${localizations.map(l => l.locale).join(', ') || 'none'}.`);
      }
      await ascSetWhatsNew(credentials, localization.id, text);
      return localization.whatsNew;
    },
    appReview: {
      refusal: submitRefusal,
      submit: release => ascSubmitForReview(credentials, found.id, release.id),
      cancel: submissionId => ascCancelReviewSubmission(credentials, submissionId),
    },
    sales: async ({ days, storefront }) => {
      const unread: AppSales['unread'] = [];
      const window = windowDays(Math.min(days, APPLE_SALES_DAYS_MAX));
      const ratings = await appStoreRatings(found.id, storefront).catch((err) => {
        unread.push({ part: 'ratings', error: messageOf(err) });
        return null;
      });
      const base = { from: window[0]!, to: window.at(-1)!, ratings };
      if (!credentials.vendorNumber) {
        unread.push({ part: 'sales', error: 'The App Store Connect credential has no vendor number, so downloads and proceeds are not read. Add it on the credential: it is at the top left of Payments and Financial Reports.' });
        return { ...base, days: [], proceeds: [], inAppUnits: null, unread, note: null };
      }
      const vendorNumber = credentials.vendorNumber;
      const read = await inBatches(window, 5, date => ascSalesDay(credentials, vendorNumber, { id: found.id, sku: found.sku }, date).catch((err) => {
        unread.push({ part: `sales ${date}`, error: messageOf(err) });
        return null;
      }));
      const made = read.filter((d): d is NonNullable<typeof d> => d !== null);
      const missing = window.filter(date => !made.some(d => d.date === date));
      return {
        ...base,
        days: made.map(({ proceeds: _p, inAppUnits: _u, ...day }) => day),
        proceeds: proceedsByCurrency(made.flatMap(d => d.proceeds), `${base.from}..${base.to}`),
        inAppUnits: made.reduce((n, d) => n + d.inAppUnits, 0),
        unread,
        note: [
          days > APPLE_SALES_DAYS_MAX ? `Apple's sales are read a day at a time, so this read covers the last ${APPLE_SALES_DAYS_MAX} days.` : null,
          missing.length > 0 ? `No report yet for ${missing.join(', ')}: Apple makes each day's the next day, Pacific time.` : null,
          `Ratings are the ${storefront.toUpperCase()} storefront's, from Apple's public lookup.`,
        ].filter(Boolean).join(' '),
      };
    },
    stability: async () => {
      const unread: AppStability['unread'] = [];
      const builds = await ascBuilds(credentials, found.id, {}, 10).catch((err) => {
        unread.push({ part: 'builds', error: messageOf(err) });
        return [];
      });
      const latest = builds.find(b => b.state === 'VALID') ?? null;
      const [issues, testerCrashes] = await Promise.all([
        latest
          ? ascDiagnostics(credentials, latest.id).catch((err) => {
              unread.push({ part: 'diagnostics', error: messageOf(err) });
              return [];
            })
          : Promise.resolve([]),
        ascTesterCrashes(credentials, found.id).catch((err) => {
          unread.push({ part: 'testerCrashes', error: messageOf(err) });
          return [];
        }),
      ]);
      return {
        issues,
        testerCrashes,
        build: latest ? `${latest.version ?? ''} (${latest.build})`.trim() : null,
        unread,
        note: 'App Store crash counts and rates come from Apple\'s Analytics Reports, which this connector does not read yet. issues are Xcode\'s diagnostics (hangs, disk writes, slow launches) for the latest processed build, weighted by their share of its reports.',
      };
    },
    testflight: {
      groupBuild: (groupId, buildId, add) => ascGroupBuild(credentials, groupId, buildId, add),
      invite: (groupId, person) => ascInviteTester(credentials, groupId, person),
      removeTester: (groupId, testerId) => ascRemoveTester(credentials, groupId, testerId),
    },
  };
}

async function googlePlayProvider(orgId: string, source: FamilySource, packageName: string): Promise<AppStoreProvider> {
  const credentials: GooglePlayCredentials = await credentialsFor(orgId, source, 'Google Play', googlePlayCredentialsFrom);
  // The app's name labels the documents the same way the sync does, and a
  // failure to read it (the Reporting API is off) leaves the package name.
  const name = await searchPlayApps(credentials)
    .then(apps => apps.find(a => a.packageName === packageName)?.name ?? null)
    .catch(() => null);
  return {
    kind: 'google-play',
    store: 'google-play',
    vendor: STORE_LABEL['google-play'],
    source: { id: source.id, slug: source.slug },
    app: { store: 'google-play', appId: packageName, identifier: packageName, name },
    replyMaxLength: PLAY_REPLY_MAX,
    review: reviewId => playReview(credentials, packageName, reviewId),
    reply: async (reviewId, text) => {
      const made = await playReply(credentials, packageName, reviewId, text);
      return { id: null, body: made.body, updatedAt: made.updatedAt, state: null };
    },
    releases: async () => (await playReleasesAndBuilds(credentials, packageName)).releases,
    builds: async () => (await playReleasesAndBuilds(credentials, packageName)).builds,
    rolloutRefusal: (release, change) => rolloutRefusal('google-play', release, change),
    setRollout: async (release, change) => {
      const status = change.to === 'pause' ? 'halted' : change.to === 'complete' ? 'completed' : 'inProgress';
      return playSetRollout(credentials, packageName, release.track ?? '', release.id, { status, userFraction: change.to === 'share' ? change.fraction : undefined });
    },
    releaseRefusal: (release, target) => releaseRefusal('google-play', release, target),
    release: (release, target) => playPromote(credentials, packageName, { track: release.track ?? '', releaseId: release.id }, target.toTrack ?? '', target.fraction),
    notesMaxLength: PLAY_NOTES_MAX,
    setReleaseNotes: (release, language, text) => playSetReleaseNotes(credentials, packageName, release.track ?? '', release.id, language, text),
    sales: async ({ days }) => {
      const unread: AppSales['unread'] = [];
      const window = windowDays(days);
      const from = window[0]!;
      const to = window.at(-1)!;
      const months = [...new Set(window.map(d => d.slice(0, 7).replace('-', '')))];
      const stats = await Promise.all(months.map(month => playMonthStats(credentials, packageName, month).catch((err) => {
        unread.push({ part: `installs and ratings ${month}`, error: messageOf(err) });
        return { installs: null, ratings: null };
      })));
      const inWindow = (date: string) => date >= from && date <= to;
      const dayRows: DownloadsDay[] = stats.flatMap(s => s.installs ?? []).filter(d => inWindow(d.date)).sort((a, b) => a.date.localeCompare(b.date));
      const ratingRows = stats.flatMap(s => s.ratings ?? []).filter(r => inWindow(r.date)).sort((a, b) => a.date.localeCompare(b.date));
      const thisMonth = new Date().toISOString().slice(0, 7).replace('-', '');
      const closed = months.filter(m => m < thisMonth);
      const earned = await Promise.all(closed.map(async month => ({ month, items: await playMonthEarnings(credentials, packageName, month).catch((err) => {
        unread.push({ part: `earnings ${month}`, error: messageOf(err) });
        return null;
      }) })));
      const notWritten = earned.filter(e => e.items === null && !unread.some(u => u.part === `earnings ${e.month}`)).map(e => e.month);
      return {
        from,
        to,
        days: dayRows,
        proceeds: earned.flatMap(e => (e.items ? proceedsByCurrency(e.items, `${e.month.slice(0, 4)}-${e.month.slice(4)}`) : [])),
        inAppUnits: null,
        ratings: ratingRows.length > 0
          ? { average: ratingRows.at(-1)!.total, count: null, currentVersion: null, storefront: null, daily: ratingRows.map(r => ({ date: r.date, average: r.daily })) }
          : null,
        unread,
        note: [
          'Installs and ratings come from Play\'s monthly report files, which Play fills in a few days behind.',
          'Earnings are read for whole months once Play writes them, early in the next month; the current month has none yet.',
          notWritten.length > 0 ? `No earnings file yet for ${notWritten.join(', ')}.` : null,
        ].filter(Boolean).join(' '),
      };
    },
    stability: async ({ days, byVersion }) => {
      const unread: AppStability['unread'] = [];
      const part = <T>(name: string, read: Promise<T>, empty: T) => read.catch((err) => {
        unread.push({ part: name, error: messageOf(err) });
        return empty;
      });
      const [crashes, anrs, issues, anomalies] = await Promise.all([
        part('crashRate', playVitals(credentials, packageName, 'crash_rate', { days, byVersion }), []),
        part('anrRate', playVitals(credentials, packageName, 'anr_rate', { days, byVersion }), []),
        part('issues', playErrorIssues(credentials, packageName), []),
        part('anomalies', playAnomalies(credentials, packageName), []),
      ]);
      return {
        rates: [...crashes, ...anrs],
        issues,
        anomalies,
        unread,
        note: 'Rates are shares of daily users, by Pacific-time day, up to the latest day Play has (usually two days ago). Play flags an app whose user-perceived crash rate passes 1.09% or ANR rate 0.47%.',
      };
    },
  };
}

/**
 * The store a source is on.
 * @param source - An app store source.
 */
function storeOf(source: FamilySource): AppStore {
  return source.kind === 'google-play' ? 'google-play' : 'app-store';
}

/** One app a source reads: the source, and the app's bundle ID or package name. */
type AppTarget = { source: FamilySource; app: string };

/**
 * Every app the sources read, one entry per app: a source names several (an
 * app and its dev build). A source with no app named still has an entry, so
 * its absence is said rather than skipped.
 * @param sources - The app store sources.
 */
function appTargetsOf(sources: readonly FamilySource[]): Array<AppTarget | { source: FamilySource; app: null }> {
  return sources.flatMap((source): Array<AppTarget | { source: FamilySource; app: null }> => {
    const ids = appIdsOf(source.config, source.kind === 'google-play' ? 'packageNames' : 'bundleIds');
    return ids.length > 0 ? ids.map(app => ({ source, app })) : [{ source, app: null }];
  });
}

/**
 * The apps a request means: the one named, by its bundle ID or package name
 * or by its source's slug, else every one.
 * @param orgId - The workspace.
 * @param opts - What to resolve by.
 * @param opts.sourceSlug - An app's bundle ID or package name, or a source's slug.
 * @param opts.slugs - Only these sources: an agent's own, narrowed by the person's ACL.
 */
async function appTargetsFor(orgId: string, opts: { sourceSlug?: string | null; slugs?: readonly string[] }) {
  const sources = await familySourcesForOrg(orgId, 'apps', opts.slugs);
  const all = appTargetsOf(sources);
  const named = opts.sourceSlug?.trim();
  // An app and its twin on the other store often share an identifier, so a
  // store prefix (`app-store:` / `google-play:`, or `ios:` / `android:`) picks one.
  const prefixed = named?.match(/^(app-store|google-play|ios|android):(.+)$/);
  const store = prefixed ? (prefixed[1] === 'ios' || prefixed[1] === 'app-store' ? 'app-store' : 'google-play') : null;
  const id = prefixed ? prefixed[2]!.trim() : named;
  const chosen = named
    ? all.filter(t => (t.app === id && (!store || storeOf(t.source) === store)) || (!store && t.source.slug === named))
    : all;
  const listed = () => all.map(t => (t.app ? appHandle(storeOf(t.source), t.app) : `${t.source.slug} (no app named)`)).join(', ') || 'none';
  return { sources, all, chosen, named, listed };
}

/**
 * The provider for one app on an app store source.
 * @param orgId - The workspace.
 * @param target - The source and the app.
 */
async function providerForTarget(orgId: string, target: AppTarget | { source: FamilySource; app: null }): Promise<AppStoreProvider> {
  const { source, app } = target;
  if (!app) {
    throw new Error(`The ${source.slug} source names no app. Add its ${source.kind === 'google-play' ? 'package names' : 'bundle IDs'} in the source's settings.`);
  }
  switch (source.kind) {
    case 'app-store-connect':
      return appStoreConnectProvider(orgId, source, app);
    case 'google-play':
      return googlePlayProvider(orgId, source, app);
    default:
      throw new Error(`${source.slug} is a ${source.kind} source, which no app store provider serves.`);
  }
}

/**
 * The provider for one app: the one named (by bundle ID or package name, or
 * by a source that reads only one app), else the only one.
 * @param orgId - The workspace.
 * @param opts - What to resolve by.
 * @param opts.sourceSlug - The app's bundle ID or package name (store-prefixed when both stores share it, `google-play:com.example.app`), or its source's slug.
 * @param opts.slugs - Only these sources: an agent's own, narrowed by the person's ACL.
 */
export async function appStoreProviderFor(orgId: string, opts: { sourceSlug?: string | null; slugs?: readonly string[] } = {}): Promise<AppStoreProvider> {
  const { sources, chosen, named, listed } = await appTargetsFor(orgId, opts);
  if (sources.length === 0) {
    throw new Error('No app store is connected here. Add an App Store Connect or Google Play source at /dashboard/connectors.');
  }
  if (chosen.length === 0) {
    throw new Error(`No app or app store source named ${named}. Connected: ${listed()}.`);
  }
  if (chosen.length > 1) {
    throw new Error(`That covers ${chosen.length} apps; name one: ${chosen.map(t => (t.app ? appHandle(storeOf(t.source), t.app) : t.source.slug)).join(', ')}.`);
  }
  return providerForTarget(orgId, chosen[0]!);
}

/**
 * The provider for each app in reach (or for the one named, by its bundle ID,
 * package name or source), each failure said in its own entry, so a read
 * across both stores answers for every app it can.
 * @param orgId - The workspace.
 * @param opts - What to resolve by.
 * @param opts.sourceSlug - One app's bundle ID or package name, or a source's slug.
 * @param opts.slugs - Only these sources: an agent's own, narrowed by the person's ACL.
 */
export async function appStoreProvidersFor(orgId: string, opts: { sourceSlug?: string | null; slugs?: readonly string[] } = {}): Promise<Array<{ slug: string; app: string | null; provider: AppStoreProvider } | { slug: string; app: string | null; error: string }>> {
  const { sources, chosen, named, listed } = await appTargetsFor(orgId, opts);
  if (chosen.length === 0) {
    throw new Error(named && sources.length > 0
      ? `No app or app store source named ${named}. Connected: ${listed()}.`
      : 'No app store is connected here. Add an App Store Connect or Google Play source at /dashboard/connectors.');
  }
  return Promise.all(chosen.map(async (target) => {
    try {
      return { slug: target.source.slug, app: target.app, provider: await providerForTarget(orgId, target) };
    } catch (err) {
      return { slug: target.source.slug, app: target.app, error: err instanceof Error ? err.message : String(err) };
    }
  }));
}

/**
 * File a review as it stands now on its source, so a search and a filter
 * (`replied`) see a reply the moment it is written rather than at the next sync.
 * @param orgId - The workspace.
 * @param provider - The provider the review was read through.
 * @param review - The review, as just read.
 */
export async function fileReview(orgId: string, provider: AppStoreProvider, review: AppReview): Promise<void> {
  const { ensureSource, ingestDocument } = await import('@/services/IngestionService');
  const ref = await ensureSource({ orgId, slug: provider.source.slug });
  await ingestDocument(ref, reviewDoc(review, provider.app));
}

/**
 * One release of the provider's app by the id `app_releases` gave it.
 * @param provider - The store.
 * @param releaseId - The release's id.
 * @throws {Error} When the store no longer has it, saying where to look.
 */
export async function releaseById(provider: AppStoreProvider, releaseId: string): Promise<AppRelease> {
  const release = (await provider.releases()).find(r => r.id === releaseId);
  if (!release) {
    throw new Error(`${provider.vendor} has no release ${releaseId} for ${provider.app.identifier}. Read app_releases for the ids.`);
  }
  return release;
}
