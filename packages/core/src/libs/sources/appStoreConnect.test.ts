import type { IngestDoc } from '@/services/IngestionService';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appStoreConnectConnector, inspectAppStoreConnect, syncAppStoreReviews } from './appStoreConnect';
import { getConnector } from './registry';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const CREDS = { issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey };
const APPS = { data: [
  { type: 'apps', id: '1000000001', attributes: { name: 'Northwind Field (dev)', bundleId: 'com.northwind.field.dev' } },
  { type: 'apps', id: '1000000002', attributes: { name: 'Northwind Field', bundleId: 'com.northwind.field' } },
] };
const REVIEWS = {
  data: [
    { type: 'customerReviews', id: 'r-2', attributes: { rating: 1, title: 'Upload stalls', body: 'Stops at 90% on cellular.', reviewerNickname: 'fieldtech', createdDate: '2026-11-20T10:00:00-08:00', territory: 'USA' }, relationships: { response: { data: { type: 'customerReviewResponses', id: 'resp-2' } } } },
    { type: 'customerReviews', id: 'r-1', attributes: { rating: 5, title: 'Great', body: 'Does the job.', createdDate: '2026-10-01T10:00:00-07:00', territory: 'GBR' } },
  ],
  included: [{ type: 'customerReviewResponses', id: 'resp-2', attributes: { responseBody: 'Thanks, a fix is in 1.2.', lastModifiedDate: '2026-11-21T09:00:00-08:00', state: 'PUBLISHED' } }],
};

function fakeApple(routes: Array<[string, number, unknown]>) {
  return async (url: string) => {
    const u = new URL(url);
    const hit = routes.find(([prefix]) => `${u.pathname}${u.search}`.startsWith(prefix));
    return hit ? new Response(JSON.stringify(hit[1] === 200 ? hit[2] : { errors: [hit[2]] }), { status: hit[1] }) : new Response('{}', { status: 404 });
  };
}

describe('the App Store Connect connector', () => {
  it('is registered, syncs reviews, and reconciles weekly', () => {
    expect(getConnector('app-store-connect')).toBe(appStoreConnectConnector);
    expect(appStoreConnectConnector.syncless).toBeUndefined();
    expect(appStoreConnectConnector.windowedListing).toBeUndefined();
    expect(appStoreConnectConnector.defaultReconcileCron).toBe('0 5 * * 0');
  });

  it('checks the key, finds the app among those it sees, and reads a review', async () => {
    const r = await inspectAppStoreConnect({ config: { bundleIds: ['com.northwind.field'] }, credentials: CREDS }, { fetch: fakeApple([
      ['/v1/apps/1000000002/customerReviews', 200, { data: [{ type: 'customerReviews', id: 'r-2', attributes: { createdDate: '2026-11-20T10:00:00-08:00' } }] }],
      ['/v1/apps', 200, APPS],
    ]) });

    expect(r.checks.map(c => [c.key, c.ok])).toEqual([['key', true], ['apps', true], ['app:com.northwind.field', true], ['reviews:com.northwind.field', true]]);
    expect(r.checks.find(c => c.key === 'app:com.northwind.field')?.detail).toBe('Northwind Field, Apple ID 1000000002.');
    expect(r.checks.find(c => c.key === 'reviews:com.northwind.field')?.detail).toBe('Latest review written 2026-11-20.');
    expect(r.error).toBeNull();
  });

  it('checks each app the source names: the app and its dev build', async () => {
    const r = await inspectAppStoreConnect({ config: { bundleIds: ['com.northwind.field', 'com.northwind.field.dev'] }, credentials: CREDS }, { fetch: fakeApple([
      ['/v1/apps/1000000002/customerReviews', 200, { data: [{ type: 'customerReviews', id: 'r-2', attributes: { createdDate: '2026-11-20T10:00:00-08:00' } }] }],
      ['/v1/apps/1000000001/customerReviews', 200, { data: [] }],
      ['/v1/apps', 200, APPS],
    ]) });

    expect(r.checks.map(c => [c.key, c.ok])).toEqual([
      ['key', true],
      ['apps', true],
      ['app:com.northwind.field', true],
      ['reviews:com.northwind.field', true],
      ['app:com.northwind.field.dev', true],
      ['reviews:com.northwind.field.dev', true],
    ]);
    expect(r.checks.find(c => c.key === 'reviews:com.northwind.field.dev')?.detail).toBe('No reviews yet.');
  });

  it('names the apps the key does see when the bundle ID is not one of them', async () => {
    const r = await inspectAppStoreConnect({ config: { bundleIds: ['com.northwind.other'] }, credentials: CREDS }, { fetch: fakeApple([['/v1/apps', 200, APPS]]) });

    expect(r.checks.find(c => c.key === 'apps')?.detail).toBe('2 apps: Northwind Field (dev) (com.northwind.field.dev), Northwind Field (com.northwind.field).');
    expect(r.error).toBe('The key sees no app with bundle ID com.northwind.other.');
  });

  it('says the key was refused, and stops there', async () => {
    const r = await inspectAppStoreConnect({ config: { bundleIds: ['com.northwind.field'] }, credentials: CREDS }, { fetch: fakeApple([['/v1/apps', 401, { status: '401', detail: 'Provide a properly configured and signed bearer token.' }]]) });

    expect(r.authorized).toBe(false);
    expect(r.checks).toHaveLength(1);
    expect(r.error).toMatch(/refused the credential \(401\)/);
  });

  it('files each review with its rating, storefront and reply as filters', async () => {
    const docs: IngestDoc[] = [];
    const ctx = { sourceId: 1, orgId: 'org_northwind', config: { bundleIds: ['com.northwind.field'] }, credentials: CREDS };
    for await (const doc of syncAppStoreReviews(ctx, { fetch: fakeApple([['/v1/apps/1000000002/customerReviews', 200, REVIEWS], ['/v1/apps', 200, APPS]]) })) {
      docs.push(doc);
    }

    expect(docs.map(d => d.externalId)).toEqual(['review:r-2', 'review:r-1']);
    expect(docs[0]).toMatchObject({
      title: '★☆☆☆☆ Upload stalls',
      uri: 'https://apps.apple.com/app/id1000000002',
      lastModifiedAt: new Date('2026-11-21T17:00:00Z'),
      metadata: { kind: 'app-review', store: 'app-store', app: 'com.northwind.field', rating: 1, replied: true, replyId: 'resp-2', territory: 'USA' },
    });
    expect(docs[0]!.content).toContain('Developer reply (2026-11-21): Thanks, a fix is in 1.2.');
    expect(docs[1]!.content).toContain('No developer reply yet.');
    expect(docs[1]!.metadata).toMatchObject({ rating: 5, replied: false, territory: 'GBR' });
  });

  it('fails a sync whose bundle ID the key does not see, saying what to check', async () => {
    const run = async () => {
      for await (const _doc of syncAppStoreReviews({ sourceId: 1, orgId: 'org_northwind', config: { bundleIds: ['com.northwind.other'] }, credentials: CREDS }, { fetch: fakeApple([['/v1/apps', 200, { data: [] }]]) })) {
        // drained
      }
    };

    await expect(run()).rejects.toThrow('The App Store Connect key sees no app with bundle ID com.northwind.other. Check the bundle IDs on the source, and that the key\'s role reaches the app.');
  });
});
