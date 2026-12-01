/**
 * `/rpc/sources/login-choices?connector=<slug>` — the choices the workspace's
 * stored login for a connector offers its source settings: the ad accounts
 * a LinkedIn or Meta login reaches, by name and id (`libs/connect/loginChoices.ts`),
 * the Search Console properties a Google login can read, and the apps an App
 * Store Connect key or Google Play service account sees.
 * Names and ids only; the token never leaves the server. An empty list when
 * no login is stored, so the form falls back to typed entry.
 */

import { clerkAuth as auth } from '@/libs/Auth';
import { loginChoicesFrom } from '@/libs/connect/loginChoices';
import { platformForConnectorSlug } from '@/libs/platforms/registry';
import { resolvePlatformCredential } from '@/services/ApiTokenService';

export async function GET(request: Request) {
  const { orgId } = await auth();
  if (!orgId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const connector = new URL(request.url).searchParams.get('connector') ?? '';
  if (connector === 'search-console') {
    // Google's login stores no list of properties: read it from Search Console.
    try {
      const { searchConsoleSites } = await import('@/services/seo/searchConsole');
      const { propertyLabel } = await import('@/libs/searchConsole/client');
      const { sites } = await searchConsoleSites(orgId);
      return Response.json({ choices: sites.map(s => ({ value: s.siteUrl, label: propertyLabel(s.siteUrl) })) });
    } catch {
      return Response.json({ choices: [] });
    }
  }
  if (connector === 'app-store-connect' || connector === 'google-play') {
    // A store key is not a login, but it reaches a list of apps: the ones a
    // source can read, ticked off rather than typed.
    try {
      const bag = await resolvePlatformCredential(orgId, connector) as Record<string, unknown> | null;
      return Response.json({ choices: bag ? await storeAppChoices(connector, bag) : [] });
    } catch {
      return Response.json({ choices: [] });
    }
  }
  const platform = platformForConnectorSlug(connector);
  if (!platform || !platform.howToConnect?.login) {
    return Response.json({ choices: [] });
  }
  try {
    const bag = await resolvePlatformCredential(orgId, platform.id) as Record<string, unknown> | null;
    return Response.json({ choices: loginChoicesFrom(bag) });
  } catch {
    return Response.json({ choices: [] });
  }
}

/**
 * The apps a stored store key sees, as choices: name and identifier.
 * @param connector - `app-store-connect` or `google-play`.
 * @param bag - The stored credential.
 */
async function storeAppChoices(connector: 'app-store-connect' | 'google-play', bag: Record<string, unknown>): Promise<Array<{ value: string; label: string }>> {
  if (connector === 'app-store-connect') {
    const { appStoreConnectCredentialsFrom, listAscApps } = await import('@/libs/appStoreConnect/client');
    const parsed = appStoreConnectCredentialsFrom(bag);
    return parsed.ok ? (await listAscApps(parsed.credentials)).map(app => ({ value: app.bundleId, label: `${app.name ?? app.bundleId} (${app.bundleId})` })) : [];
  }
  const { googlePlayCredentialsFrom, searchPlayApps } = await import('@/libs/googlePlay/client');
  const parsed = googlePlayCredentialsFrom(bag);
  return parsed.ok ? (await searchPlayApps(parsed.credentials)).map(app => ({ value: app.packageName, label: `${app.name ?? app.packageName} (${app.packageName})` })) : [];
}
