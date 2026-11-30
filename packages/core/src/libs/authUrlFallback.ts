/**
 * The public address sign-in uses on a production server that wasn't given
 * AUTH_URL.
 *
 * NEXT_PUBLIC_APP_URL and AUTH_URL hold the same value under two names: the
 * address people open the site at, such as `https://app.example.com`. Vocion's
 * own code reads NEXT_PUBLIC_APP_URL (appBaseUrl in libs/links.ts). Auth.js,
 * the sign-in library, reads AUTH_URL (or its older name, NEXTAUTH_URL) and
 * adds its own routes after it
 * (`https://app.example.com/api/auth/callback/google`). This module copies the
 * first into the second, so a deployment sets one address once.
 *
 * Auth.js builds every sign-in redirect from AUTH_URL when it's set, and
 * otherwise from the request (`@auth/core` lib/utils/env.js, createActionURL;
 * next-auth lib/env.js, reqWithEnvURL). Without AUTH_URL a production server
 * also refuses every /api/auth call as UntrustedHost unless AUTH_TRUST_HOST is
 * set (same `@auth/core` file, setEnvDefaults; playwright.config.ts sets
 * AUTH_URL for this reason). So a box running `next start` behind Caddy with
 * neither set refuses sign-in, and one with only AUTH_TRUST_HOST was seen
 * sending signed-in people to https://0.0.0.0:3000 instead of the site.
 *
 * A production deploy already has the public address in NEXT_PUBLIC_APP_URL:
 * infra/aws/update.sh refuses to deploy without it, and so does bootstrap.sh
 * when it pulls a prebuilt image. So sign-in falls back to that address's
 * origin. Only the origin: Auth.js reads a path in AUTH_URL as the auth
 * routes' base path (next-auth lib/env.js, setEnvDefaults), and ours stay at
 * /api/auth. The value is read from the server's environment when it runs,
 * not the one the image was built with, so the container needs it too.
 *
 * Plain http:// stays allowed, since a site can run without TLS (the
 * `:80` site block in infra/aws/Caddyfile), but Auth.js then stops marking
 * its cookies Secure (`@auth/core` lib/init.js, useSecureCookies), so it comes
 * with a warning for the server log.
 */

/** What sign-in should do about AUTH_URL on this server. */
export type AuthUrlFallback = {
  /** The origin to give Auth.js as AUTH_URL; absent leaves Auth.js to its own rules. */
  authUrl?: string;
  /** One sentence for the server log, when production sign-in is set up in a way that breaks or weakens it. */
  warning?: string;
};

/**
 * Decides the AUTH_URL fallback for one server environment.
 *
 * Gives no address, leaving Auth.js to its own rules, when:
 *  - this isn't production: `next dev` trusts the request's host already, and
 *    a laptop may serve on a port other than the one in NEXT_PUBLIC_APP_URL;
 *  - AUTH_URL or NEXTAUTH_URL is set: the operator's choice always wins.
 *    NEXTAUTH_URL alone still leaves production refusing sign-in as
 *    UntrustedHost, since off Vercel and Cloudflare Pages Auth.js trusts the
 *    host only for AUTH_URL or AUTH_TRUST_HOST; infra/aws/README.md says to
 *    use AUTH_URL;
 *  - NEXT_PUBLIC_APP_URL is missing, doesn't parse, or isn't http(s), which
 *    also comes with a warning.
 * @param env - The server's environment: `process.env` in the app, a plain
 *   object in tests.
 */
export function authUrlFallbackFor(env: Readonly<Record<string, string | undefined>>): AuthUrlFallback {
  if (env.NODE_ENV !== 'production') {
    return {};
  }
  if (env.AUTH_URL || env.NEXTAUTH_URL) {
    return {};
  }

  const appUrl = env.NEXT_PUBLIC_APP_URL?.trim();
  if (!appUrl) {
    return { warning: 'Sign-in has no public address: neither AUTH_URL nor NEXT_PUBLIC_APP_URL is set. Set NEXT_PUBLIC_APP_URL to the address people open the app at.' };
  }
  if (!URL.canParse(appUrl)) {
    return { warning: 'Sign-in ignored NEXT_PUBLIC_APP_URL because it is not a full address. Set it like https://app.example.com.' };
  }

  const parsed = new URL(appUrl);
  if (parsed.protocol === 'https:') {
    return { authUrl: parsed.origin };
  }
  if (parsed.protocol === 'http:') {
    return {
      authUrl: parsed.origin,
      warning: 'NEXT_PUBLIC_APP_URL starts with http://, so sign-in cookies are not marked Secure. Use https:// if the site is served over HTTPS.',
    };
  }
  return { warning: 'Sign-in ignored NEXT_PUBLIC_APP_URL because it is not an http or https address. Set it like https://app.example.com.' };
}
