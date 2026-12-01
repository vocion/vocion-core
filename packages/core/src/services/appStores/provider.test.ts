/**
 * The provider built from real source rows and a fake network: it picks the
 * source asked for (or the only one), names the sources when it cannot pick,
 * finds the App Store app by its bundle ID, and reads stability part by part
 * so one part a store refuses is named in `unread` while the rest answer.
 */
import type { FamilySource } from '@/libs/connectors/families';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServiceAccountTokens } from '@/libs/google/serviceAccount';

const state = vi.hoisted(() => ({ sources: [] as FamilySource[], credentials: {} as Record<string, Record<string, unknown>> }));
vi.mock('@/libs/connectors/families', async (original) => {
  const real = await original<typeof import('@/libs/connectors/families')>();
  return { ...real, familySourcesForOrg: async (_orgId: string, _family: string, slugs?: readonly string[]) => state.sources.filter(s => !slugs?.length || slugs.includes(s.slug)) };
});
vi.mock('@/services/connectors/familyCredentials', () => ({
  familySourceCredentials: async (_orgId: string, source: FamilySource) => state.credentials[source.kind] ?? null,
  noCredentialMessage: (source: FamilySource, vendor: string) => `The ${source.slug} source has no ${vendor} credential stored.`,
}));

const { appStoreProviderFor, appStoreProvidersFor } = await import('./provider');

const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const IOS: FamilySource = { id: 1, slug: 'northwind-ios', kind: 'app-store-connect', config: { bundleIds: ['com.northwind.field'] }, apiTokenId: null };
const ANDROID: FamilySource = { id: 2, slug: 'northwind-android', kind: 'google-play', config: { packageNames: ['com.northwind.field'] }, apiTokenId: null };

/**
 * Apple's and Google's APIs, answered by URL prefix.
 * @param routes - URL prefix to status and body.
 */
function network(routes: Array<[string, number, unknown]>) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.northwind', expires_in: 3600 }), { status: 200 });
    }
    const hit = routes.find(([prefix]) => url.startsWith(prefix));
    return hit ? new Response(JSON.stringify(hit[2]), { status: hit[1] }) : new Response('{}', { status: 404 });
  });
}

beforeEach(() => {
  resetServiceAccountTokens();
  state.sources = [IOS, ANDROID];
  state.credentials = {
    'app-store-connect': { issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey: ec.privateKey },
    'google-play': { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey: rsa.privateKey },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('choosing the app store source', () => {
  it('names the apps, store-prefixed, when there are several and none was named', async () => {
    await expect(appStoreProviderFor('org_northwind')).rejects.toThrow('That covers 2 apps; name one: app-store:com.northwind.field, google-play:com.northwind.field.');
  });

  it('asks for the store when an app and its twin share an identifier, and takes it prefixed', async () => {
    await expect(appStoreProviderFor('org_northwind', { sourceSlug: 'com.northwind.field' })).rejects.toThrow('That covers 2 apps; name one: app-store:com.northwind.field, google-play:com.northwind.field.');

    network([['https://playdeveloperreporting.googleapis.com/v1beta1/apps:search', 200, { apps: [{ packageName: 'com.northwind.field', displayName: 'Northwind Field' }] }]]);

    expect((await appStoreProviderFor('org_northwind', { sourceSlug: 'android:com.northwind.field' })).store).toBe('google-play');
    expect((await appStoreProviderFor('org_northwind', { sourceSlug: 'google-play:com.northwind.field' })).source.slug).toBe('northwind-android');
  });

  it('reads an app and its dev build from one source, each its own provider', async () => {
    state.sources = [{ ...IOS, config: { bundleIds: ['com.northwind.field', 'com.northwind.field.dev'] } }];
    network([['https://api.appstoreconnect.apple.com/v1/apps', 200, { data: [
      { type: 'apps', id: '1000000001', attributes: { name: 'Northwind Field (dev)', bundleId: 'com.northwind.field.dev' } },
      { type: 'apps', id: '1000000002', attributes: { name: 'Northwind Field', bundleId: 'com.northwind.field' } },
    ] }]]);

    const reached = await appStoreProvidersFor('org_northwind');

    expect(reached.map(r => ('error' in r ? [r.app, r.error] : [r.app, r.provider.app.appId]))).toEqual([
      ['com.northwind.field', '1000000002'],
      ['com.northwind.field.dev', '1000000001'],
    ]);
    await expect(appStoreProviderFor('org_northwind', { sourceSlug: 'northwind-ios' })).rejects.toThrow('That covers 2 apps; name one: app-store:com.northwind.field, app-store:com.northwind.field.dev.');
    expect((await appStoreProviderFor('org_northwind', { sourceSlug: 'com.northwind.field.dev' })).app.name).toBe('Northwind Field (dev)');
  });

  it('says a source names no app, rather than skipping it', async () => {
    state.sources = [{ ...IOS, config: {} }];
    const reached = await appStoreProvidersFor('org_northwind');

    expect(reached).toEqual([{ slug: 'northwind-ios', app: null, error: 'The northwind-ios source names no app. Add its bundle IDs in the source\'s settings.' }]);
  });

  it('finds the App Store app by its bundle ID', async () => {
    network([['https://api.appstoreconnect.apple.com/v1/apps', 200, { data: [{ type: 'apps', id: '1000000002', attributes: { name: 'Northwind Field', bundleId: 'com.northwind.field' } }] }]]);
    const provider = await appStoreProviderFor('org_northwind', { sourceSlug: 'northwind-ios' });

    expect(provider.app).toEqual({ store: 'app-store', appId: '1000000002', identifier: 'com.northwind.field', name: 'Northwind Field' });
    expect(provider.testflight).toBeDefined();
  });

  it('reads every app at once, and keeps a source with no credential to its own entry', async () => {
    delete state.credentials['app-store-connect'];
    network([['https://playdeveloperreporting.googleapis.com/v1beta1/apps:search', 200, { apps: [{ packageName: 'com.northwind.field', displayName: 'Northwind Field' }] }]]);
    const reached = await appStoreProvidersFor('org_northwind');

    expect(reached.map(r => ('error' in r ? [r.slug, r.error] : [r.slug, r.provider.vendor]))).toEqual([
      ['northwind-ios', 'The northwind-ios source has no App Store Connect credential stored.'],
      ['northwind-android', 'Google Play'],
    ]);
  });
});

describe('stability, part by part', () => {
  it('reads Play\'s issues when its rates are refused, and names what it could not read', async () => {
    const reporting = 'https://playdeveloperreporting.googleapis.com/v1beta1/apps/com.northwind.field';
    network([
      ['https://playdeveloperreporting.googleapis.com/v1beta1/apps:search', 200, { apps: [] }],
      [`${reporting}/crashRateMetricSet`, 403, { error: { message: 'The caller does not have permission' } }],
      [`${reporting}/anrRateMetricSet`, 403, { error: { message: 'The caller does not have permission' } }],
      [`${reporting}/errorIssues:search`, 200, { errorIssues: [{ name: 'i-1', type: 'CRASH', cause: 'java.lang.IllegalStateException', errorReportCount: '31' }] }],
      [`${reporting}/anomalies`, 200, { anomalies: [] }],
    ]);
    const provider = await appStoreProviderFor('org_northwind', { sourceSlug: 'northwind-android' });
    const stability = await provider.stability({ days: 28, byVersion: false });

    expect(stability.issues.map(i => i.title)).toEqual(['java.lang.IllegalStateException']);
    expect(stability.unread.map(u => u.part)).toEqual(['crashRate', 'anrRate']);
    expect(stability.unread[0]!.error).toMatch(/403.*The caller does not have permission/);
  });

  it('reads the App Store\'s diagnostics for the latest processed build, and the crashes testers sent', async () => {
    const asc = 'https://api.appstoreconnect.apple.com/v1';
    network([
      [`${asc}/apps/1000000002/betaFeedbackCrashSubmissions`, 200, { data: [{ type: 'betaFeedbackCrashSubmissions', id: 'c-1', attributes: { createdDate: '2026-11-28T10:00:00Z', comment: 'Crashed when I stopped recording', deviceModel: 'iPhone17,1', osVersion: '26.1' }, relationships: { build: { data: { type: 'builds', id: 'b-52' } } } }], included: [{ type: 'builds', id: 'b-52', attributes: { version: '52' } }] }],
      [`${asc}/apps`, 200, { data: [{ type: 'apps', id: '1000000002', attributes: { name: 'Northwind Field', bundleId: 'com.northwind.field' } }] }],
      [`${asc}/builds/b-52/diagnosticSignatures`, 200, { data: [{ type: 'diagnosticSignatures', id: 'd-1', attributes: { diagnosticType: 'HANGS', signature: 'UploadQueue.flush', weight: 61.5 } }] }],
      [`${asc}/builds`, 200, { data: [
        { type: 'builds', id: 'b-53', attributes: { version: '53', processingState: 'PROCESSING' } },
        { type: 'builds', id: 'b-52', attributes: { version: '52', processingState: 'VALID' } },
      ] }],
    ]);
    const provider = await appStoreProviderFor('org_northwind', { sourceSlug: 'northwind-ios' });
    const stability = await provider.stability({ days: 28, byVersion: false });

    expect(stability.build).toBe('(52)');
    expect(stability.issues).toEqual([expect.objectContaining({ kind: 'hang', title: 'UploadQueue.flush', weight: 61.5 })]);
    expect(stability.testerCrashes).toEqual([{ id: 'c-1', at: '2026-11-28T10:00:00Z', comment: 'Crashed when I stopped recording', device: 'iPhone17,1', os: '26.1', build: '52' }]);
    expect(stability.unread).toEqual([]);
  });
});

describe('sales, part by part', () => {
  it('reads the App Store\'s ratings without a vendor number, and says how to add one for sales', async () => {
    network([
      ['https://itunes.apple.com/lookup', 200, { results: [{ averageUserRating: 4.5, userRatingCount: 12 }] }],
      ['https://api.appstoreconnect.apple.com/v1/apps', 200, { data: [{ type: 'apps', id: '1000000002', attributes: { name: 'Northwind Field', bundleId: 'com.northwind.field', sku: 'NWF' } }] }],
    ]);
    const provider = await appStoreProviderFor('org_northwind', { sourceSlug: 'northwind-ios' });
    const sales = await provider.sales({ days: 7, storefront: 'us' });

    expect(sales.ratings).toMatchObject({ average: 4.5, count: 12, storefront: 'us' });
    expect(sales.days).toEqual([]);
    expect(sales.unread).toEqual([{ part: 'sales', error: expect.stringContaining('no vendor number') }]);
  });

  it('names the missing reports bucket for each Play month it could not read', async () => {
    network([['https://playdeveloperreporting.googleapis.com/v1beta1/apps:search', 200, { apps: [] }]]);
    const provider = await appStoreProviderFor('org_northwind', { sourceSlug: 'northwind-android' });
    const sales = await provider.sales({ days: 3, storefront: 'us' });

    expect(sales.days).toEqual([]);
    expect(sales.unread.length).toBeGreaterThan(0);
    expect(sales.unread[0]!.error).toMatch(/no reports bucket/);
  });
});
