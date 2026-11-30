import { Buffer } from 'node:buffer';
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VendorRequestError } from '@/libs/connectors/vendorHttp';
import { appStoreConnectCredentialsFrom, appStoreConnectToken, ascPages, ascRequest, ascReviews, ascUrl, findAscApp } from './client';

function keyPair() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
}

const NORTHWIND = keyPair();
const KESTREL = keyPair();
const NORTHWIND_KEY = { issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey: NORTHWIND.privateKey };
const KESTREL_KEY = { issuerId: '66666666-7777-4888-9999-aaaaaaaaaaaa', keyId: 'KCKEY00002', privateKey: KESTREL.privateKey };

type Seen = { url: string; init?: RequestInit };

/**
 * A network that answers by path, recording what was asked.
 * @param routes - Path (and query) prefix to status and body.
 * @param seen - Filled with every request.
 */
function fakeApple(routes: Array<[string, number, unknown]>, seen: Seen[] = []) {
  return async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    const u = new URL(url);
    const target = `${u.pathname}${u.search}`;
    const hit = routes.find(([prefix]) => target.startsWith(prefix));
    if (!hit) {
      return new Response(JSON.stringify({ errors: [{ status: '404', detail: `no route for ${target}` }] }), { status: 404 });
    }
    return new Response(hit[2] === null ? null : JSON.stringify(hit[2]), { status: hit[1] });
  };
}

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

function bearerOf(seen: Seen): string {
  return String((seen.init?.headers as Record<string, string>).authorization).replace(/^Bearer /, '');
}

describe('reading the App Store Connect credential', () => {
  it('names what is missing', () => {
    const r = appStoreConnectCredentialsFrom({ issuerId: NORTHWIND_KEY.issuerId });

    expect(r).toEqual({ ok: false, message: expect.stringContaining('key ID, private key') });
  });

  it('refuses an issuer ID or key ID of the wrong shape, saying where the right one is', () => {
    expect(appStoreConnectCredentialsFrom({ ...NORTHWIND_KEY, issuerId: 'northwind' })).toEqual({ ok: false, message: expect.stringContaining('shown above the list of team keys') });
    expect(appStoreConnectCredentialsFrom({ ...NORTHWIND_KEY, keyId: 'short' })).toEqual({ ok: false, message: expect.stringContaining('AuthKey_<key ID>.p8') });
  });

  it('accepts a key pasted with literal \\n sequences and a lower-case key ID', () => {
    const r = appStoreConnectCredentialsFrom({ ...NORTHWIND_KEY, keyId: 'nwkey00001', privateKey: NORTHWIND.privateKey.replace(/\n/g, '\\n') });

    expect(r.ok && r.credentials).toEqual({ ...NORTHWIND_KEY, keyId: 'NWKEY00001' });
  });
});

describe('the App Store Connect token', () => {
  it('is an ES256 token for the team key that Apple can verify, living 15 minutes', () => {
    const token = appStoreConnectToken(NORTHWIND_KEY, Date.UTC(2026, 10, 30, 12));
    const [header, claims, signature] = token.split('.');

    expect(decodePart(header!)).toEqual({ alg: 'ES256', kid: 'NWKEY00001', typ: 'JWT' });

    const c = decodePart(claims!);

    expect(c).toEqual({ iss: NORTHWIND_KEY.issuerId, iat: Date.UTC(2026, 10, 30, 12) / 1000, exp: Date.UTC(2026, 10, 30, 12) / 1000 + 900, aud: 'appstoreconnect-v1' });
    expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: NORTHWIND.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('says to paste the file again when the stored key cannot sign, without quoting it', () => {
    let thrown: unknown;
    try {
      appStoreConnectToken({ ...NORTHWIND_KEY, privateKey: '-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----' });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(VendorRequestError);
    expect((thrown as Error).message).toBe('The stored App Store Connect private key could not sign a request. Paste the whole .p8 file again.');
  });
});

describe('where a call may go', () => {
  it('stays on the API host under a versioned path', () => {
    expect(ascUrl('/v1/apps', { limit: 5, skip: undefined }).toString()).toBe('https://api.appstoreconnect.apple.com/v1/apps?limit=5');
  });

  it.each([
    ['another host', 'https://northwind.example/v1/apps'],
    ['an unversioned path', '/apps'],
    ['a path that climbs out', '/v1/../admin'],
    ['encoded dots that climb out', '/v1/apps/%2e%2e/%2e%2e/admin'],
  ])('refuses %s', (_name, path) => {
    expect(() => ascUrl(path)).toThrow(VendorRequestError);
  });
});

describe('calling App Store Connect', () => {
  it('signs every request with the key of the workspace it is for, two workspaces in turn', async () => {
    const seen: Seen[] = [];
    const net = fakeApple([['/v1/apps', 200, { data: [] }]], seen);
    await ascRequest(NORTHWIND_KEY, { path: '/v1/apps', what: 'apps' }, { fetch: net });
    await ascRequest(KESTREL_KEY, { path: '/v1/apps', what: 'apps' }, { fetch: net });

    expect(seen.map(s => decodePart(bearerOf(s).split('.')[0]!).kid)).toEqual(['NWKEY00001', 'KCKEY00002']);
    expect(seen.map(s => decodePart(bearerOf(s).split('.')[1]!).iss)).toEqual([NORTHWIND_KEY.issuerId, KESTREL_KEY.issuerId]);
    expect(seen.every(s => s.init?.redirect === 'error')).toBe(true);
  });

  it('reports a refused key in Apple\'s own words, as a fix for an admin', async () => {
    const net = fakeApple([['/v1/apps', 401, { errors: [{ status: '401', code: 'NOT_AUTHORIZED', title: 'Authentication credentials are missing or invalid.', detail: 'Provide a properly configured and signed bearer token, and make sure that it has not expired.' }] }]]);

    await expect(ascRequest(NORTHWIND_KEY, { path: '/v1/apps', what: 'apps' }, { fetch: net })).rejects.toThrow(/refused the credential \(401\).*Provide a properly configured and signed bearer token/);
  });

  it('follows Apple\'s next-page link on the API host and refuses one elsewhere', async () => {
    const pages = async (next: string) => {
      const out = [];
      for await (const page of ascPages(NORTHWIND_KEY, { path: '/v1/apps', what: 'apps' }, {
        fetch: fakeApple([
          ['/v1/apps?cursor=2', 200, { data: [{ type: 'apps', id: '2' }] }],
          ['/v1/apps', 200, { data: [{ type: 'apps', id: '1' }], links: { next } }],
        ]),
      })) {
        out.push(page.data.map(d => d.id));
      }
      return out;
    };

    await expect(pages('https://api.appstoreconnect.apple.com/v1/apps?cursor=2')).resolves.toEqual([['1'], ['2']]);
    await expect(pages('https://northwind.example/v1/apps?cursor=2')).rejects.toThrow(/another host/);
  });

  it('finds an app by its exact bundle ID', async () => {
    const net = fakeApple([['/v1/apps', 200, { data: [
      { type: 'apps', id: '1000000001', attributes: { name: 'Northwind Field (dev)', bundleId: 'com.northwind.field.dev', sku: 'NWF-DEV' } },
      { type: 'apps', id: '1000000002', attributes: { name: 'Northwind Field', bundleId: 'com.northwind.field', sku: 'NWF' } },
    ] }]]);

    await expect(findAscApp(NORTHWIND_KEY, 'com.northwind.field', { fetch: net })).resolves.toEqual({ id: '1000000002', name: 'Northwind Field', bundleId: 'com.northwind.field', sku: 'NWF' });
    await expect(findAscApp(NORTHWIND_KEY, 'com.northwind.other', { fetch: net })).resolves.toBeNull();
  });
});

describe('the app\'s reviews', () => {
  const page = {
    data: [
      { type: 'customerReviews', id: 'r-3', attributes: { rating: 1, title: 'Upload stalls', body: 'Stops at 90% on cellular.', reviewerNickname: 'fieldtech', createdDate: '2026-11-20T10:00:00-08:00', territory: 'USA' }, relationships: { response: { data: { type: 'customerReviewResponses', id: 'resp-3' } } } },
      { type: 'customerReviews', id: 'r-2', attributes: { rating: 5, title: 'Great', body: 'Does the job.', reviewerNickname: 'kestrel', createdDate: '2026-11-10T10:00:00-08:00', territory: 'GBR' }, relationships: { response: { data: null } } },
      { type: 'customerReviews', id: 'r-1', attributes: { rating: 4, title: '', body: 'Solid.', reviewerNickname: '', createdDate: '2026-10-01T10:00:00-07:00', territory: 'CAN' } },
    ],
    included: [{ type: 'customerReviewResponses', id: 'resp-3', attributes: { responseBody: 'Thanks, a fix is in 1.2.', lastModifiedDate: '2026-11-21T09:00:00-08:00', state: 'PUBLISHED' } }],
  };

  it('asks for the newest first with their responses, and maps each with its reply', async () => {
    const seen: Seen[] = [];
    const reviews = [];
    for await (const review of ascReviews(NORTHWIND_KEY, '1000000002', {}, { fetch: fakeApple([['/v1/apps/1000000002/customerReviews', 200, page]], seen) })) {
      reviews.push(review);
    }
    const asked = new URL(seen[0]!.url).searchParams;

    expect(asked.get('sort')).toBe('-createdDate');
    expect(asked.get('include')).toBe('response');
    expect(reviews.map(r => [r.id, r.rating, r.territory, r.reply?.body ?? null])).toEqual([
      ['r-3', 1, 'USA', 'Thanks, a fix is in 1.2.'],
      ['r-2', 5, 'GBR', null],
      ['r-1', 4, 'CAN', null],
    ]);
    expect(reviews[0]).toMatchObject({ store: 'app-store', title: 'Upload stalls', author: 'fieldtech', reply: { id: 'resp-3', state: 'PUBLISHED' } });
    expect(reviews[2]).toMatchObject({ title: null, author: null });
  });

  it('stops at the first review written before `since`', async () => {
    const ids = [];
    for await (const review of ascReviews(NORTHWIND_KEY, '1000000002', { since: new Date('2026-11-15T00:00:00Z') }, { fetch: fakeApple([['/v1/apps/1000000002/customerReviews', 200, page]]) })) {
      ids.push(review.id);
    }

    expect(ids).toEqual(['r-3']);
  });
});
