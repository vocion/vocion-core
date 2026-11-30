import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
// next-auth's ESM build imports `next/server` without an extension, which
// plain Node cannot resolve outside Next. Auth.js itself is a stand-in that
// keeps the config builder Auth.ts hands it, so each test can run it under the
// environment it sets up, the way Auth.js runs it on the first request.
const captured = vi.hoisted(() => ({ buildConfig: null as null | (() => unknown) }));
vi.mock('next-auth', () => {
  class CredentialsSignin extends Error {
    code = 'credentials';
  }
  return {
    default: (config: () => unknown) => {
      captured.buildConfig = config;
      return { auth: vi.fn(), handlers: {}, signIn: vi.fn(), signOut: vi.fn(), unstable_update: vi.fn() };
    },
    CredentialsSignin,
  };
});
vi.mock('next-auth/providers/credentials', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/google', () => ({ default: (config: unknown) => config }));
vi.mock('next-auth/providers/microsoft-entra-id', () => ({ default: (config: unknown) => config }));
vi.mock('next/headers', () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));

// Auth.ts builds its config once per process and keeps it, so each test loads
// a fresh copy of the module, the way a new server process does. Returns what
// Auth.ts handed NextAuth: every sign-in check calls it, the first call builds
// the config and later calls get the kept one.
async function loadAuthInFreshProcess(): Promise<() => unknown> {
  vi.resetModules();
  captured.buildConfig = null;
  await import('./Auth');
  // Importing Auth.ts sets it through the next-auth stand-in; TypeScript can't
  // see that and still reads it as null.
  const buildConfig = captured.buildConfig as null | (() => unknown);
  if (!buildConfig) {
    throw new Error('Auth.ts did not hand NextAuth a config builder');
  }
  return buildConfig;
}

// The lines the server printed with console.warn that mention the setting.
function warningsAbout(setting: string, consoleWarn: { mock: { calls: unknown[][] } }): string[] {
  return consoleWarn.mock.calls.map(call => String(call[0])).filter(line => line.includes(setting));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('a production server with no AUTH_URL signs people in at its public address', () => {
  it('gives Auth.js the origin of NEXT_PUBLIC_APP_URL when the config is built', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', undefined);
    vi.stubEnv('NEXTAUTH_URL', undefined);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.northwind.example/dashboard');

    const buildConfig = await loadAuthInFreshProcess();
    buildConfig();

    expect(process.env.AUTH_URL).toBe('https://app.northwind.example');
  });

  it('tells the server output once, not on every sign-in check, when there is no address to fall back to', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('AUTH_URL', undefined);
    vi.stubEnv('NEXTAUTH_URL', undefined);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', undefined);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const buildConfig = await loadAuthInFreshProcess();
    buildConfig();
    buildConfig();
    buildConfig();

    expect(process.env.AUTH_URL).toBeUndefined();
    expect(warningsAbout('NEXT_PUBLIC_APP_URL', consoleWarn)).toHaveLength(1);
  });
});
