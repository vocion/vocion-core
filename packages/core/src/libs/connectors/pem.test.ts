import { Buffer } from 'node:buffer';
import { createPrivateKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appStoreConnectCredentialsFrom, appStoreConnectToken } from '@/libs/appStoreConnect/client';
import { pemKey } from './pem';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

describe('a pasted private key', () => {
  it.each([
    ['as the file has it', privateKey],
    ['on one line, as a one-line input leaves a .p8', privateKey.replace(/\n/g, '')],
    ['with spaces where its line breaks were', privateKey.replace(/\n/g, ' ')],
    ['with literal \\n, as a JSON key file has it', privateKey.replace(/\n/g, '\\n')],
    ['with Windows line endings and blank space around it', `\n  ${privateKey.replace(/\n/g, '\r\n')}  \n`],
  ])('is rebuilt %s', (_how, pasted) => {
    const rebuilt = pemKey(pasted);

    expect(rebuilt).toBe(privateKey);
    expect(() => createPrivateKey(rebuilt!)).not.toThrow();
  });

  it('is found inside a whole service-account .json pasted into the box', () => {
    const json = JSON.stringify({ type: 'service_account', project_id: 'northwind-field', private_key: privateKey, client_email: 'play-reader@northwind-field.iam.gserviceaccount.com' }, null, 2);

    expect(pemKey(json)).toBe(privateKey);
  });

  it('is refused when there is no key in it', () => {
    expect(pemKey('1234qwer')).toBeNull();
    expect(pemKey('-----BEGIN PRIVATE KEY-----\nnot base64 at all!\n-----END PRIVATE KEY-----')).toBeNull();
    expect(pemKey('-----BEGIN PRIVATE KEY-----MIG-----END PUBLIC KEY-----')).toBeNull();
  });

  it('signs an App Store Connect token when the .p8 was pasted onto one line', () => {
    const parsed = appStoreConnectCredentialsFrom({ issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey: privateKey.replace(/\n/g, '') });

    expect(parsed.ok).toBe(true);

    const token = appStoreConnectToken(parsed.ok ? parsed.credentials : (undefined as never));
    const [header, claims, signature] = token.split('.');

    expect(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('turns a password a manager filled in into a sentence, not a crash', () => {
    expect(appStoreConnectCredentialsFrom({ issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey: '1234qwer' })).toEqual({ ok: false, message: 'The App Store Connect private key should be the whole .p8 file, beginning -----BEGIN PRIVATE KEY-----.' });
  });
});
