import { describe, expect, it } from 'vitest';
import { authUrlFallbackFor } from './authUrlFallback';

describe('sign-in falls back to the public app address in production', () => {
  it('uses NEXT_PUBLIC_APP_URL when AUTH_URL is not set, with nothing to warn about', () => {
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.com' })).toEqual({ authUrl: 'https://app.example.com' });
  });

  it('keeps only the origin, so a path never becomes the auth base path', () => {
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.com/dashboard/?x=1#top' }).authUrl).toBe('https://app.example.com');
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.com/' }).authUrl).toBe('https://app.example.com');
  });

  it('keeps a non-default port', () => {
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.com:8443' }).authUrl).toBe('https://app.example.com:8443');
  });

  it('ignores surrounding whitespace in the env value', () => {
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: '  https://app.example.com\n' }).authUrl).toBe('https://app.example.com');
  });

  it('still serves a plain-http site, and warns that its cookies are not Secure', () => {
    const fallback = authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'http://intranet.example.com:8080' });

    expect(fallback.authUrl).toBe('http://intranet.example.com:8080');
    expect(fallback.warning).toContain('not marked Secure');
  });

  it('never overrides an AUTH_URL or NEXTAUTH_URL the operator set, and stays quiet', () => {
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.com', AUTH_URL: 'https://auth.example.com' })).toEqual({});
    expect(authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://app.example.com', NEXTAUTH_URL: 'https://auth.example.com' })).toEqual({});
    expect(authUrlFallbackFor({ NODE_ENV: 'production', AUTH_URL: 'https://auth.example.com' })).toEqual({});
  });

  it('leaves dev and test servers reading the host from the request, with no warning', () => {
    for (const NODE_ENV of ['development', 'test', undefined]) {
      expect(authUrlFallbackFor({ NODE_ENV, NEXT_PUBLIC_APP_URL: 'https://app.example.com' })).toEqual({});
      expect(authUrlFallbackFor({ NODE_ENV })).toEqual({});
    }
  });

  it('gives no address and says why when NEXT_PUBLIC_APP_URL is missing or blank', () => {
    for (const NEXT_PUBLIC_APP_URL of [undefined, '', '   ']) {
      const fallback = authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL });

      expect(fallback.authUrl).toBeUndefined();
      expect(fallback.warning).toContain('neither AUTH_URL nor NEXT_PUBLIC_APP_URL is set');
    }
  });

  it('gives no address and says why when NEXT_PUBLIC_APP_URL is not a full address', () => {
    for (const NEXT_PUBLIC_APP_URL of ['app.example.com', '//app.example.com', 'https://app example.com']) {
      const fallback = authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL });

      expect(fallback.authUrl).toBeUndefined();
      expect(fallback.warning).toContain('not a full address');
    }
  });

  it('gives no address and says why when NEXT_PUBLIC_APP_URL is not http or https', () => {
    for (const NEXT_PUBLIC_APP_URL of ['ftp://app.example.com', 'javascript:alert(1)', 'file:///etc/hosts']) {
      const fallback = authUrlFallbackFor({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL });

      expect(fallback.authUrl).toBeUndefined();
      expect(fallback.warning).toContain('not an http or https address');
    }
  });
});
