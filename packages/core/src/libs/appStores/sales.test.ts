import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { appStoreConnectCredentialsFrom, appStoreRatings, ascSalesDay } from '@/libs/appStoreConnect/client';
import { resetServiceAccountTokens } from '@/libs/google/serviceAccount';
import { googlePlayCredentialsFrom, playMonthEarnings, playMonthStats } from '@/libs/googlePlay/client';
import { validatePlatformCredential } from '@/libs/platforms/registry';
import { cellNumber, proceedsByCurrency, reportRows, reportText } from './sales';

const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const KEY = { issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey: ec.privateKey, vendorNumber: '80000001' };
const PLAY = { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey: rsa.privateKey, reportsBucket: 'pubsite_prod_rev_00000000000000000001' };

beforeEach(() => resetServiceAccountTokens());

function utf16(text: string): Uint8Array {
  return new Uint8Array([0xFF, 0xFE, ...Buffer.from(text, 'utf16le')]);
}

describe('reading report files', () => {
  it('decodes Play\'s UTF-16 files and plain UTF-8 ones', () => {
    expect(reportText(utf16('Date,Package Name\n2026-11-01,com.northwind.field'))).toBe('Date,Package Name\n2026-11-01,com.northwind.field');
    expect(reportText(strToU8('a,b'))).toBe('a,b');
  });

  it('reads rows by header, numbers with thousands separators, and sums by currency', () => {
    expect(reportRows('Units\tCurrency of Proceeds\n3\tUSD\n', '\t')).toEqual([{ 'Units': '3', 'Currency of Proceeds': 'USD' }]);
    expect([cellNumber('1,234.5'), cellNumber(''), cellNumber('n/a')]).toEqual([1234.5, null, null]);
    expect(proceedsByCurrency([{ currency: 'USD', amount: 0.7 }, { currency: 'EUR', amount: 2 }, { currency: 'USD', amount: 1.4 }], '2026-11')).toEqual([
      { currency: 'USD', amount: 2.1, period: '2026-11' },
      { currency: 'EUR', amount: 2, period: '2026-11' },
    ]);
  });
});

describe('Apple\'s sales reports', () => {
  const header = ['Provider', 'SKU', 'Title', 'Product Type Identifier', 'Units', 'Developer Proceeds', 'Currency of Proceeds', 'Apple Identifier', 'Parent Identifier'].join('\t');
  const report = gzipSync(Buffer.from([
    header,
    ['APPLE', 'NWF', 'Northwind Field', '1F', '12', '0', 'USD', '1000000002', ''].join('\t'),
    ['APPLE', 'NWF', 'Northwind Field', '7F', '40', '0', 'USD', '1000000002', ''].join('\t'),
    ['APPLE', 'NWF', 'Northwind Field', '3F', '2', '0', 'USD', '1000000002', ''].join('\t'),
    ['APPLE', 'NWF.pro.monthly', 'Pro monthly', 'IAY', '3', '4.99', 'USD', '1000000099', 'NWF'].join('\t'),
    ['APPLE', 'KCX', 'Kestrel Notes', '1F', '500', '0', 'USD', '1000000777', ''].join('\t'),
  ].join('\n')));

  function fakeApple(status: number, body: Uint8Array | object, seen: string[] = []) {
    return async (url: string) => {
      seen.push(url);
      return status === 200 ? new Response(body as BodyInit, { status }) : new Response(JSON.stringify(body), { status });
    };
  }

  it('asks for the day\'s summary by vendor number, and counts only this app and its purchases', async () => {
    const seen: string[] = [];
    const day = await ascSalesDay(KEY, '80000001', { id: '1000000002', sku: 'NWF' }, '2026-11-27', { fetch: fakeApple(200, report, seen) });
    const asked = new URL(seen[0]!).searchParams;

    expect([asked.get('filter[vendorNumber]'), asked.get('filter[reportDate]'), asked.get('filter[frequency]'), asked.get('filter[reportType]')]).toEqual(['80000001', '2026-11-27', 'DAILY', 'SALES']);
    expect(day).toEqual({ date: '2026-11-27', downloads: 12, redownloads: 2, updates: 40, uninstalls: null, activeDevices: null, inAppUnits: 3, proceeds: [{ currency: 'USD', amount: 14.97 }] });
  });

  it('reads a day with no sales as zero, and one not made yet as nothing', async () => {
    await expect(ascSalesDay(KEY, '80000001', { id: '1000000002', sku: 'NWF' }, '2026-11-27', { fetch: fakeApple(404, { errors: [{ status: '404', detail: 'There were no sales for the date specified.' }] }) })).resolves.toMatchObject({ downloads: 0, updates: 0 });
    await expect(ascSalesDay(KEY, '80000001', { id: '1000000002', sku: 'NWF' }, '2026-11-29', { fetch: fakeApple(404, { errors: [{ status: '404', detail: 'The report you requested is not available yet.' }] }) })).resolves.toBeNull();
  });

  it('takes a vendor number of digits only, and none at all', () => {
    expect(appStoreConnectCredentialsFrom({ ...KEY, vendorNumber: 'abc' })).toEqual({ ok: false, message: expect.stringContaining('Payments and Financial Reports') });
    expect(appStoreConnectCredentialsFrom({ ...KEY, vendorNumber: '' })).toMatchObject({ ok: true, credentials: { keyId: 'NWKEY00001' } });
  });

  it('reads ratings from Apple\'s public lookup, sending no key', async () => {
    const sent: Array<{ url: string; headers: unknown }> = [];
    const ratings = await appStoreRatings('1000000002', 'GB', { fetch: async (url: string, init?: RequestInit) => {
      sent.push({ url, headers: init?.headers ?? null });
      return new Response(JSON.stringify({ resultCount: 1, results: [{ averageUserRating: 4.6, userRatingCount: 212, averageUserRatingForCurrentVersion: 4.8, userRatingCountForCurrentVersion: 31 }] }), { status: 200 });
    } });

    expect(sent).toEqual([{ url: 'https://itunes.apple.com/lookup?id=1000000002&country=gb', headers: null }]);
    expect(ratings).toEqual({ average: 4.6, count: 212, currentVersion: { average: 4.8, count: 31 }, storefront: 'gb', daily: [] });
  });
});

describe('Play\'s report files', () => {
  const STORAGE = `https://storage.googleapis.com/storage/v1/b/${PLAY.reportsBucket}/o`;

  function fakeStorage(files: Record<string, Uint8Array>, listed: Record<string, string[]> = {}) {
    return async (url: string) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.northwind', expires_in: 3600 }), { status: 200 });
      }
      const u = new URL(url);
      if (u.pathname.endsWith('/o') && u.searchParams.has('prefix')) {
        return new Response(JSON.stringify({ items: (listed[u.searchParams.get('prefix')!] ?? []).map(name => ({ name })) }), { status: 200 });
      }
      const object = decodeURIComponent(url.slice(STORAGE.length + 1).split('?')[0]!);
      const file = files[object];
      return file ? new Response(file as BodyInit, { status: 200 }) : new Response('{"error":{"message":"No such object"}}', { status: 404 });
    };
  }

  it('takes the bucket as Play Console copies it', () => {
    expect(googlePlayCredentialsFrom({ ...PLAY, reportsBucket: 'gs://pubsite_prod_rev_00000000000000000001/' })).toMatchObject({ ok: true, credentials: { reportsBucket: 'pubsite_prod_rev_00000000000000000001' } });

    // Statistics → Copy Cloud Storage URI names the installs folder, and the form takes it as copied.
    const copied = { ...PLAY, reportsBucket: 'gs://pubsite_prod_00000000000000000001/stats/installs/' };

    expect(() => validatePlatformCredential('google-play', copied)).not.toThrow();
    expect(googlePlayCredentialsFrom(copied)).toMatchObject({ ok: true, credentials: { reportsBucket: 'pubsite_prod_00000000000000000001' } });
    expect(googlePlayCredentialsFrom({ ...PLAY, reportsBucket: 'gs://northwind-backups' })).toEqual({ ok: false, message: expect.stringContaining('Copy Cloud Storage URI') });
  });

  it('reads a month\'s installs and ratings by day from the UTF-16 overview files', async () => {
    const stats = await playMonthStats(PLAY, 'com.northwind.field', '202611', { fetch: fakeStorage({
      'stats/installs/installs_com.northwind.field_202611_overview.csv': utf16('Date,Package Name,Daily Device Installs,Daily Device Uninstalls,Daily Device Upgrades,Total User Installs,Daily User Installs,Daily User Uninstalls,Active Device Installs\n2026-11-27,com.northwind.field,9,1,30,410,8,1,352\n'),
      'stats/ratings/ratings_com.northwind.field_202611_overview.csv': utf16('Date,Package Name,Daily Average Rating,Total Average Rating\n2026-11-27,com.northwind.field,NA,4.41\n'),
    }) });

    expect(stats.installs).toEqual([{ date: '2026-11-27', downloads: 8, redownloads: null, updates: 30, uninstalls: 1, activeDevices: 352 }]);
    expect(stats.ratings).toEqual([{ date: '2026-11-27', daily: null, total: 4.41 }]);
  });

  it('answers nothing for a month Play has not written, rather than zeros', async () => {
    await expect(playMonthStats(PLAY, 'com.northwind.field', '202612', { fetch: fakeStorage({}) })).resolves.toEqual({ installs: null, ratings: null });
  });

  it('sums a closed month\'s earnings for this app from the zipped files', async () => {
    const csv = 'Description,Transaction Date,Product id,Merchant Currency,Amount (Merchant Currency)\nGPA.1,Nov 3 2026,com.northwind.field,USD,3.49\nGPA.2,Nov 4 2026,com.northwind.field,USD,-0.52\nGPA.3,Nov 4 2026,com.kestrel.notes,USD,9.99\n';
    const earnings = await playMonthEarnings(PLAY, 'com.northwind.field', '202610', { fetch: fakeStorage(
      { 'earnings/earnings_202610_0000000000000001-0.zip': zipSync({ 'earnings_202610.csv': strToU8(csv) }) },
      { 'earnings/earnings_202610': ['earnings/earnings_202610_0000000000000001-0.zip'] },
    ) });

    expect(proceedsByCurrency(earnings!, '2026-10')).toEqual([{ currency: 'USD', amount: 2.97, period: '2026-10' }]);
  });

  it('says how to add the bucket when the credential has none', async () => {
    const { reportsBucket: _none, ...noBucket } = PLAY;

    await expect(playMonthStats(noBucket, 'com.northwind.field', '202611', { fetch: fakeStorage({}) })).rejects.toThrow(/no reports bucket.*Copy Cloud Storage URI/);
  });
});
