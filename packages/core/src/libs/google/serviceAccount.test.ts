import { Buffer } from 'node:buffer';
import { generateKeyPairSync, verify } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { VendorRequestError } from '@/libs/connectors/vendorHttp';
import { resetServiceAccountTokens, serviceAccountFrom, serviceAccountToken } from './serviceAccount';

const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const NORTHWIND = { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey: KEYS.privateKey };
const KESTREL = { clientEmail: 'play-reader@kestrel-apps.iam.gserviceaccount.com', privateKey: KEYS.privateKey };
const NOW = Date.UTC(2026, 10, 30, 12);

type Seen = { url: string; body: URLSearchParams };

function fakeGoogle(answers: Array<[number, unknown]>, seen: Seen[] = []) {
  let n = 0;
  return async (url: string, init?: RequestInit) => {
    seen.push({ url, body: new URLSearchParams(String(init?.body)) });
    const [status, body] = answers[Math.min(n, answers.length - 1)]!;
    n += 1;
    return new Response(JSON.stringify(body), { status });
  };
}

function claimsOf(seen: Seen): Record<string, unknown> {
  return JSON.parse(Buffer.from(seen.body.get('assertion')!.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
}

beforeEach(() => resetServiceAccountTokens());

describe('reading a service account credential', () => {
  it('names what is missing, and the file it comes from', () => {
    expect(serviceAccountFrom({ clientEmail: NORTHWIND.clientEmail }, 'Google Play')).toEqual({ ok: false, message: 'The Google Play credential is missing its private key. Paste the client_email and private_key values from the service account\'s JSON key.' });
  });

  it('refuses an email that is not a service account', () => {
    expect(serviceAccountFrom({ ...NORTHWIND, clientEmail: 'ops@northwind.example' }, 'Google Play')).toEqual({ ok: false, message: expect.stringContaining('.gserviceaccount.com') });
  });

  it('turns literal \\n sequences from the JSON file back into newlines', () => {
    const r = serviceAccountFrom({ ...NORTHWIND, privateKey: KEYS.privateKey.replace(/\n/g, '\\n') }, 'Google Play');

    expect(r.ok && r.account.privateKey).toBe(KEYS.privateKey);
  });
});

describe('a service account token', () => {
  it('is exchanged for a signed assertion Google can verify, for the scopes asked', async () => {
    const seen: Seen[] = [];
    const token = await serviceAccountToken(NORTHWIND, ['scope-b', 'scope-a'], { vendor: 'Google Play', fetch: fakeGoogle([[200, { access_token: 'ya29.northwind', expires_in: 3599 }]], seen), now: NOW });
    const [header, claims, signature] = seen[0]!.body.get('assertion')!.split('.');

    expect(token).toBe('ya29.northwind');
    expect(seen[0]!.body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(claimsOf(seen[0]!)).toEqual({ iss: NORTHWIND.clientEmail, scope: 'scope-a scope-b', aud: 'https://oauth2.googleapis.com/token', iat: NOW / 1000, exp: NOW / 1000 + 3600 });
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), KEYS.publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('is reused until five minutes before it expires, and kept apart per account', async () => {
    const seen: Seen[] = [];
    const net = fakeGoogle([[200, { access_token: 'ya29.first', expires_in: 3600 }], [200, { access_token: 'ya29.second', expires_in: 3600 }], [200, { access_token: 'ya29.third', expires_in: 3600 }]], seen);

    await expect(serviceAccountToken(NORTHWIND, ['s'], { vendor: 'Google Play', fetch: net, now: NOW })).resolves.toBe('ya29.first');
    await expect(serviceAccountToken(NORTHWIND, ['s'], { vendor: 'Google Play', fetch: net, now: NOW + 54 * 60_000 })).resolves.toBe('ya29.first');
    await expect(serviceAccountToken(KESTREL, ['s'], { vendor: 'Google Play', fetch: net, now: NOW })).resolves.toBe('ya29.second');
    await expect(serviceAccountToken(NORTHWIND, ['s'], { vendor: 'Google Play', fetch: net, now: NOW + 56 * 60_000 })).resolves.toBe('ya29.third');
    expect(seen.map(s => claimsOf(s).iss)).toEqual([NORTHWIND.clientEmail, KESTREL.clientEmail, NORTHWIND.clientEmail]);
  });

  it('passes on Google\'s reason when it refuses the account', async () => {
    const refused = serviceAccountToken(NORTHWIND, ['s'], { vendor: 'Google Play', fetch: fakeGoogle([[400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }]]), now: NOW });

    await expect(refused).rejects.toThrow(VendorRequestError);
    await expect(refused).rejects.toThrow('Google refused the Google Play service account. Check that the email and private key come from the same key, and that the key and the service account are still active. Google said: Invalid JWT Signature.');
  });
});
