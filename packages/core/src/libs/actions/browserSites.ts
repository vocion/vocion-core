/**
 * The sites a denied service closes to browser runs.
 *
 * A browser run can do by hand what an action does through an API: an agent
 * denied `gmail` could otherwise open mail.google.com and send the email
 * there. So a service on a deny list (`libs/actions/denyList.ts`) also stops
 * a browser run from loading that service's sites, and the run ends with the
 * reason. The `browser` entry stops a run from starting at all.
 *
 * This is a starter map for the common services, not a full list: a service
 * with no sites here is blocked as an action only. Grow it as more services
 * need it. A host is matched exactly, or as a subdomain when written
 * `*.zendesk.com` (which also matches `zendesk.com` itself).
 */

import type { DenyLists, DenyMatch } from './denyMatch';
import { firstDeniedSubject, hasDenyEntries } from './denyMatch';

/** Service → the hosts a browser run may not load while it is denied. */
export const BROWSER_SITE_MAP: Readonly<Record<string, readonly string[]>> = {
  gmail: ['mail.google.com'],
  zendesk: ['*.zendesk.com'],
  chat: ['app.slack.com'],
  repo: ['github.com'],
  hubspot: ['app.hubspot.com'],
  google_ads: ['ads.google.com'],
  app_store: ['appstoreconnect.apple.com'],
};

/**
 * Whether a host matches one pattern from the map.
 * @param host - The lower-case host name.
 * @param pattern - `mail.google.com`, or `*.zendesk.com` for any subdomain.
 */
function hostMatches(host: string, pattern: string): boolean {
  if (!pattern.startsWith('*.')) {
    return host === pattern;
  }
  const domain = pattern.slice(2);
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * The services whose sites include this URL's host. Empty for an address
 * that does not parse or is on no mapped site.
 * @param url - The address the browser is about to load.
 */
export function servicesForUrl(url: string): string[] {
  let host: string;
  try {
    // `mail.google.com.` (a fully qualified name) loads the same site, so the dot goes.
    host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return [];
  }
  const services: string[] = [];
  for (const [service, patterns] of Object.entries(BROWSER_SITE_MAP)) {
    if (patterns.some(pattern => hostMatches(host, pattern))) {
      services.push(service);
    }
  }
  return services;
}

/**
 * The entry that closes this URL to a browser run, or null when the run may
 * load it. Only services in the map close a site; `browser` is checked when
 * the run starts (`deniedBrowserStart`).
 * @param url - The address the browser is about to load.
 * @param lists - The deny lists of the run's workspace and agent.
 */
export function deniedSiteMatch(url: string, lists: DenyLists | null | undefined): DenyMatch | null {
  if (!lists || !hasDenyEntries(lists)) {
    return null;
  }
  const services = servicesForUrl(url);
  if (services.length === 0) {
    return null;
  }
  return firstDeniedSubject(new Set(services), lists);
}

/**
 * The `browser` entry that stops a browser run from starting, or null.
 * @param lists - The deny lists of the run's workspace and agent.
 */
export function deniedBrowserStart(lists: DenyLists | null | undefined): DenyMatch | null {
  if (!lists || !hasDenyEntries(lists)) {
    return null;
  }
  return firstDeniedSubject(new Set(['browser']), lists);
}

/**
 * The reason a site was not loaded, naming the host, the entry and its list.
 * @param url - The address that was refused.
 * @param match - The entry that closed it.
 */
export function deniedSiteSentence(url: string, match: DenyMatch): string {
  let host = url;
  try {
    host = new URL(url).hostname;
  } catch {
    // Not a URL: name it as given.
  }
  const list = match.list === 'workspace'
    ? 'the workspace\'s deny list (defaults.grants.deny in workspace.yaml)'
    : `the deny list of the agent ${match.agentSlug ?? 'running this'} (harness.grants.deny in that agent's YAML)`;
  return `The browser did not open ${host}: "${match.entry}" is on ${list}, and browser runs may not open its sites.`;
}

/**
 * The reason a browser run did not start.
 * @param match - The `browser` entry that stopped it.
 */
export function deniedBrowserStartSentence(match: DenyMatch): string {
  const list = match.list === 'workspace'
    ? 'the workspace\'s deny list (defaults.grants.deny in workspace.yaml)'
    : `the deny list of the agent ${match.agentSlug ?? 'running this'} (harness.grants.deny in that agent's YAML)`;
  return `Browser runs are not allowed here: "browser" is on ${list}.`;
}

/**
 * The sites the lists close, one line per denied service in the map, for
 * workspace:check.
 * @param lists - The two lists.
 */
export function blockedSites(lists: DenyLists): Array<{ hosts: readonly string[]; match: DenyMatch }> {
  if (!hasDenyEntries(lists)) {
    return [];
  }
  const blocked: Array<{ hosts: readonly string[]; match: DenyMatch }> = [];
  for (const [service, hosts] of Object.entries(BROWSER_SITE_MAP)) {
    const match = firstDeniedSubject(new Set([service]), lists);
    if (match) {
      blocked.push({ hosts, match });
    }
  }
  return blocked;
}
