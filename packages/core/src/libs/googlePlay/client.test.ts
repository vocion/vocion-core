import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VendorRequestError } from '@/libs/connectors/vendorHttp';
import { resetServiceAccountTokens } from '@/libs/google/serviceAccount';
import { checkedPackage, playRequest, playReviewOf, playReviews, searchPlayApps } from './client';

const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const NORTHWIND = { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey: KEYS.privateKey };

type Seen = { url: string; init?: RequestInit };

/**
 * Google's token endpoint plus the Play APIs, answered by URL prefix.
 * @param routes - URL prefix to status and body.
 * @param seen - Filled with every request after the token's.
 */
function fakePlay(routes: Array<[string, number, unknown]>, seen: Seen[] = []) {
  return async (url: string, init?: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.northwind', expires_in: 3600 }), { status: 200 });
    }
    seen.push({ url, init });
    const hit = routes.find(([prefix]) => url.startsWith(prefix));
    return hit ? new Response(JSON.stringify(hit[2]), { status: hit[1] }) : new Response('{}', { status: 404 });
  };
}

beforeEach(() => resetServiceAccountTokens());

describe('a Play review', () => {
  it('splits the title Play puts in front of the text, and keeps the developer\'s reply', () => {
    expect(playReviewOf({
      reviewId: 'gp:AOqpTOnorthwind1',
      authorName: 'Field Tech',
      comments: [
        { userComment: { text: 'Upload stalls\tStops at 90% on cellular.', starRating: 2, reviewerLanguage: 'en', appVersionName: '1.4.0', lastModified: { seconds: '1795600000', nanos: 500_000_000 }, deviceMetadata: { manufacturer: 'Northwind', productName: 'Pocket 7' } } },
        { developerComment: { text: 'Thanks, fixed in 1.4.1.', lastModified: { seconds: '1795700000' } } },
      ],
    })).toEqual({
      store: 'google-play',
      id: 'gp:AOqpTOnorthwind1',
      rating: 2,
      title: 'Upload stalls',
      body: 'Stops at 90% on cellular.',
      author: 'Field Tech',
      territory: null,
      language: 'en',
      appVersion: '1.4.0',
      device: 'Northwind Pocket 7',
      writtenAt: new Date(1795600000_500),
      reply: { id: null, body: 'Thanks, fixed in 1.4.1.', updatedAt: new Date(1795700000_000), state: null },
    });
  });

  it('reads a review with no title or reply, and skips one with no id', () => {
    expect(playReviewOf({ reviewId: 'gp:2', comments: [{ userComment: { text: 'Works.', starRating: 5 } }] })).toMatchObject({ title: null, body: 'Works.', reply: null, writtenAt: null });
    expect(playReviewOf({ comments: [] })).toBeNull();
  });
});

describe('calling Play', () => {
  it('goes only to the two Play APIs', async () => {
    await expect(playRequest(NORTHWIND, { url: 'https://northwind.example/androidpublisher/v3/x', scope: 's', what: 'x' }, { fetch: fakePlay([]) })).rejects.toThrow(/outside the Android Publisher and Play Developer Reporting APIs/);
  });

  it('refuses a package name that is not one before it goes into a path', () => {
    expect(checkedPackage('com.northwind.field')).toBe('com.northwind.field');
    expect(() => checkedPackage('../admin')).toThrow(VendorRequestError);
  });

  it('passes on Google\'s reason when an API is not enabled', async () => {
    const net = fakePlay([['https://playdeveloperreporting.googleapis.com/', 403, { error: { code: 403, message: 'Google Play Developer Reporting API has not been used in project 100000000001 before or it is disabled.', status: 'PERMISSION_DENIED' } }]]);

    await expect(searchPlayApps(NORTHWIND, { fetch: net })).rejects.toThrow(/would not let this credential read the list of apps \(403\).*Reporting API has not been used/);
  });

  it('walks every page of reviews with Play\'s page token', async () => {
    const seen: Seen[] = [];
    const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.northwind.field/reviews';
    const net = fakePlay([
      [`${base}?maxResults=100&token=page-2`, 200, { reviews: [{ reviewId: 'gp:2', comments: [{ userComment: { text: 'b', starRating: 4 } }] }] }],
      [`${base}?maxResults=100`, 200, { reviews: [{ reviewId: 'gp:1', comments: [{ userComment: { text: 'a', starRating: 3 } }] }], tokenPagination: { nextPageToken: 'page-2' } }],
    ], seen);
    const ids = [];
    for await (const review of playReviews(NORTHWIND, 'com.northwind.field', { fetch: net })) {
      ids.push(review.id);
    }

    expect(ids).toEqual(['gp:1', 'gp:2']);
    expect(seen.every(s => (s.init?.headers as Record<string, string>).authorization === 'Bearer ya29.northwind')).toBe(true);
  });
});
