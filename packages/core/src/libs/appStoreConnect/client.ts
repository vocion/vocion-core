/**
 * App Store Connect API — the base every App Store read and write calls
 * through.
 *
 * Apple authenticates the API with a team API key: an issuer ID, a key ID and
 * a `.p8` private key that signs a short-lived ES256 token per request
 * (https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests).
 * There is no login and no token to exchange, so nothing is cached: signing
 * costs less than the round trip, and a replaced key takes effect on the next
 * call.
 *
 * Every call stays on `api.appstoreconnect.apple.com` under a versioned path
 * (`/v1/…`), a "next page" link is followed only on that host, and redirects
 * are refused, so the token never goes anywhere a response pointed.
 */

import type { AppBuild, AppRelease, ReleaseRollout } from '@/libs/appStores/releases';
import type { AppReview } from '@/libs/appStores/reviews';
import type { AppRatings, DownloadsDay } from '@/libs/appStores/sales';
import type { StabilityIssue, StabilityIssueKind, TesterCrash } from '@/libs/appStores/stability';
import type { FetchLike } from '@/libs/connectors/vendorHttp';
import { Buffer } from 'node:buffer';
import { createPrivateKey, sign } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { appleReleaseState } from '@/libs/appStores/releases';
import { cellNumber, reportRows } from '@/libs/appStores/sales';
import { pemKey } from '@/libs/connectors/pem';
import { sameHost, vendorFailure, vendorJson, vendorMessage, VendorRequestError } from '@/libs/connectors/vendorHttp';
import { logger } from '@/libs/Logger';

export const ASC_API = 'https://api.appstoreconnect.apple.com';
const VENDOR = 'App Store Connect';
/** Apple refuses a token that lives longer than 20 minutes. */
const TOKEN_LIFETIME_SECONDS = 15 * 60;

export type AppStoreConnectCredentials = {
  issuerId: string;
  keyId: string;
  privateKey: string;
  /** The account's vendor number, which the sales reports are read by. Optional: without it, sales are not read. */
  vendorNumber?: string;
};

/** The network and clock, injected in tests. */
export type AscDeps = { fetch?: FetchLike; now?: () => number; sleep?: (ms: number) => Promise<void> };

const ISSUER_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const KEY_ID = /^[A-Z0-9]{10}$/;

/**
 * The credential's values as an App Store Connect key, or what is wrong with
 * them in words a person acts on.
 * @param bag - The decrypted credential values.
 */
export function appStoreConnectCredentialsFrom(bag: Record<string, unknown> | null | undefined): { ok: true; credentials: AppStoreConnectCredentials } | { ok: false; message: string } {
  const read = (key: string) => (typeof bag?.[key] === 'string' ? (bag[key] as string).trim() : '');
  const issuerId = read('issuerId');
  const keyId = read('keyId').toUpperCase();
  const raw = read('privateKey');
  const missing = [!issuerId && 'issuer ID', !keyId && 'key ID', !raw && 'private key'].filter(Boolean);
  if (missing.length > 0) {
    return { ok: false, message: `The App Store Connect credential is missing its ${missing.join(', ')}. All three are on App Store Connect → Users and Access → Integrations → App Store Connect API.` };
  }
  if (!ISSUER_ID.test(issuerId)) {
    return { ok: false, message: 'The App Store Connect issuer ID should look like 57246542-96fe-1a63-e053-0824d011072a. It is shown above the list of team keys.' };
  }
  if (!KEY_ID.test(keyId)) {
    return { ok: false, message: 'The App Store Connect key ID should be 10 letters and digits, like 2X9R4HXF34. It is in the key\'s row, and in the name of the .p8 file (AuthKey_<key ID>.p8).' };
  }
  // However it was pasted: a one-line input drops the .p8 file's line breaks.
  const privateKey = pemKey(raw);
  if (!privateKey || !privateKey.startsWith('-----BEGIN PRIVATE KEY-----')) {
    return { ok: false, message: 'The App Store Connect private key should be the whole .p8 file, beginning -----BEGIN PRIVATE KEY-----.' };
  }
  const vendorNumber = read('vendorNumber');
  if (vendorNumber && !/^\d{5,12}$/.test(vendorNumber)) {
    return { ok: false, message: 'The App Store Connect vendor number should be digits, like 85000000. It is at the top left of Payments and Financial Reports.' };
  }
  return { ok: true, credentials: { issuerId, keyId, privateKey, ...(vendorNumber ? { vendorNumber } : {}) } };
}

/**
 * A signed token for one request.
 * @param credentials - The key.
 * @param now - The clock, in ms.
 * @throws {VendorRequestError} When the stored key cannot sign.
 */
export function appStoreConnectToken(credentials: AppStoreConnectCredentials, now: number = Date.now()): string {
  const issuedAt = Math.floor(now / 1000);
  const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64url');
  const header = b64(JSON.stringify({ alg: 'ES256', kid: credentials.keyId, typ: 'JWT' }));
  const claims = b64(JSON.stringify({ iss: credentials.issuerId, iat: issuedAt, exp: issuedAt + TOKEN_LIFETIME_SECONDS, aud: 'appstoreconnect-v1' }));
  try {
    const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: createPrivateKey(credentials.privateKey), dsaEncoding: 'ieee-p1363' });
    return `${header}.${claims}.${b64(signature)}`;
  } catch (cause) {
    // The crypto error can quote key material, so it is logged without it and replaced.
    logger.error('app store connect: the stored private key could not sign', { reason: cause instanceof Error ? cause.name : 'unknown' });
    throw new VendorRequestError('The stored App Store Connect private key could not sign a request. Paste the whole .p8 file again.', null, true);
  }
}

/** One JSON:API resource. */
export type AscResource = {
  type: string;
  id: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { type: string; id: string } | Array<{ type: string; id: string }> | null }>;
};

/** One page of a JSON:API answer. */
export type AscPage = {
  data: AscResource[];
  included?: AscResource[];
  links?: { next?: string };
  meta?: { paging?: { total?: number; limit?: number } };
};

export type AscCall = {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** A versioned API path, `/v1/apps`. */
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** What is being read or written, for the error sentence: "the app's reviews". */
  what: string;
};

/**
 * The URL of a call, refused unless it stays on the API host under a
 * versioned path once `..` and encoded dots are resolved.
 * @param path - The API path, or a full URL the API returned.
 * @param query - The query string.
 */
export function ascUrl(path: string, query?: AscCall['query']): URL {
  const url = new URL(path, ASC_API);
  if (url.origin !== ASC_API || !/^\/v\d+\/[^/]/.test(url.pathname)) {
    throw new VendorRequestError(`Refused an App Store Connect call outside ${ASC_API}/v<n>/.`, null, false);
  }
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

/**
 * One call to the App Store Connect API, with a freshly signed token.
 * @param credentials - The key.
 * @param call - What to call.
 * @param deps - The network and clock.
 * @throws {VendorRequestError} On a refused key, a missing permission, a timeout or any non-2xx answer, in Apple's own words.
 */
export async function ascRequest<T = unknown>(credentials: AppStoreConnectCredentials, call: AscCall, deps: AscDeps = {}): Promise<T> {
  const url = ascUrl(call.path, call.query);
  const headers: Record<string, string> = {
    authorization: `Bearer ${appStoreConnectToken(credentials, deps.now?.())}`,
    accept: 'application/json',
  };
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
 * Every page of a list, following Apple's own "next" links on the API host.
 * @param credentials - The key.
 * @param call - The first page's call.
 * @param deps - The network and clock.
 * @param maxPages - Where to stop; the caller learns it stopped from `truncated` on the last page.
 * @yields {AscPage} Each page, with `truncated` set on the last one read when the cap stopped the walk.
 */
export async function* ascPages(credentials: AppStoreConnectCredentials, call: AscCall, deps: AscDeps = {}, maxPages = 500): AsyncGenerator<AscPage & { truncated: boolean }> {
  let next: string | null = ascUrl(call.path, call.query).toString();
  for (let page = 1; next; page += 1) {
    const body: AscPage | null = await ascRequest<AscPage>(credentials, { path: next, what: call.what }, deps);
    const nextLink: string | undefined = body?.links?.next;
    const following: string | null = typeof nextLink === 'string' && nextLink !== '' ? nextLink : null;
    if (following && !sameHost(following, ASC_API)) {
      throw new VendorRequestError(`App Store Connect pointed the next page of ${call.what} at another host, so it was not followed.`, null, false);
    }
    const truncated: boolean = following !== null && page >= maxPages;
    yield { data: body?.data ?? [], included: body?.included, links: body?.links, meta: body?.meta, truncated };
    next = truncated ? null : following;
  }
}

/** What a review read asks for: the review's fields and its response's. */
const REVIEW_FIELDS = {
  'include': 'response',
  'fields[customerReviews]': 'rating,title,body,reviewerNickname,createdDate,territory,response',
  'fields[customerReviewResponses]': 'responseBody,lastModifiedDate,state',
};

export type AscApp = { id: string; name: string | null; bundleId: string; sku: string | null };

function appOf(resource: AscResource): AscApp {
  const a = resource.attributes ?? {};
  return {
    id: resource.id,
    name: typeof a.name === 'string' ? a.name : null,
    bundleId: typeof a.bundleId === 'string' ? a.bundleId : '',
    sku: typeof a.sku === 'string' ? a.sku : null,
  };
}

/**
 * The apps this key can see, up to 200: Test connection lists them so a wrong
 * bundle ID shows its neighbours.
 * @param credentials - The key.
 * @param deps - The network and clock.
 */
export async function listAscApps(credentials: AppStoreConnectCredentials, deps: AscDeps = {}): Promise<AscApp[]> {
  const body = await ascRequest<AscPage>(credentials, { path: '/v1/apps', query: { 'fields[apps]': 'name,bundleId,sku', 'limit': 200, 'sort': 'name' }, what: 'the list of apps' }, deps);
  return (body?.data ?? []).map(appOf);
}

/**
 * The app with this bundle ID, or null when the key sees none.
 * @param credentials - The key.
 * @param bundleId - The app's bundle ID.
 * @param deps - The network and clock.
 */
export async function findAscApp(credentials: AppStoreConnectCredentials, bundleId: string, deps: AscDeps = {}): Promise<AscApp | null> {
  const body = await ascRequest<AscPage>(credentials, { path: '/v1/apps', query: { 'filter[bundleId]': bundleId, 'fields[apps]': 'name,bundleId,sku', 'limit': 10 }, what: `the app ${bundleId}` }, deps);
  const match = (body?.data ?? []).map(appOf).find(app => app.bundleId === bundleId);
  return match ?? null;
}

/**
 * A date out of an attribute, or null.
 * @param value - The attribute.
 */
function dateOf(value: unknown): Date | null {
  if (typeof value !== 'string') {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * One review and its response, from a page that included the responses.
 * @param resource - The `customerReviews` resource.
 * @param included - The page's included resources.
 */
export function ascReviewOf(resource: AscResource, included: readonly AscResource[]): AppReview {
  const a = resource.attributes ?? {};
  const link = resource.relationships?.response?.data;
  const responseRef = link && !Array.isArray(link) ? link : null;
  const response = responseRef ? included.find(r => r.type === 'customerReviewResponses' && r.id === responseRef.id) : undefined;
  const r = response?.attributes ?? {};
  return {
    store: 'app-store',
    id: resource.id,
    rating: typeof a.rating === 'number' ? a.rating : 0,
    title: typeof a.title === 'string' && a.title.trim() ? a.title : null,
    body: typeof a.body === 'string' ? a.body : '',
    author: typeof a.reviewerNickname === 'string' && a.reviewerNickname.trim() ? a.reviewerNickname : null,
    territory: typeof a.territory === 'string' ? a.territory : null,
    language: null,
    appVersion: null,
    device: null,
    writtenAt: dateOf(a.createdDate),
    reply: response && typeof r.responseBody === 'string'
      ? { id: response.id, body: r.responseBody, updatedAt: dateOf(r.lastModifiedDate), state: typeof r.state === 'string' ? r.state : null }
      : null,
  };
}

/**
 * The app's reviews, newest first, each with its response. With `since`, the
 * walk stops at the first review written before it, so an incremental run
 * reads only what is new.
 * @param credentials - The key.
 * @param appId - Apple's numeric app id.
 * @param opts - Where to stop.
 * @param opts.since - Stop at reviews written before this.
 * @param opts.onTruncated - Told when the page cap stopped the walk before the end.
 * @param deps - The network and clock.
 * @yields {AppReview} Each review, newest first.
 */
export async function* ascReviews(credentials: AppStoreConnectCredentials, appId: string, opts: { since?: Date | null; onTruncated?: () => void } = {}, deps: AscDeps = {}): AsyncGenerator<AppReview> {
  const pages = ascPages(credentials, {
    path: `/v1/apps/${encodeURIComponent(appId)}/customerReviews`,
    query: { sort: '-createdDate', limit: 200, ...REVIEW_FIELDS },
    what: 'the app\'s reviews',
  }, deps);
  for await (const page of pages) {
    for (const resource of page.data) {
      const review = ascReviewOf(resource, page.included ?? []);
      if (opts.since && review.writtenAt && review.writtenAt < opts.since) {
        return;
      }
      yield review;
    }
    if (page.truncated) {
      opts.onTruncated?.();
    }
  }
}

/** The longest reply Apple accepts. */
export const APP_STORE_REPLY_MAX = 5970;

/**
 * One review as it stands now, with its response, or null when Apple has no
 * such review.
 * @param credentials - The key.
 * @param reviewId - The review's id.
 * @param deps - The network and clock.
 */
export async function ascReview(credentials: AppStoreConnectCredentials, reviewId: string, deps: AscDeps = {}): Promise<AppReview | null> {
  try {
    const body = await ascRequest<{ data?: AscResource; included?: AscResource[] } | null>(credentials, { path: `/v1/customerReviews/${encodeURIComponent(reviewId)}`, query: REVIEW_FIELDS, what: `review ${reviewId}` }, deps);
    return body?.data ? ascReviewOf(body.data, body.included ?? []) : null;
  } catch (err) {
    if (err instanceof VendorRequestError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

/**
 * Write the developer's public reply to a review. Apple replaces a reply that
 * is already there, and publishes it after its own check (`PENDING_PUBLISH`,
 * then `PUBLISHED`).
 * @param credentials - The key.
 * @param reviewId - The review's id.
 * @param text - The reply.
 * @param deps - The network and clock.
 */
export async function ascReply(credentials: AppStoreConnectCredentials, reviewId: string, text: string, deps: AscDeps = {}): Promise<{ id: string; body: string; updatedAt: Date | null; state: string | null }> {
  const body = await ascRequest<{ data?: AscResource } | null>(credentials, {
    method: 'POST',
    path: '/v1/customerReviewResponses',
    body: { data: { type: 'customerReviewResponses', attributes: { responseBody: text }, relationships: { review: { data: { type: 'customerReviews', id: reviewId } } } } },
    what: `a reply to review ${reviewId}`,
  }, deps);
  const created = body?.data;
  if (!created?.id) {
    throw new VendorRequestError('App Store Connect accepted the reply but did not say which response it made.', null, false);
  }
  const a = created.attributes ?? {};
  return { id: created.id, body: typeof a.responseBody === 'string' ? a.responseBody : text, updatedAt: dateOf(a.lastModifiedDate), state: typeof a.state === 'string' ? a.state : null };
}

/**
 * Delete the developer's reply to a review, which takes it off the App Store.
 * @param credentials - The key.
 * @param responseId - The reply's own id.
 * @param deps - The network and clock.
 */
export async function ascDeleteReply(credentials: AppStoreConnectCredentials, responseId: string, deps: AscDeps = {}): Promise<void> {
  await ascRequest(credentials, { method: 'DELETE', path: `/v1/customerReviewResponses/${encodeURIComponent(responseId)}`, what: `reply ${responseId}` }, deps);
}

/**
 * The resources a relationship points at, from a page's included list.
 * @param resource - The resource holding the relationship.
 * @param name - The relationship's name.
 * @param included - The page's included resources.
 */
function related(resource: AscResource, name: string, included: readonly AscResource[]): AscResource[] {
  const link = resource.relationships?.[name]?.data;
  const refs = Array.isArray(link) ? link : link ? [link] : [];
  return refs.map(ref => included.find(r => r.type === ref.type && r.id === ref.id)).filter((r): r is AscResource => r !== undefined);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

const PHASED_STATES: Record<string, ReleaseRollout['state']> = { INACTIVE: 'scheduled', ACTIVE: 'active', PAUSED: 'paused', COMPLETE: 'complete' };

/**
 * The app's App Store versions, newest first: where each stands, its build,
 * its phased release and its "What's New".
 * @param credentials - The key.
 * @param appId - Apple's numeric app id.
 * @param deps - The network and clock.
 * @param limit - How many versions.
 */
export async function ascVersions(credentials: AppStoreConnectCredentials, appId: string, deps: AscDeps = {}, limit = 10): Promise<AppRelease[]> {
  const body = await ascRequest<AscPage | null>(credentials, {
    path: `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions`,
    query: {
      'limit': limit,
      'include': 'build,appStoreVersionPhasedRelease,appStoreVersionLocalizations',
      'fields[appStoreVersions]': 'versionString,appStoreState,appVersionState,platform,createdDate,build,appStoreVersionPhasedRelease,appStoreVersionLocalizations',
      'fields[builds]': 'version,uploadedDate',
      'fields[appStoreVersionPhasedReleases]': 'phasedReleaseState,currentDayNumber,startDate',
      'fields[appStoreVersionLocalizations]': 'locale,whatsNew',
      'limit[appStoreVersionLocalizations]': 50,
    },
    what: 'the app\'s versions',
  }, deps);
  const included = body?.included ?? [];
  return (body?.data ?? []).map((version) => {
    const a = version.attributes ?? {};
    const storeState = text(a.appVersionState) ?? text(a.appStoreState) ?? 'UNKNOWN';
    const phased = related(version, 'appStoreVersionPhasedRelease', included)[0];
    const phasedState = text(phased?.attributes?.phasedReleaseState);
    const day = phased?.attributes?.currentDayNumber;
    return {
      id: version.id,
      version: text(a.versionString),
      builds: related(version, 'build', included).map(b => text(b.attributes?.version)).filter((v): v is string => v !== null),
      state: appleReleaseState(storeState, phasedState),
      storeState,
      track: null,
      rollout: phased && phasedState && PHASED_STATES[phasedState]
        ? { state: PHASED_STATES[phasedState], fraction: null, day: typeof day === 'number' ? day : null, handle: phased.id }
        : null,
      releaseNotes: related(version, 'appStoreVersionLocalizations', included)
        .map(l => ({ language: text(l.attributes?.locale) ?? '', text: text(l.attributes?.whatsNew) ?? '' }))
        .filter(n => n.language && n.text),
      createdAt: text(a.createdDate),
    };
  }).sort((x, y) => (y.createdAt ?? '').localeCompare(x.createdAt ?? ''));
}

/**
 * The app's uploaded builds, newest first, with their TestFlight states.
 * @param credentials - The key.
 * @param appId - Apple's numeric app id.
 * @param deps - The network and clock.
 * @param limit - How many builds.
 */
export async function ascBuilds(credentials: AppStoreConnectCredentials, appId: string, deps: AscDeps = {}, limit = 20): Promise<AppBuild[]> {
  const body = await ascRequest<AscPage | null>(credentials, {
    path: '/v1/builds',
    query: {
      'filter[app]': appId,
      'sort': '-uploadedDate',
      'limit': limit,
      'include': 'preReleaseVersion,buildBetaDetail',
      'fields[builds]': 'version,uploadedDate,processingState,expired,preReleaseVersion,buildBetaDetail',
      'fields[preReleaseVersions]': 'version',
      'fields[buildBetaDetails]': 'internalBuildState,externalBuildState',
    },
    what: 'the app\'s builds',
  }, deps);
  const included = body?.included ?? [];
  return (body?.data ?? []).map((build) => {
    const a = build.attributes ?? {};
    const beta = related(build, 'buildBetaDetail', included)[0]?.attributes;
    return {
      id: build.id,
      version: text(related(build, 'preReleaseVersion', included)[0]?.attributes?.version),
      build: text(a.version) ?? build.id,
      uploadedAt: text(a.uploadedDate),
      state: text(a.processingState) ?? 'UNKNOWN',
      expired: typeof a.expired === 'boolean' ? a.expired : null,
      testflight: beta ? { internal: text(beta.internalBuildState), external: text(beta.externalBuildState) } : null,
      tracks: [],
    };
  });
}

export type AscBetaGroup = { id: string; name: string; internal: boolean; publicLink: string | null };

/**
 * The app's TestFlight groups.
 * @param credentials - The key.
 * @param appId - Apple's numeric app id.
 * @param deps - The network and clock.
 */
export async function ascBetaGroups(credentials: AppStoreConnectCredentials, appId: string, deps: AscDeps = {}): Promise<AscBetaGroup[]> {
  const body = await ascRequest<AscPage | null>(credentials, {
    path: `/v1/apps/${encodeURIComponent(appId)}/betaGroups`,
    query: { 'limit': 50, 'fields[betaGroups]': 'name,isInternalGroup,publicLinkEnabled,publicLink' },
    what: 'the app\'s TestFlight groups',
  }, deps);
  return (body?.data ?? []).map((group) => {
    const a = group.attributes ?? {};
    return { id: group.id, name: text(a.name) ?? group.id, internal: a.isInternalGroup === true, publicLink: a.publicLinkEnabled === true ? text(a.publicLink) : null };
  });
}

/** The phased release states a person can set: pause, resume, or release to everyone now. */
export type PhasedReleaseTarget = 'PAUSED' | 'ACTIVE' | 'COMPLETE';

/**
 * Pause, resume or complete a version's seven-day phased release. Complete
 * releases it to every user at once and cannot be taken back.
 * @param credentials - The key.
 * @param phasedReleaseId - The phased release's id.
 * @param target - The state to set.
 * @param deps - The network and clock.
 */
export async function ascSetPhasedRelease(credentials: AppStoreConnectCredentials, phasedReleaseId: string, target: PhasedReleaseTarget, deps: AscDeps = {}): Promise<string> {
  const body = await ascRequest<{ data?: AscResource } | null>(credentials, {
    method: 'PATCH',
    path: `/v1/appStoreVersionPhasedReleases/${encodeURIComponent(phasedReleaseId)}`,
    body: { data: { type: 'appStoreVersionPhasedReleases', id: phasedReleaseId, attributes: { phasedReleaseState: target } } },
    what: 'the phased release',
  }, deps);
  return text(body?.data?.attributes?.phasedReleaseState) ?? target;
}

/**
 * Release a version Apple approved and is holding for the developer
 * (`PENDING_DEVELOPER_RELEASE`). It goes on sale, or starts its phased
 * release, and cannot be taken back.
 * @param credentials - The key.
 * @param versionId - The version's id.
 * @param deps - The network and clock.
 */
export async function ascReleaseVersion(credentials: AppStoreConnectCredentials, versionId: string, deps: AscDeps = {}): Promise<void> {
  await ascRequest(credentials, {
    method: 'POST',
    path: '/v1/appStoreVersionReleaseRequests',
    body: { data: { type: 'appStoreVersionReleaseRequests', relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } } } } },
    what: 'the release of the version',
  }, deps);
}

export type AscLocalization = { id: string; locale: string; whatsNew: string | null };

/**
 * A version's localizations, with their "What's New".
 * @param credentials - The key.
 * @param versionId - The version's id.
 * @param deps - The network and clock.
 */
export async function ascVersionLocalizations(credentials: AppStoreConnectCredentials, versionId: string, deps: AscDeps = {}): Promise<AscLocalization[]> {
  const body = await ascRequest<AscPage | null>(credentials, {
    path: `/v1/appStoreVersions/${encodeURIComponent(versionId)}/appStoreVersionLocalizations`,
    query: { 'limit': 50, 'fields[appStoreVersionLocalizations]': 'locale,whatsNew' },
    what: 'the version\'s localizations',
  }, deps);
  return (body?.data ?? []).map(l => ({ id: l.id, locale: text(l.attributes?.locale) ?? '', whatsNew: typeof l.attributes?.whatsNew === 'string' ? l.attributes.whatsNew : null }));
}

/** The longest "What's New" Apple accepts. */
export const APP_STORE_NOTES_MAX = 4000;

/**
 * Set one localization's "What's New". Apple takes it only while the version
 * can still be edited (before it is submitted, or after it was rejected).
 * @param credentials - The key.
 * @param localizationId - The localization's id.
 * @param whatsNew - The text.
 * @param deps - The network and clock.
 */
export async function ascSetWhatsNew(credentials: AppStoreConnectCredentials, localizationId: string, whatsNew: string, deps: AscDeps = {}): Promise<void> {
  await ascRequest(credentials, {
    method: 'PATCH',
    path: `/v1/appStoreVersionLocalizations/${encodeURIComponent(localizationId)}`,
    body: { data: { type: 'appStoreVersionLocalizations', id: localizationId, attributes: { whatsNew } } },
    what: 'the version\'s What\'s New',
  }, deps);
}

/**
 * Submit a version for App Review: a review submission for the app's
 * platform, the version added to it, then submitted. Returns the submission's
 * id, which `ascCancelReviewSubmission` takes back while it waits.
 * @param credentials - The key.
 * @param appId - Apple's numeric app id.
 * @param versionId - The version's id.
 * @param deps - The network and clock.
 */
export async function ascSubmitForReview(credentials: AppStoreConnectCredentials, appId: string, versionId: string, deps: AscDeps = {}): Promise<string> {
  const version = await ascRequest<{ data?: AscResource } | null>(credentials, { path: `/v1/appStoreVersions/${encodeURIComponent(versionId)}`, query: { 'fields[appStoreVersions]': 'platform' }, what: 'the version' }, deps);
  const platform = text(version?.data?.attributes?.platform) ?? 'IOS';
  const submission = await ascRequest<{ data?: AscResource } | null>(credentials, {
    method: 'POST',
    path: '/v1/reviewSubmissions',
    body: { data: { type: 'reviewSubmissions', attributes: { platform }, relationships: { app: { data: { type: 'apps', id: appId } } } } },
    what: 'a review submission',
  }, deps);
  const submissionId = submission?.data?.id;
  if (!submissionId) {
    throw new VendorRequestError('App Store Connect opened a review submission but did not say which.', null, false);
  }
  await ascRequest(credentials, {
    method: 'POST',
    path: '/v1/reviewSubmissionItems',
    body: { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: submissionId } }, appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } } } } },
    what: 'the version on the review submission',
  }, deps);
  await ascRequest(credentials, {
    method: 'PATCH',
    path: `/v1/reviewSubmissions/${encodeURIComponent(submissionId)}`,
    body: { data: { type: 'reviewSubmissions', id: submissionId, attributes: { submitted: true } } },
    what: 'the review submission',
  }, deps);
  return submissionId;
}

/**
 * Take a submission back out of App Review while it is still waiting.
 * @param credentials - The key.
 * @param submissionId - The review submission's id.
 * @param deps - The network and clock.
 */
export async function ascCancelReviewSubmission(credentials: AppStoreConnectCredentials, submissionId: string, deps: AscDeps = {}): Promise<void> {
  await ascRequest(credentials, {
    method: 'PATCH',
    path: `/v1/reviewSubmissions/${encodeURIComponent(submissionId)}`,
    body: { data: { type: 'reviewSubmissions', id: submissionId, attributes: { canceled: true } } },
    what: 'the review submission',
  }, deps);
}

/**
 * Add a build to a TestFlight group, or take it out.
 * @param credentials - The key.
 * @param groupId - The group's id.
 * @param buildId - The build's id.
 * @param add - True to add, false to remove.
 * @param deps - The network and clock.
 */
export async function ascGroupBuild(credentials: AppStoreConnectCredentials, groupId: string, buildId: string, add: boolean, deps: AscDeps = {}): Promise<void> {
  await ascRequest(credentials, {
    method: add ? 'POST' : 'DELETE',
    path: `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds`,
    body: { data: [{ type: 'builds', id: buildId }] },
    what: add ? 'the build on the TestFlight group' : 'the build\'s removal from the TestFlight group',
  }, deps);
}

/**
 * Invite a person to a TestFlight group: a new tester is created and emailed
 * an invitation; one who already tests another app of the account is added
 * to the group. Returns the tester's id.
 * @param credentials - The key.
 * @param groupId - The group's id.
 * @param person - Who.
 * @param person.email - Their email address.
 * @param person.firstName - Their first name, when known.
 * @param person.lastName - Their last name, when known.
 * @param deps - The network and clock.
 */
export async function ascInviteTester(credentials: AppStoreConnectCredentials, groupId: string, person: { email: string; firstName?: string; lastName?: string }, deps: AscDeps = {}): Promise<{ testerId: string; existing: boolean }> {
  const found = await ascRequest<AscPage | null>(credentials, { path: '/v1/betaTesters', query: { 'filter[email]': person.email, 'limit': 1, 'fields[betaTesters]': 'email' }, what: 'the tester' }, deps);
  const existing = found?.data?.[0]?.id;
  if (existing) {
    await ascRequest(credentials, {
      method: 'POST',
      path: `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/betaTesters`,
      body: { data: [{ type: 'betaTesters', id: existing }] },
      what: 'the tester on the TestFlight group',
    }, deps);
    return { testerId: existing, existing: true };
  }
  const created = await ascRequest<{ data?: AscResource } | null>(credentials, {
    method: 'POST',
    path: '/v1/betaTesters',
    body: { data: { type: 'betaTesters', attributes: { email: person.email, ...(person.firstName ? { firstName: person.firstName } : {}), ...(person.lastName ? { lastName: person.lastName } : {}) }, relationships: { betaGroups: { data: [{ type: 'betaGroups', id: groupId }] } } } },
    what: 'the tester\'s invitation',
  }, deps);
  if (!created?.data?.id) {
    throw new VendorRequestError('App Store Connect invited the tester but did not say which.', null, false);
  }
  return { testerId: created.data.id, existing: false };
}

/**
 * Take a tester out of a TestFlight group. They keep any other group.
 * @param credentials - The key.
 * @param groupId - The group's id.
 * @param testerId - The tester's id.
 * @param deps - The network and clock.
 */
export async function ascRemoveTester(credentials: AppStoreConnectCredentials, groupId: string, testerId: string, deps: AscDeps = {}): Promise<void> {
  await ascRequest(credentials, {
    method: 'DELETE',
    path: `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/betaTesters`,
    body: { data: [{ type: 'betaTesters', id: testerId }] },
    what: 'the tester\'s removal from the TestFlight group',
  }, deps);
}

const DIAGNOSTIC_KINDS: Record<string, StabilityIssueKind> = { HANGS: 'hang', DISK_WRITES: 'disk_writes', LAUNCHES: 'launch' };

/**
 * Xcode's diagnostics for one build: hangs, disk writes and slow launches,
 * each a code signature with its share of the build's reports.
 * @param credentials - The key.
 * @param buildId - The build's id.
 * @param deps - The network and clock.
 * @param limit - How many signatures.
 */
export async function ascDiagnostics(credentials: AppStoreConnectCredentials, buildId: string, deps: AscDeps = {}, limit = 20): Promise<StabilityIssue[]> {
  const body = await ascRequest<AscPage | null>(credentials, {
    path: `/v1/builds/${encodeURIComponent(buildId)}/diagnosticSignatures`,
    query: { 'limit': limit, 'fields[diagnosticSignatures]': 'diagnosticType,signature,weight' },
    what: 'the build\'s diagnostics',
  }, deps);
  return (body?.data ?? []).map((d) => {
    const a = d.attributes ?? {};
    return {
      id: d.id,
      kind: DIAGNOSTIC_KINDS[text(a.diagnosticType) ?? ''] ?? 'other',
      title: text(a.signature) ?? 'Unknown signature',
      location: null,
      reports: null,
      users: null,
      weight: typeof a.weight === 'number' ? a.weight : null,
      versions: null,
      lastSeen: null,
      url: null,
    };
  }).sort((x, y) => (y.weight ?? 0) - (x.weight ?? 0));
}

/**
 * The crashes TestFlight testers sent for the app, newest first, with what
 * they wrote. The tester's email is left out.
 * @param credentials - The key.
 * @param appId - Apple's numeric app id.
 * @param deps - The network and clock.
 * @param limit - How many.
 */
export async function ascTesterCrashes(credentials: AppStoreConnectCredentials, appId: string, deps: AscDeps = {}, limit = 20): Promise<TesterCrash[]> {
  const body = await ascRequest<AscPage | null>(credentials, {
    path: `/v1/apps/${encodeURIComponent(appId)}/betaFeedbackCrashSubmissions`,
    query: { 'limit': limit, 'sort': '-createdDate', 'include': 'build', 'fields[builds]': 'version' },
    what: 'the crashes TestFlight testers sent',
  }, deps);
  const included = body?.included ?? [];
  return (body?.data ?? []).map((c) => {
    const a = c.attributes ?? {};
    return {
      id: c.id,
      at: text(a.createdDate),
      comment: text(a.comment),
      device: text(a.deviceModel),
      os: text(a.osVersion),
      build: text(related(c, 'build', included)[0]?.attributes?.version),
    };
  });
}

/**
 * A report file from the API (a gzipped sales report), with the same token,
 * host and path rules as every other call. A 404 comes back with Apple's
 * reason rather than thrown, because "no sales that day" and "not ready yet"
 * are answers, not failures.
 * @param credentials - The key.
 * @param call - What to download.
 * @param deps - The network and clock.
 */
export async function ascDownload(credentials: AppStoreConnectCredentials, call: AscCall, deps: AscDeps = {}): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 404; reason: string }> {
  const url = ascUrl(call.path, call.query);
  const doFetch = deps.fetch ?? ((u: string, init?: RequestInit) => fetch(u, init));
  let response: Response;
  try {
    response = await doFetch(url.toString(), { headers: { authorization: `Bearer ${appStoreConnectToken(credentials, deps.now?.())}`, accept: 'application/a-gzip, application/json' }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    if (err instanceof VendorRequestError) {
      throw err;
    }
    throw new VendorRequestError(`App Store Connect could not be reached for ${call.what}. Try again later.`, null, true);
  }
  if (response.ok) {
    return { ok: true, bytes: new Uint8Array(await response.arrayBuffer()) };
  }
  const body = await response.json().catch(() => null);
  if (response.status === 404) {
    return { ok: false, status: 404, reason: vendorMessage(body) ?? 'Not found.' };
  }
  throw vendorFailure(VENDOR, call.what, response.status, body);
}

/** Apple's product types, by what a person counts them as. */
const DOWNLOAD_TYPES = new Set(['1', '1F', '1T', 'F1', '1E', '1EP', '1EU']);
const REDOWNLOAD_TYPES = new Set(['3', '3F', '3T', 'F3']);
const UPDATE_TYPES = new Set(['7', '7F', '7T', 'F7']);

export type AscSalesDay = DownloadsDay & { proceeds: Array<{ currency: string; amount: number }>; inAppUnits: number };

/**
 * One day of the account's sales report, narrowed to one app: its downloads,
 * re-downloads and updates, its in-app purchase units, and what it earned.
 * Null when Apple has not made that day's report yet.
 * @param credentials - The key.
 * @param vendorNumber - The account's vendor number (Payments and Financial Reports).
 * @param app - The app: its Apple id, and its SKU, which in-app purchases name as their parent.
 * @param app.id - Apple's numeric app id.
 * @param app.sku - The app's SKU.
 * @param date - YYYY-MM-DD.
 * @param deps - The network and clock.
 */
export async function ascSalesDay(credentials: AppStoreConnectCredentials, vendorNumber: string, app: { id: string; sku: string | null }, date: string, deps: AscDeps = {}): Promise<AscSalesDay | null> {
  const empty: AscSalesDay = { date, downloads: 0, redownloads: 0, updates: 0, uninstalls: null, activeDevices: null, proceeds: [], inAppUnits: 0 };
  const report = await ascDownload(credentials, {
    path: '/v1/salesReports',
    query: { 'filter[frequency]': 'DAILY', 'filter[reportType]': 'SALES', 'filter[reportSubType]': 'SUMMARY', 'filter[vendorNumber]': vendorNumber, 'filter[reportDate]': date, 'filter[version]': '1_1' },
    what: `the sales report for ${date}`,
  }, deps);
  if (!report.ok) {
    // Apple answers 404 both for a day with no sales and for one not made yet.
    return /no sales/i.test(report.reason) ? empty : null;
  }
  const rows = reportRows(new TextDecoder('utf-8').decode(gunzipSync(report.bytes)), '\t');
  const day = { ...empty, proceeds: [] as Array<{ currency: string; amount: number }> };
  for (const row of rows) {
    const ownApp = row['Apple Identifier'] === app.id;
    const ownPurchase = app.sku !== null && row['Parent Identifier'] === app.sku;
    if (!ownApp && !ownPurchase) {
      continue;
    }
    const type = row['Product Type Identifier'] ?? '';
    const units = cellNumber(row.Units) ?? 0;
    if (ownApp && DOWNLOAD_TYPES.has(type)) {
      day.downloads = (day.downloads ?? 0) + units;
    } else if (ownApp && REDOWNLOAD_TYPES.has(type)) {
      day.redownloads = (day.redownloads ?? 0) + units;
    } else if (ownApp && UPDATE_TYPES.has(type)) {
      day.updates = (day.updates ?? 0) + units;
    } else if (ownPurchase) {
      day.inAppUnits += units;
    }
    const perUnit = cellNumber(row['Developer Proceeds']) ?? 0;
    if (perUnit !== 0) {
      day.proceeds.push({ currency: row['Currency of Proceeds'] ?? '', amount: perUnit * units });
    }
  }
  return day;
}

/**
 * The app's star ratings on one storefront, from Apple's public lookup (no
 * key is sent). All-time and for the current version.
 * @param appId - Apple's numeric app id.
 * @param storefront - A two-letter country code (`us`).
 * @param deps - The network.
 */
export async function appStoreRatings(appId: string, storefront: string, deps: AscDeps = {}): Promise<AppRatings | null> {
  const country = /^[a-z]{2}$/i.test(storefront) ? storefront.toLowerCase() : 'us';
  const body = await vendorJson<{ results?: Array<Record<string, unknown>> } | null>({
    vendor: 'The App Store',
    what: 'the app\'s ratings',
    url: `https://itunes.apple.com/lookup?id=${encodeURIComponent(appId)}&country=${country}`,
    init: { redirect: 'error' },
    fetch: deps.fetch,
  });
  const r = body?.results?.[0];
  if (!r) {
    return null;
  }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    average: num(r.averageUserRating),
    count: num(r.userRatingCount),
    currentVersion: { average: num(r.averageUserRatingForCurrentVersion), count: num(r.userRatingCountForCurrentVersion) },
    storefront: country,
    daily: [],
  };
}
