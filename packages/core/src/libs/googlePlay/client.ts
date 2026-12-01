/**
 * Google Play — the base every Play read and write calls through.
 *
 * Play is reached with a Google Cloud service account that a Play Console
 * admin has invited as a user, with the permissions its calls need. Two APIs
 * answer: the Android Publisher API (reviews, releases, listings) and the
 * Play Developer Reporting API (the apps the account sees, vitals). Each must
 * be enabled in the service account's Cloud project.
 *
 * Calls go only to Google's own API hosts, redirects are refused, and a
 * package name is checked before it is put in a path.
 */

import type { AppBuild, AppRelease } from '@/libs/appStores/releases';
import type { AppReview } from '@/libs/appStores/reviews';
import type { DownloadsDay } from '@/libs/appStores/sales';
import type { StabilityAnomaly, StabilityDay, StabilityIssue, StabilityIssueKind } from '@/libs/appStores/stability';
import type { FetchLike } from '@/libs/connectors/vendorHttp';
import type { GoogleServiceAccount } from '@/libs/google/serviceAccount';
import { unzipSync } from 'fflate';
import { playReleaseState } from '@/libs/appStores/releases';
import { cellNumber, reportRows, reportText } from '@/libs/appStores/sales';
import { vendorFailure, vendorJson, VendorRequestError } from '@/libs/connectors/vendorHttp';
import { serviceAccountFrom, serviceAccountToken } from '@/libs/google/serviceAccount';

export const ANDROID_PUBLISHER_API = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
export const PLAY_REPORTING_API = 'https://playdeveloperreporting.googleapis.com/v1beta1';
const VENDOR = 'Google Play';

/** The OAuth scopes, one per API. A call asks only for the one it uses. */
export const PLAY_SCOPES = {
  publisher: 'https://www.googleapis.com/auth/androidpublisher',
  reporting: 'https://www.googleapis.com/auth/playdeveloperreporting',
  reports: 'https://www.googleapis.com/auth/devstorage.read_only',
} as const;

export type GooglePlayCredentials = GoogleServiceAccount & {
  /**
   * The developer account's Cloud Storage bucket of bulk reports
   * (`pubsite_prod_…`), where installs, ratings and earnings are read.
   * Optional: without it, they are not read.
   */
  reportsBucket?: string;
};

/** A Play reports bucket: `pubsite_prod_` and the account's id. */
const REPORTS_BUCKET = /^pubsite_prod_[\w-]+$/;

/** The network and clock, injected in tests. */
export type PlayDeps = { fetch?: FetchLike; now?: () => number; sleep?: (ms: number) => Promise<void> };

/** An Android application ID: two or more dot-separated parts, each starting with a letter. */
export const PACKAGE_NAME = /^[a-z]\w*(?:\.[a-z]\w*)+$/i;

/**
 * The credential's values as a Play service account, or what is wrong with
 * them in words a person acts on.
 * @param bag - The decrypted credential values.
 */
export function googlePlayCredentialsFrom(bag: Record<string, unknown> | null | undefined): { ok: true; credentials: GooglePlayCredentials } | { ok: false; message: string } {
  const parsed = serviceAccountFrom(bag, VENDOR);
  if (!parsed.ok) {
    return parsed;
  }
  const raw = typeof bag?.reportsBucket === 'string' ? bag.reportsBucket.trim() : '';
  const bucket = raw.replace(/^gs:\/\//, '').replace(/\/.*$/, '');
  if (raw && !REPORTS_BUCKET.test(bucket)) {
    return { ok: false, message: 'The Google Play reports bucket should look like gs://pubsite_prod_01234567890123456789/stats/installs/. Copy it from Play Console → Download reports → Statistics → Copy Cloud Storage URI.' };
  }
  return { ok: true, credentials: { ...parsed.account, ...(bucket ? { reportsBucket: bucket } : {}) } };
}

export type PlayCall = {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** The full URL, on one of the two API hosts. */
  url: string;
  scope: string;
  body?: unknown;
  /** What is being read or written, for the error sentence. */
  what: string;
};

const ALLOWED_PREFIXES = [`${ANDROID_PUBLISHER_API}/`, `${PLAY_REPORTING_API}/`];

/**
 * One call to a Play API with the service account's token.
 * @param credentials - The service account.
 * @param call - What to call.
 * @param deps - The network and clock.
 * @throws {VendorRequestError} On a refused account, a disabled API, a missing permission or any non-2xx answer, in Google's own words.
 */
export async function playRequest<T = unknown>(credentials: GooglePlayCredentials, call: PlayCall, deps: PlayDeps = {}): Promise<T> {
  const url = new URL(call.url);
  if (!ALLOWED_PREFIXES.some(prefix => url.toString().startsWith(prefix))) {
    throw new VendorRequestError('Refused a Google Play call outside the Android Publisher and Play Developer Reporting APIs.', null, false);
  }
  const token = await serviceAccountToken(credentials, [call.scope], { vendor: VENDOR, fetch: deps.fetch, now: deps.now?.() });
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
  if (call.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return vendorJson<T>({
    vendor: VENDOR,
    what: call.what,
    url: url.toString(),
    init: { method: call.method ?? 'GET', headers, body: call.body === undefined ? undefined : JSON.stringify(call.body), redirect: 'error' },
    fetch: deps.fetch,
    sleep: deps.sleep,
  });
}

/**
 * The package name, or a refusal before it goes into a path.
 * @param packageName - The Android application ID.
 */
export function checkedPackage(packageName: string): string {
  if (!PACKAGE_NAME.test(packageName)) {
    throw new VendorRequestError(`${JSON.stringify(packageName)} is not an Android package name, like com.example.app.`, null, false);
  }
  return packageName;
}

export type PlayApp = { packageName: string; name: string | null };

/**
 * The apps this service account can see, through the Reporting API: Test
 * connection lists them so a wrong package name shows its neighbours.
 * @param credentials - The service account.
 * @param deps - The network and clock.
 */
export async function searchPlayApps(credentials: GooglePlayCredentials, deps: PlayDeps = {}): Promise<PlayApp[]> {
  const apps: PlayApp[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const url = new URL(`${PLAY_REPORTING_API}/apps:search`);
    url.searchParams.set('pageSize', '1000');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }
    const body = await playRequest<{ apps?: Array<{ packageName?: unknown; displayName?: unknown }>; nextPageToken?: unknown } | null>(credentials, { url: url.toString(), scope: PLAY_SCOPES.reporting, what: 'the list of apps' }, deps);
    for (const app of body?.apps ?? []) {
      if (typeof app.packageName === 'string') {
        apps.push({ packageName: app.packageName, name: typeof app.displayName === 'string' ? app.displayName : null });
      }
    }
    pageToken = typeof body?.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
    if (!pageToken) {
      break;
    }
  }
  return apps;
}

type PlayTimestamp = { seconds?: string | number; nanos?: number };
type PlayComment = {
  userComment?: {
    text?: string;
    lastModified?: PlayTimestamp;
    starRating?: number;
    reviewerLanguage?: string;
    device?: string;
    appVersionName?: string;
    deviceMetadata?: { productName?: string; manufacturer?: string };
  };
  developerComment?: { text?: string; lastModified?: PlayTimestamp };
};
export type PlayReviewResource = { reviewId?: string; authorName?: string; comments?: PlayComment[] };

/**
 * A Play timestamp as a date, or null.
 * @param ts - `{ seconds, nanos }`.
 */
function dateOf(ts: PlayTimestamp | undefined): Date | null {
  const seconds = Number(ts?.seconds);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000 + Math.floor((ts?.nanos ?? 0) / 1e6)) : null;
}

/**
 * One review in the shape both stores share. Play puts a review's title, when
 * it has one, in front of the text with a tab between them.
 * @param resource - The review as Play returns it.
 */
export function playReviewOf(resource: PlayReviewResource): AppReview | null {
  if (typeof resource.reviewId !== 'string' || !resource.reviewId) {
    return null;
  }
  const user = resource.comments?.find(c => c.userComment)?.userComment;
  const developer = resource.comments?.find(c => c.developerComment)?.developerComment;
  const text = typeof user?.text === 'string' ? user.text : '';
  const tab = text.indexOf('\t');
  const title = tab > 0 ? text.slice(0, tab).trim() : '';
  const body = (tab >= 0 ? text.slice(tab + 1) : text).trim();
  const device = [user?.deviceMetadata?.manufacturer, user?.deviceMetadata?.productName].filter(Boolean).join(' ') || user?.device || null;
  return {
    store: 'google-play',
    id: resource.reviewId,
    rating: typeof user?.starRating === 'number' ? user.starRating : 0,
    title: title || null,
    body,
    author: typeof resource.authorName === 'string' && resource.authorName.trim() ? resource.authorName : null,
    territory: null,
    language: typeof user?.reviewerLanguage === 'string' ? user.reviewerLanguage : null,
    appVersion: typeof user?.appVersionName === 'string' ? user.appVersionName : null,
    device,
    writtenAt: dateOf(user?.lastModified),
    reply: developer && typeof developer.text === 'string'
      ? { id: null, body: developer.text, updatedAt: dateOf(developer.lastModified), state: null }
      : null,
  };
}

/**
 * The app's reviews as Play keeps them for the API: those written or changed
 * in the last week only. Older reviews are not returned at all, which is why
 * the connector keeps what it has read (`windowedListing`).
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param deps - The network and clock.
 * @param maxPages - Where to stop.
 * @yields {AppReview} Each review Play returns.
 */
export async function* playReviews(credentials: GooglePlayCredentials, packageName: string, deps: PlayDeps = {}, maxPages = 100): AsyncGenerator<AppReview> {
  const pkg = checkedPackage(packageName);
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const url = new URL(`${ANDROID_PUBLISHER_API}/applications/${encodeURIComponent(pkg)}/reviews`);
    url.searchParams.set('maxResults', '100');
    if (pageToken) {
      url.searchParams.set('token', pageToken);
    }
    const body = await playRequest<{ reviews?: PlayReviewResource[]; tokenPagination?: { nextPageToken?: unknown } } | null>(credentials, { url: url.toString(), scope: PLAY_SCOPES.publisher, what: 'the app\'s reviews' }, deps);
    for (const resource of body?.reviews ?? []) {
      const review = playReviewOf(resource);
      if (review) {
        yield review;
      }
    }
    const next = body?.tokenPagination?.nextPageToken;
    pageToken = typeof next === 'string' && next ? next : undefined;
    if (!pageToken) {
      return;
    }
  }
}

/** The longest reply Play accepts. */
export const PLAY_REPLY_MAX = 350;

/**
 * The URL of one review, or of a method on it (`:reply`).
 * @param packageName - The Android package name.
 * @param reviewId - The review's id.
 * @param method - A custom method, without its colon.
 */
function reviewUrl(packageName: string, reviewId: string, method?: string): string {
  return `${ANDROID_PUBLISHER_API}/applications/${encodeURIComponent(checkedPackage(packageName))}/reviews/${encodeURIComponent(reviewId)}${method ? `:${method}` : ''}`;
}

/**
 * One review as it stands now, with the developer's reply, or null when Play
 * has no such review.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param reviewId - The review's id.
 * @param deps - The network and clock.
 */
export async function playReview(credentials: GooglePlayCredentials, packageName: string, reviewId: string, deps: PlayDeps = {}): Promise<AppReview | null> {
  try {
    const body = await playRequest<PlayReviewResource | null>(credentials, { url: reviewUrl(packageName, reviewId), scope: PLAY_SCOPES.publisher, what: `review ${reviewId}` }, deps);
    return body ? playReviewOf(body) : null;
  } catch (err) {
    if (err instanceof VendorRequestError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

/**
 * Write the developer's public reply to a review, replacing one already there.
 * Play's API has no way to delete a reply.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param reviewId - The review's id.
 * @param text - The reply, at most 350 characters.
 * @param deps - The network and clock.
 */
export async function playReply(credentials: GooglePlayCredentials, packageName: string, reviewId: string, text: string, deps: PlayDeps = {}): Promise<{ body: string; updatedAt: Date | null }> {
  const body = await playRequest<{ result?: { replyText?: unknown; lastEdited?: PlayTimestamp } } | null>(credentials, {
    method: 'POST',
    url: reviewUrl(packageName, reviewId, 'reply'),
    scope: PLAY_SCOPES.publisher,
    body: { replyText: text },
    what: `a reply to review ${reviewId}`,
  }, deps);
  return { body: typeof body?.result?.replyText === 'string' ? body.result.replyText : text, updatedAt: dateOf(body?.result?.lastEdited) };
}

/**
 * Do `work` inside a Play edit: the draft of the app's store state that
 * tracks, bundles and listings are read and written through. A read deletes
 * the edit after; a write commits it, and deletes it when anything failed, so
 * no half-made change is left open.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param work - What to do, given the edit's URL.
 * @param opts - Whether to commit.
 * @param opts.commit - Commit the edit after `work`, making its changes live.
 * @param deps - The network and clock.
 */
export async function withPlayEdit<T>(credentials: GooglePlayCredentials, packageName: string, work: (editUrl: string) => Promise<T>, opts: { commit?: boolean } = {}, deps: PlayDeps = {}): Promise<T> {
  const base = `${ANDROID_PUBLISHER_API}/applications/${encodeURIComponent(checkedPackage(packageName))}/edits`;
  const created = await playRequest<{ id?: unknown } | null>(credentials, { method: 'POST', url: base, scope: PLAY_SCOPES.publisher, body: {}, what: 'a Play edit' }, deps);
  if (typeof created?.id !== 'string' || !created.id) {
    throw new VendorRequestError('Google Play opened an edit but did not say which.', null, false);
  }
  const editUrl = `${base}/${encodeURIComponent(created.id)}`;
  let committed = false;
  try {
    const out = await work(editUrl);
    if (opts.commit) {
      await playRequest(credentials, { method: 'POST', url: `${editUrl}:commit`, scope: PLAY_SCOPES.publisher, what: 'the change' }, deps);
      committed = true;
    }
    return out;
  } finally {
    if (!committed) {
      await playRequest(credentials, { method: 'DELETE', url: editUrl, scope: PLAY_SCOPES.publisher, what: 'the Play edit' }, deps).catch(() => undefined);
    }
  }
}

type PlayRelease = { name?: string; versionCodes?: Array<string | number>; status?: string; userFraction?: number; releaseNotes?: Array<{ language?: string; text?: string }> };
export type PlayTrack = { track?: string; releases?: PlayRelease[] };

/**
 * Each release on each track, in the shape both stores share.
 * @param tracks - The tracks, as Play returns them.
 */
export function playReleasesOf(tracks: readonly PlayTrack[]): AppRelease[] {
  return tracks.flatMap(track => (track.releases ?? []).map((release): AppRelease => {
    const status = release.status ?? 'unknown';
    const codes = (release.versionCodes ?? []).map(String);
    const name = typeof release.name === 'string' && release.name ? release.name : null;
    const fraction = typeof release.userFraction === 'number' ? release.userFraction : null;
    return {
      id: `${track.track ?? 'unknown'}:${name ?? codes.join(',')}`,
      version: name,
      builds: codes,
      state: playReleaseState(status),
      storeState: status,
      track: track.track ?? null,
      rollout: status === 'inProgress' || status === 'halted'
        ? { state: status === 'halted' ? 'halted' : 'active', fraction, day: null, handle: track.track ?? '' }
        : null,
      releaseNotes: (release.releaseNotes ?? []).filter(n => n.language && n.text).map(n => ({ language: n.language!, text: n.text! })),
      createdAt: null,
    };
  }));
}

/**
 * The app's tracks with their releases, and its uploaded bundles with the
 * tracks each is on, read in one edit that is then deleted.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param deps - The network and clock.
 */
export async function playReleasesAndBuilds(credentials: GooglePlayCredentials, packageName: string, deps: PlayDeps = {}): Promise<{ releases: AppRelease[]; builds: AppBuild[] }> {
  return withPlayEdit(credentials, packageName, async (editUrl) => {
    const [tracks, bundles] = await Promise.all([
      playRequest<{ tracks?: PlayTrack[] } | null>(credentials, { url: `${editUrl}/tracks`, scope: PLAY_SCOPES.publisher, what: 'the app\'s tracks' }, deps),
      playRequest<{ bundles?: Array<{ versionCode?: number | string }> } | null>(credentials, { url: `${editUrl}/bundles`, scope: PLAY_SCOPES.publisher, what: 'the app\'s bundles' }, deps),
    ]);
    const releases = playReleasesOf(tracks?.tracks ?? []);
    const builds = (bundles?.bundles ?? [])
      .filter(b => b.versionCode !== undefined)
      .map((b): AppBuild => {
        const code = String(b.versionCode);
        return { id: code, version: null, build: code, uploadedAt: null, state: 'uploaded', expired: null, testflight: null, tracks: [...new Set(releases.filter(r => r.builds.includes(code)).map(r => r.track ?? ''))].filter(Boolean) };
      })
      .sort((x, y) => Number(y.build) - Number(x.build));
    return { releases, builds };
  }, {}, deps);
}

/** A change to a release's rollout on its track. */
export type PlayRolloutChange = { status: 'inProgress' | 'halted' | 'completed'; userFraction?: number };

/**
 * Change one release's rollout on its track, in an edit that is committed:
 * halt it, resume it, roll it out to a larger share, or complete it. Play
 * refuses a smaller share than the release already has.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param track - The track.
 * @param releaseId - The release, as `playReleasesOf` names it (`<track>:<name or codes>`).
 * @param change - The new status, and the share for `inProgress`.
 * @param deps - The network and clock.
 */
export async function playSetRollout(credentials: GooglePlayCredentials, packageName: string, track: string, releaseId: string, change: PlayRolloutChange, deps: PlayDeps = {}): Promise<AppRelease> {
  return withPlayEdit(credentials, packageName, async (editUrl) => {
    const trackUrl = `${editUrl}/tracks/${encodeURIComponent(track)}`;
    const current = await playRequest<PlayTrack | null>(credentials, { url: trackUrl, scope: PLAY_SCOPES.publisher, what: `the ${track} track` }, deps);
    const releases = current?.releases ?? [];
    const index = releaseIndex(releases, track, releaseId);
    const next = releases.map((release, i) => {
      if (i !== index) {
        return release;
      }
      const { userFraction: _old, ...rest } = release;
      return change.status === 'completed' ? { ...rest, status: 'completed' } : { ...rest, status: change.status, userFraction: change.userFraction ?? release.userFraction };
    });
    const updated = await playRequest<PlayTrack | null>(credentials, { method: 'PUT', url: trackUrl, scope: PLAY_SCOPES.publisher, body: { track, releases: next }, what: `the ${track} track` }, deps);
    const after = playReleasesOf([{ track, releases: updated?.releases ?? next }]);
    return after.find(r => r.builds.join(',') === (next[index]?.versionCodes ?? []).map(String).join(',')) ?? after[index]!;
  }, { commit: true }, deps);
}

/** The longest release note Play accepts, per language. */
export const PLAY_NOTES_MAX = 500;

/**
 * Find one release on a track inside an edit, or say it is gone.
 * @param releases - The track's releases.
 * @param track - The track.
 * @param releaseId - The release, as `playReleasesOf` names it.
 */
function releaseIndex(releases: PlayRelease[], track: string, releaseId: string): number {
  const index = playReleasesOf([{ track, releases }]).findIndex(r => r.id === releaseId);
  if (index < 0) {
    throw new VendorRequestError(`The ${track} track has no release ${releaseId} any more. Read app_releases again.`, null, false);
  }
  return index;
}

/**
 * Put a release from one track on another (beta to production, say), in an
 * edit that is committed: to everyone on that track, or to a share of its
 * users. A staged release keeps the track's completed release for everyone
 * else, as Play requires; a completed one replaces it.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param from - The track the release is on, and its id there.
 * @param from.track - The track.
 * @param from.releaseId - The release, as `playReleasesOf` names it.
 * @param toTrack - The track to put it on.
 * @param fraction - A share of users, 0 to 1; left out, everyone.
 * @param deps - The network and clock.
 */
export async function playPromote(credentials: GooglePlayCredentials, packageName: string, from: { track: string; releaseId: string }, toTrack: string, fraction: number | undefined, deps: PlayDeps = {}): Promise<AppRelease> {
  return withPlayEdit(credentials, packageName, async (editUrl) => {
    const trackUrl = (track: string) => `${editUrl}/tracks/${encodeURIComponent(track)}`;
    const source = await playRequest<PlayTrack | null>(credentials, { url: trackUrl(from.track), scope: PLAY_SCOPES.publisher, what: `the ${from.track} track` }, deps);
    const sourceReleases = source?.releases ?? [];
    const picked = sourceReleases[releaseIndex(sourceReleases, from.track, from.releaseId)]!;
    const target = await playRequest<PlayTrack | null>(credentials, { url: trackUrl(toTrack), scope: PLAY_SCOPES.publisher, what: `the ${toTrack} track` }, deps).catch((err) => {
      if (err instanceof VendorRequestError && err.status === 404) {
        return null;
      }
      throw err;
    });
    const staged = typeof fraction === 'number';
    const promoted: PlayRelease = {
      ...(picked.name ? { name: picked.name } : {}),
      versionCodes: picked.versionCodes ?? [],
      ...(picked.releaseNotes ? { releaseNotes: picked.releaseNotes } : {}),
      status: staged ? 'inProgress' : 'completed',
      ...(staged ? { userFraction: fraction } : {}),
    };
    const kept = staged ? (target?.releases ?? []).filter(r => r.status === 'completed') : [];
    const updated = await playRequest<PlayTrack | null>(credentials, { method: 'PUT', url: trackUrl(toTrack), scope: PLAY_SCOPES.publisher, body: { track: toTrack, releases: [promoted, ...kept] }, what: `the ${toTrack} track` }, deps);
    return playReleasesOf([{ track: toTrack, releases: updated?.releases ?? [promoted, ...kept] }])[0]!;
  }, { commit: true }, deps);
}

/**
 * Set one language's release notes on a release, in an edit that is
 * committed. Returns the text it replaced, or null when there was none.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param track - The track the release is on.
 * @param releaseId - The release, as `playReleasesOf` names it.
 * @param language - The language, as Play names it (`en-US`).
 * @param notes - The text, at most 500 characters; empty removes that language's notes.
 * @param deps - The network and clock.
 */
export async function playSetReleaseNotes(credentials: GooglePlayCredentials, packageName: string, track: string, releaseId: string, language: string, notes: string, deps: PlayDeps = {}): Promise<string | null> {
  return withPlayEdit(credentials, packageName, async (editUrl) => {
    const trackUrl = `${editUrl}/tracks/${encodeURIComponent(track)}`;
    const current = await playRequest<PlayTrack | null>(credentials, { url: trackUrl, scope: PLAY_SCOPES.publisher, what: `the ${track} track` }, deps);
    const releases = current?.releases ?? [];
    const index = releaseIndex(releases, track, releaseId);
    const before = (releases[index]!.releaseNotes ?? []).find(n => n.language === language)?.text ?? null;
    const others = (releases[index]!.releaseNotes ?? []).filter(n => n.language !== language);
    const next = releases.map((release, i) => (i === index ? { ...release, releaseNotes: notes ? [...others, { language, text: notes }] : others } : release));
    await playRequest(credentials, { method: 'PUT', url: trackUrl, scope: PLAY_SCOPES.publisher, body: { track, releases: next }, what: `the ${track} track` }, deps);
    return before;
  }, { commit: true }, deps);
}

/** Play reports vitals by the day in Pacific time, and its queries take that zone. */
const VITALS_TIME_ZONE = 'America/Los_Angeles';

type PlayDate = { year?: number; month?: number; day?: number; timeZone?: { id?: string } };
type PlayMetricValue = { metric?: string; decimalValue?: { value?: string } };
type PlayMetricRow = { startTime?: PlayDate; dimensions?: Array<{ dimension?: string; stringValue?: string; int64Value?: string }>; metrics?: PlayMetricValue[] };

/** The vitals a metric set answers, by the family's name. */
const VITALS_SETS = {
  crash_rate: { set: 'crashRateMetricSet', rate: 'crashRate', perceived: 'userPerceivedCrashRate' },
  anr_rate: { set: 'anrRateMetricSet', rate: 'anrRate', perceived: 'userPerceivedAnrRate' },
} as const;

function playDay(d: PlayDate | undefined): string | null {
  return d?.year && d.month && d.day ? `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null;
}

function dateFields(date: Date): { year: number; month: number; day: number; timeZone: { id: string } } {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), timeZone: { id: VITALS_TIME_ZONE } };
}

function decimal(row: PlayMetricRow, metric: string): number | null {
  const value = row.metrics?.find(m => m.metric === metric)?.decimalValue?.value;
  const n = value === undefined ? Number.NaN : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Daily crash or ANR rates over the last `days` days Play has data for: the
 * whole app, or one row per version code.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param metric - `crash_rate` or `anr_rate`.
 * @param opts - The window.
 * @param opts.days - How many days, ending at the latest Play has.
 * @param opts.byVersion - One row per version code per day.
 * @param deps - The network and clock.
 */
export async function playVitals(credentials: GooglePlayCredentials, packageName: string, metric: StabilityDay['metric'], opts: { days: number; byVersion: boolean }, deps: PlayDeps = {}): Promise<StabilityDay[]> {
  const spec = VITALS_SETS[metric];
  const setUrl = `${PLAY_REPORTING_API}/apps/${encodeURIComponent(checkedPackage(packageName))}/${spec.set}`;
  const meta = await playRequest<{ freshnessInfo?: { freshnesses?: Array<{ aggregationPeriod?: string; latestEndTime?: PlayDate }> } } | null>(credentials, { url: setUrl, scope: PLAY_SCOPES.reporting, what: `the ${metric.replace('_', ' ')}` }, deps);
  const latest = meta?.freshnessInfo?.freshnesses?.find(f => f.aggregationPeriod === 'DAILY')?.latestEndTime;
  const end = latest?.year && latest.month && latest.day ? new Date(Date.UTC(latest.year, latest.month - 1, latest.day)) : null;
  if (!end) {
    return [];
  }
  const start = new Date(end.getTime() - opts.days * 86_400_000);
  const rows: StabilityDay[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const body = await playRequest<{ rows?: PlayMetricRow[]; nextPageToken?: string } | null>(credentials, {
      method: 'POST',
      url: `${setUrl}:query`,
      scope: PLAY_SCOPES.reporting,
      body: {
        timelineSpec: { aggregationPeriod: 'DAILY', startTime: dateFields(start), endTime: dateFields(end) },
        dimensions: opts.byVersion ? ['versionCode'] : [],
        metrics: [spec.rate, spec.perceived, 'distinctUsers'],
        pageSize: 1000,
        ...(pageToken ? { pageToken } : {}),
      },
      what: `the ${metric.replace('_', ' ')}`,
    }, deps);
    for (const row of body?.rows ?? []) {
      const version = row.dimensions?.find(d => d.dimension === 'versionCode');
      rows.push({
        date: playDay(row.startTime) ?? '',
        version: version ? (version.stringValue ?? version.int64Value ?? null) : null,
        metric,
        rate: decimal(row, spec.rate),
        userPerceivedRate: decimal(row, spec.perceived),
        users: decimal(row, 'distinctUsers'),
      });
    }
    pageToken = body?.nextPageToken || undefined;
    if (!pageToken) {
      break;
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || (a.version ?? '').localeCompare(b.version ?? ''));
}

const PLAY_ISSUE_KINDS: Record<string, StabilityIssueKind> = { CRASH: 'crash', ANR: 'anr', NON_FATAL: 'non_fatal' };

/**
 * The app's error issues as Play groups them, most reported first.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param deps - The network and clock.
 * @param limit - How many.
 */
export async function playErrorIssues(credentials: GooglePlayCredentials, packageName: string, deps: PlayDeps = {}, limit = 20): Promise<StabilityIssue[]> {
  const url = new URL(`${PLAY_REPORTING_API}/apps/${encodeURIComponent(checkedPackage(packageName))}/errorIssues:search`);
  url.searchParams.set('pageSize', '100');
  type Issue = { name?: string; type?: string; cause?: string; location?: string; errorReportCount?: string; distinctUsers?: string; firstAppVersion?: { versionCode?: string }; lastAppVersion?: { versionCode?: string }; lastErrorReportTime?: string; issueUri?: string };
  const body = await playRequest<{ errorIssues?: Issue[] } | null>(credentials, { url: url.toString(), scope: PLAY_SCOPES.reporting, what: 'the app\'s error issues' }, deps);
  const count = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);
  return (body?.errorIssues ?? [])
    .map((issue): StabilityIssue => ({
      id: issue.name ?? '',
      kind: PLAY_ISSUE_KINDS[issue.type ?? ''] ?? 'other',
      title: issue.cause || issue.type || 'Unknown error',
      location: issue.location || null,
      reports: count(issue.errorReportCount),
      users: count(issue.distinctUsers),
      weight: null,
      versions: issue.firstAppVersion || issue.lastAppVersion ? { first: issue.firstAppVersion?.versionCode ?? null, last: issue.lastAppVersion?.versionCode ?? null } : null,
      lastSeen: issue.lastErrorReportTime ?? null,
      url: issue.issueUri?.startsWith('https://play.google.com/') ? issue.issueUri : null,
    }))
    .sort((a, b) => (b.reports ?? 0) - (a.reports ?? 0))
    .slice(0, limit);
}

/**
 * The vitals anomalies Play detected for the app.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param deps - The network and clock.
 */
export async function playAnomalies(credentials: GooglePlayCredentials, packageName: string, deps: PlayDeps = {}): Promise<StabilityAnomaly[]> {
  type Anomaly = { name?: string; metricSet?: string; metric?: PlayMetricValue; dimensions?: Array<{ dimension?: string; stringValue?: string; int64Value?: string }>; timelineSpec?: { startTime?: PlayDate; endTime?: PlayDate } };
  const body = await playRequest<{ anomalies?: Anomaly[] } | null>(credentials, { url: `${PLAY_REPORTING_API}/apps/${encodeURIComponent(checkedPackage(packageName))}/anomalies?pageSize=50`, scope: PLAY_SCOPES.reporting, what: 'the app\'s vitals anomalies' }, deps);
  return (body?.anomalies ?? []).map(a => ({
    id: a.name ?? '',
    metric: a.metric?.metric ?? a.metricSet?.split('/').pop() ?? 'unknown',
    scope: (a.dimensions ?? []).map(d => `${d.dimension}=${d.stringValue ?? d.int64Value ?? ''}`).join(', ') || null,
    from: playDay(a.timelineSpec?.startTime),
    to: playDay(a.timelineSpec?.endTime),
  }));
}

const STORAGE_API = 'https://storage.googleapis.com/storage/v1/b';

/**
 * The reports bucket, or why there is none, in words that say how to add it.
 * @param credentials - The service account.
 */
function bucketOf(credentials: GooglePlayCredentials): string {
  if (!credentials.reportsBucket) {
    throw new VendorRequestError('The Google Play credential has no reports bucket, so installs, ratings and earnings are not read. Add it on the credential: Play Console → Download reports → Copy Cloud Storage URI (gs://pubsite_prod_…).', null, false);
  }
  return credentials.reportsBucket;
}

/**
 * One file from the reports bucket, or null when it is not there (a month
 * with no data, or one not written yet).
 * @param credentials - The service account.
 * @param object - The file's path in the bucket.
 * @param deps - The network and clock.
 */
export async function playReportFile(credentials: GooglePlayCredentials, object: string, deps: PlayDeps = {}): Promise<Uint8Array | null> {
  const url = `${STORAGE_API}/${encodeURIComponent(bucketOf(credentials))}/o/${encodeURIComponent(object)}?alt=media`;
  const token = await serviceAccountToken(credentials, [PLAY_SCOPES.reports], { vendor: VENDOR, fetch: deps.fetch, now: deps.now?.() });
  const doFetch = deps.fetch ?? ((u: string, init?: RequestInit) => fetch(u, init));
  let response: Response;
  try {
    response = await doFetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new VendorRequestError(`Google Cloud Storage could not be reached for ${object}. Try again later.`, null, true);
  }
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw vendorFailure('Google Play\'s reports bucket', object, response.status, await response.json().catch(() => null));
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * The names of the files in the reports bucket that start with `prefix`.
 * @param credentials - The service account.
 * @param prefix - The path prefix: `earnings/earnings_202611`.
 * @param deps - The network and clock.
 */
export async function playReportNames(credentials: GooglePlayCredentials, prefix: string, deps: PlayDeps = {}): Promise<string[]> {
  const url = `${STORAGE_API}/${encodeURIComponent(bucketOf(credentials))}/o?prefix=${encodeURIComponent(prefix)}&fields=items(name)`;
  const token = await serviceAccountToken(credentials, [PLAY_SCOPES.reports], { vendor: VENDOR, fetch: deps.fetch, now: deps.now?.() });
  const body = await vendorJson<{ items?: Array<{ name?: string }> } | null>({ vendor: 'Google Play\'s reports bucket', what: `the files under ${prefix}`, url, init: { headers: { authorization: `Bearer ${token}` }, redirect: 'error' }, fetch: deps.fetch, sleep: deps.sleep });
  return (body?.items ?? []).map(i => i.name ?? '').filter(Boolean);
}

/**
 * One month's installs and ratings by day, from the bucket's overview files.
 * Either is null when Play has not written it.
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param month - YYYYMM.
 * @param deps - The network and clock.
 */
export async function playMonthStats(credentials: GooglePlayCredentials, packageName: string, month: string, deps: PlayDeps = {}): Promise<{ installs: DownloadsDay[] | null; ratings: Array<{ date: string; daily: number | null; total: number | null }> | null }> {
  const pkg = checkedPackage(packageName);
  const [installs, ratings] = await Promise.all([
    playReportFile(credentials, `stats/installs/installs_${pkg}_${month}_overview.csv`, deps),
    playReportFile(credentials, `stats/ratings/ratings_${pkg}_${month}_overview.csv`, deps),
  ]);
  return {
    installs: installs
      ? reportRows(reportText(installs), ',').map(row => ({
          date: row.Date ?? '',
          downloads: cellNumber(row['Daily User Installs']) ?? cellNumber(row['Daily Device Installs']),
          redownloads: null,
          updates: cellNumber(row['Daily Device Upgrades']),
          uninstalls: cellNumber(row['Daily User Uninstalls']) ?? cellNumber(row['Daily Device Uninstalls']),
          activeDevices: cellNumber(row['Active Device Installs']),
        })).filter(d => d.date)
      : null,
    ratings: ratings
      ? reportRows(reportText(ratings), ',').map(row => ({ date: row.Date ?? '', daily: cellNumber(row['Daily Average Rating']), total: cellNumber(row['Total Average Rating']) })).filter(r => r.date)
      : null,
  };
}

/**
 * What the app earned in one closed month, by the currency Google pays in,
 * from that month's earnings files. Null when the month's earnings are not
 * written yet (Google writes them early in the next month).
 * @param credentials - The service account.
 * @param packageName - The Android package name.
 * @param month - YYYYMM.
 * @param deps - The network and clock.
 */
export async function playMonthEarnings(credentials: GooglePlayCredentials, packageName: string, month: string, deps: PlayDeps = {}): Promise<Array<{ currency: string; amount: number }> | null> {
  const pkg = checkedPackage(packageName);
  const names = await playReportNames(credentials, `earnings/earnings_${month}`, deps);
  if (names.length === 0) {
    return null;
  }
  const items: Array<{ currency: string; amount: number }> = [];
  for (const name of names) {
    const zipped = await playReportFile(credentials, name, deps);
    if (!zipped) {
      continue;
    }
    for (const file of Object.values(unzipSync(zipped))) {
      for (const row of reportRows(reportText(file), ',')) {
        if (row['Product id'] === pkg) {
          items.push({ currency: row['Merchant Currency'] ?? '', amount: cellNumber(row['Amount (Merchant Currency)']) ?? 0 });
        }
      }
    }
  }
  return items;
}
