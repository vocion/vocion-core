import type { IngestDoc } from '@/services/IngestionService';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetServiceAccountTokens } from '@/libs/google/serviceAccount';
import { googlePlayConnector, inspectGooglePlay, syncGooglePlayReviews } from './googlePlay';
import { getConnector } from './registry';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const CREDS = { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey };
const REPORTING = 'https://playdeveloperreporting.googleapis.com/v1beta1/apps:search';
const REVIEWS = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.northwind.field/reviews';

function fakePlay(routes: Array<[string, number, unknown]>, token: [number, unknown] = [200, { access_token: 'ya29.northwind', expires_in: 3600 }]) {
  return async (url: string) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify(token[1]), { status: token[0] });
    }
    const hit = routes.find(([prefix]) => url.startsWith(prefix));
    return hit ? new Response(JSON.stringify(hit[2]), { status: hit[1] }) : new Response('{}', { status: 404 });
  };
}

beforeEach(() => resetServiceAccountTokens());

describe('the Google Play connector', () => {
  it('is registered, syncs reviews, and never deletes what Play stopped returning', () => {
    expect(getConnector('google-play')).toBe(googlePlayConnector);
    expect(googlePlayConnector.syncless).toBeUndefined();
    expect(googlePlayConnector.windowedListing).toBe(true);
  });

  it('gets a token, finds the app among those the account sees, and reads its reviews', async () => {
    const r = await inspectGooglePlay({ config: { packageNames: ['com.northwind.field'] }, credentials: CREDS }, { fetch: fakePlay([
      [REPORTING, 200, { apps: [{ name: 'apps/com.northwind.field', packageName: 'com.northwind.field', displayName: 'Northwind Field' }] }],
      [REVIEWS, 200, { reviews: [] }],
    ]) });

    expect(r.checks.map(c => [c.key, c.ok])).toEqual([['apps', true], ['app:com.northwind.field', true], ['reviews:com.northwind.field', true]]);
    expect(r.checks.find(c => c.key === 'reviews:com.northwind.field')?.detail).toBe('No reviews written or changed in the last week, which is all Play\'s API returns.');
    expect(r.error).toBeNull();
  });

  it('says Google refused the service account, and stops there', async () => {
    const r = await inspectGooglePlay({ config: { packageNames: ['com.northwind.field'] }, credentials: CREDS }, { fetch: fakePlay([], [400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }]) });

    expect(r.authorized).toBe(false);
    expect(r.checks).toHaveLength(1);
    expect(r.error).toMatch(/Google refused the Google Play service account.*Invalid JWT Signature/);
  });

  it('still reads reviews when only the Reporting API is off, and names it', async () => {
    const r = await inspectGooglePlay({ config: { packageNames: ['com.northwind.field'] }, credentials: CREDS }, { fetch: fakePlay([
      [REPORTING, 403, { error: { code: 403, message: 'Google Play Developer Reporting API has not been used in project 100000000001 before or it is disabled.' } }],
      [REVIEWS, 200, { reviews: [{ reviewId: 'gp:1' }] }],
    ]) });

    expect(r.checks.map(c => [c.key, c.ok])).toEqual([['apps', false], ['reviews:com.northwind.field', true]]);
    expect(r.error).toMatch(/Reporting API has not been used/);
  });

  it('refuses a package name that is not one, without calling Play with it', async () => {
    const r = await inspectGooglePlay({ config: { packageNames: ['../admin'] }, credentials: CREDS }, { fetch: fakePlay([[REPORTING, 200, { apps: [] }]]) });

    expect(r.checks.find(c => c.key === 'reviews:../admin')).toMatchObject({ ok: false, detail: '"../admin" is not an Android package name, like com.example.app.' });
  });

  it('files each review with its rating, language, version and reply as filters', async () => {
    const docs: IngestDoc[] = [];
    const ctx = { sourceId: 1, orgId: 'org_northwind', config: { packageNames: ['com.northwind.field'] }, credentials: CREDS };
    for await (const doc of syncGooglePlayReviews(ctx, { fetch: fakePlay([
      [REPORTING, 200, { apps: [{ packageName: 'com.northwind.field', displayName: 'Northwind Field' }] }],
      [REVIEWS, 200, { reviews: [{ reviewId: 'gp:1', authorName: 'Field Tech', comments: [
        { userComment: { text: 'Upload stalls\tStops at 90%.', starRating: 2, reviewerLanguage: 'en', appVersionName: '1.4.0', lastModified: { seconds: '1795600000' } } },
        { developerComment: { text: 'Fixed in 1.4.1.', lastModified: { seconds: '1795700000' } } },
      ] }] }],
    ]) })) {
      docs.push(doc);
    }

    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      externalId: 'review:gp:1',
      title: '★★☆☆☆ Upload stalls',
      uri: 'https://play.google.com/store/apps/details?id=com.northwind.field',
      metadata: { kind: 'app-review', store: 'google-play', rating: 2, replied: true, language: 'en', appVersion: '1.4.0' },
    });
    expect(docs[0]!.content).toMatch(/^Google Play review of Northwind Field\n/);
  });

  it('labels reviews with the package name when the app\'s name cannot be read', async () => {
    const docs: IngestDoc[] = [];
    for await (const doc of syncGooglePlayReviews({ sourceId: 1, orgId: 'org_northwind', config: { packageNames: ['com.northwind.field'] }, credentials: CREDS }, { fetch: fakePlay([
      [REPORTING, 403, { error: { message: 'disabled' } }],
      [REVIEWS, 200, { reviews: [{ reviewId: 'gp:1', comments: [{ userComment: { text: 'ok', starRating: 4 } }] }] }],
    ]) })) {
      docs.push(doc);
    }

    expect(docs[0]!.content).toMatch(/^Google Play review of com\.northwind\.field\n/);
  });
});
