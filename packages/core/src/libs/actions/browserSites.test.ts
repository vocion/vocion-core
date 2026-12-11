/**
 * The sites a denied service closes to browser runs: every mapped host is
 * blocked, a wildcard covers subdomains and the apex, unmapped hosts and empty
 * lists change nothing, and the workspace list is the one reported when both
 * name the service. Every service key must be a real action service, so a typo
 * in the map cannot leave a site silently open.
 */
import { describe, expect, it } from 'vitest';
import { BROWSER_SITE_MAP, deniedBrowserStart, deniedBrowserStartSentence, deniedSiteMatch, deniedSiteSentence } from './browserSites';
import { NO_DENY_LISTS } from './denyMatch';
import { listActions } from './registry';

const AGENT_SLUG = 'northwind-support';

function listsDenying(workspace: string[], agent: string[] = []) {
  return { workspace, agent, agentSlug: AGENT_SLUG };
}

describe('the sites a denied service closes', () => {
  it('blocks every host in the map when its service is denied', () => {
    for (const [service, patterns] of Object.entries(BROWSER_SITE_MAP)) {
      for (const pattern of patterns) {
        const host = pattern.startsWith('*.') ? `team.${pattern.slice(2)}` : pattern;
        const match = deniedSiteMatch(`https://${host}/path`, listsDenying([service]));

        expect(match, `${service} should close ${host}`).toMatchObject({ entry: service, list: 'workspace' });
      }
    }
  });

  it('matches zendesk subdomains and the apex, not a lookalike host', () => {
    const lists = listsDenying([], ['zendesk']);

    expect(deniedSiteMatch('https://northwind.zendesk.com/agent', lists)).toMatchObject({ entry: 'zendesk', list: 'agent', agentSlug: AGENT_SLUG });
    expect(deniedSiteMatch('https://zendesk.com/', lists)).not.toBeNull();
    expect(deniedSiteMatch('https://notzendesk.com/', lists)).toBeNull();
    expect(deniedSiteMatch('https://zendesk.com.example/', lists)).toBeNull();
  });

  it('matches a fully qualified host with trailing dots like the same host without them', () => {
    expect(deniedSiteMatch('https://mail.google.com./', listsDenying(['gmail']))).toMatchObject({ entry: 'gmail', list: 'workspace' });
    expect(deniedSiteMatch('https://mail.google.com../mail/u/0/', listsDenying(['gmail']))).toMatchObject({ entry: 'gmail' });
    expect(deniedSiteMatch('https://x.zendesk.com./', listsDenying([], ['zendesk']))).toMatchObject({ entry: 'zendesk', list: 'agent' });
    expect(deniedSiteMatch('https://zendesk.com.example./', listsDenying([], ['zendesk']))).toBeNull();
  });

  it('allows a host no service maps to, and a service that is not denied', () => {
    expect(deniedSiteMatch('https://northwind-home.example/', listsDenying(['gmail', 'zendesk']))).toBeNull();
    expect(deniedSiteMatch('https://github.com/acme', listsDenying(['gmail']))).toBeNull();
    expect(deniedSiteMatch('not a url', listsDenying(['gmail']))).toBeNull();
  });

  it('reports the workspace list when both lists name the service', () => {
    expect(deniedSiteMatch('https://mail.google.com/', listsDenying(['gmail'], ['gmail']))).toMatchObject({ list: 'workspace' });
  });

  it('allows everything when both lists are empty or absent', () => {
    expect(deniedSiteMatch('https://mail.google.com/', NO_DENY_LISTS)).toBeNull();
    expect(deniedSiteMatch('https://mail.google.com/', null)).toBeNull();
    expect(deniedBrowserStart(NO_DENY_LISTS)).toBeNull();
    expect(deniedBrowserStart(undefined)).toBeNull();
  });

  it('blocks starting a run only for the browser entry, naming the list in the sentence', () => {
    expect(deniedBrowserStart(listsDenying(['gmail']))).toBeNull();

    const match = deniedBrowserStart(listsDenying([], ['browser']));

    expect(match).toMatchObject({ entry: 'browser', list: 'agent' });
    expect(deniedBrowserStartSentence(match!)).toContain(AGENT_SLUG);
    expect(deniedSiteSentence('https://mail.google.com/x', { entry: 'gmail', list: 'workspace', agentSlug: null })).toContain('mail.google.com');
  });

  it('only maps services that are real actions, so a typo cannot leave a site open', () => {
    const ids = listActions().map(action => action.id);

    for (const service of Object.keys(BROWSER_SITE_MAP)) {
      expect(ids.some(id => id.startsWith(`${service}.`)), `no action starts with ${service}.`).toBe(true);
    }
  });
});
