import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appleReleaseState } from '@/libs/appStores/releases';
import { ascBetaGroups, ascBuilds, ascSetPhasedRelease, ascVersions } from './client';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const KEY = { issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey };

function fakeApple(routes: Array<[string, unknown]>, seen: string[] = []) {
  return async (url: string) => {
    seen.push(url);
    const u = new URL(url);
    const hit = routes.find(([prefix]) => u.pathname.startsWith(prefix));
    return hit ? new Response(JSON.stringify(hit[1]), { status: 200 }) : new Response('{}', { status: 404 });
  };
}

describe('Apple\'s version states in the family\'s words', () => {
  it.each([
    ['READY_FOR_SALE', null, 'live'],
    ['READY_FOR_DISTRIBUTION', 'ACTIVE', 'rolling_out'],
    ['READY_FOR_SALE', 'PAUSED', 'paused'],
    ['READY_FOR_SALE', 'COMPLETE', 'live'],
    ['PENDING_DEVELOPER_RELEASE', 'INACTIVE', 'pending_release'],
    ['WAITING_FOR_REVIEW', null, 'waiting_for_review'],
    ['IN_REVIEW', null, 'in_review'],
    ['METADATA_REJECTED', null, 'rejected'],
    ['PREPARE_FOR_SUBMISSION', null, 'preparing'],
    ['SOMETHING_NEW', null, 'other'],
  ])('%s with phased release %s is %s', (state, phased, expected) => {
    expect(appleReleaseState(state, phased)).toBe(expected);
  });
});

describe('the app\'s versions', () => {
  it('reads each version\'s state, build, phased release and What\'s New, newest first', async () => {
    const seen: string[] = [];
    const releases = await ascVersions(KEY, '1000000002', { fetch: fakeApple([['/v1/apps/1000000002/appStoreVersions', {
      data: [
        { type: 'appStoreVersions', id: 'v-13', attributes: { versionString: '1.3.0', appVersionState: 'READY_FOR_DISTRIBUTION', createdDate: '2026-10-20T10:00:00-07:00' }, relationships: { build: { data: { type: 'builds', id: 'b-40' } }, appStoreVersionPhasedRelease: { data: null }, appStoreVersionLocalizations: { data: [] } } },
        { type: 'appStoreVersions', id: 'v-14', attributes: { versionString: '1.4.0', appVersionState: 'READY_FOR_DISTRIBUTION', appStoreState: 'READY_FOR_SALE', createdDate: '2026-11-20T10:00:00-08:00' }, relationships: { build: { data: { type: 'builds', id: 'b-52' } }, appStoreVersionPhasedRelease: { data: { type: 'appStoreVersionPhasedReleases', id: 'pr-14' } }, appStoreVersionLocalizations: { data: [{ type: 'appStoreVersionLocalizations', id: 'loc-en' }] } } },
      ],
      included: [
        { type: 'builds', id: 'b-52', attributes: { version: '52' } },
        { type: 'builds', id: 'b-40', attributes: { version: '40' } },
        { type: 'appStoreVersionPhasedReleases', id: 'pr-14', attributes: { phasedReleaseState: 'ACTIVE', currentDayNumber: 3 } },
        { type: 'appStoreVersionLocalizations', id: 'loc-en', attributes: { locale: 'en-US', whatsNew: 'Uploads resume on cellular.' } },
      ],
    }]], seen) });

    expect(releases).toEqual([
      { id: 'v-14', version: '1.4.0', builds: ['52'], state: 'rolling_out', storeState: 'READY_FOR_DISTRIBUTION', track: null, rollout: { state: 'active', fraction: null, day: 3, handle: 'pr-14' }, releaseNotes: [{ language: 'en-US', text: 'Uploads resume on cellular.' }], createdAt: '2026-11-20T10:00:00-08:00' },
      { id: 'v-13', version: '1.3.0', builds: ['40'], state: 'live', storeState: 'READY_FOR_DISTRIBUTION', track: null, rollout: null, releaseNotes: [], createdAt: '2026-10-20T10:00:00-07:00' },
    ]);
    expect(new URL(seen[0]!).searchParams.get('include')).toBe('build,appStoreVersionPhasedRelease,appStoreVersionLocalizations');
  });
});

describe('the app\'s builds and TestFlight groups', () => {
  it('reads each build with its version and TestFlight states, newest first', async () => {
    const seen: string[] = [];
    const builds = await ascBuilds(KEY, '1000000002', { fetch: fakeApple([['/v1/builds', {
      data: [{ type: 'builds', id: 'b-52', attributes: { version: '52', uploadedDate: '2026-11-19T09:00:00-08:00', processingState: 'VALID', expired: false }, relationships: { preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'pre-14' } }, buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'bbd-52' } } } }],
      included: [
        { type: 'preReleaseVersions', id: 'pre-14', attributes: { version: '1.4.0' } },
        { type: 'buildBetaDetails', id: 'bbd-52', attributes: { internalBuildState: 'IN_BETA_TESTING', externalBuildState: 'READY_FOR_BETA_SUBMISSION' } },
      ],
    }]], seen) });

    expect(builds).toEqual([{ id: 'b-52', version: '1.4.0', build: '52', uploadedAt: '2026-11-19T09:00:00-08:00', state: 'VALID', expired: false, testflight: { internal: 'IN_BETA_TESTING', external: 'READY_FOR_BETA_SUBMISSION' }, tracks: [] }]);
    expect(new URL(seen[0]!).searchParams.get('filter[app]')).toBe('1000000002');
    expect(new URL(seen[0]!).searchParams.get('sort')).toBe('-uploadedDate');
  });

  it('reads the groups, with a public link only where it is on', async () => {
    const groups = await ascBetaGroups(KEY, '1000000002', { fetch: fakeApple([['/v1/apps/1000000002/betaGroups', { data: [
      { type: 'betaGroups', id: 'g-1', attributes: { name: 'Northwind staff', isInternalGroup: true } },
      { type: 'betaGroups', id: 'g-2', attributes: { name: 'Field pilots', isInternalGroup: false, publicLinkEnabled: true, publicLink: 'https://testflight.apple.com/join/NWFIELD1' } },
      { type: 'betaGroups', id: 'g-3', attributes: { name: 'Closed', isInternalGroup: false, publicLinkEnabled: false, publicLink: 'https://testflight.apple.com/join/NWOLD' } },
    ] }]]) });

    expect(groups).toEqual([
      { id: 'g-1', name: 'Northwind staff', internal: true, publicLink: null },
      { id: 'g-2', name: 'Field pilots', internal: false, publicLink: 'https://testflight.apple.com/join/NWFIELD1' },
      { id: 'g-3', name: 'Closed', internal: false, publicLink: null },
    ]);
  });
});

describe('changing a phased release', () => {
  it('patches the phased release to the state asked for', async () => {
    const sent: Array<{ url: string; method?: string; body: unknown }> = [];
    const state = await ascSetPhasedRelease(KEY, 'pr-14', 'PAUSED', { fetch: async (url: string, init?: RequestInit) => {
      sent.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ data: { type: 'appStoreVersionPhasedReleases', id: 'pr-14', attributes: { phasedReleaseState: 'PAUSED' } } }), { status: 200 });
    } });

    expect(state).toBe('PAUSED');
    expect(sent).toEqual([{ url: 'https://api.appstoreconnect.apple.com/v1/appStoreVersionPhasedReleases/pr-14', method: 'PATCH', body: { data: { type: 'appStoreVersionPhasedReleases', id: 'pr-14', attributes: { phasedReleaseState: 'PAUSED' } } } }]);
  });
});
