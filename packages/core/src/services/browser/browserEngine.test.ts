import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, mayLoad, refuseDeniedSite } from './browserEngine';
import { deniedEnding } from './browserLoop';
import { PRACTICE_ORIGIN } from './practiceSite';

describe('where a person\'s browser may go', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('opens the practice site, which never reaches the network', async () => {
    await expect(mayLoad(`${PRACTICE_ORIGIN}/login`)).resolves.toBe(true);
  });

  it('never opens the box itself, a private network or the cloud metadata address, whatever the page asked', async () => {
    for (const url of ['http://localhost:3000/api/internal/agent-tools', 'http://127.0.0.1:5432', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.8/admin', 'http://[::1]/']) {
      await expect(mayLoad(url)).resolves.toBe(false);
    }
  });

  it('opens only web pages: no files, no other schemes', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.com/x', 'chrome://settings', 'not a url']) {
      await expect(mayLoad(url)).resolves.toBe(false);
    }
  });

  it('opens a named private host when the installation allows it, for a test or a demo', async () => {
    vi.stubEnv('VOCION_BROWSER_ALLOW_HOSTS', 'localhost:4010');

    await expect(mayLoad('http://localhost:4010/portal')).resolves.toBe(true);
    await expect(mayLoad('http://localhost:4011/portal')).resolves.toBe(false);
  });
});

describe('a site of a denied service', () => {
  const deny = { workspace: [], agent: ['gmail'], agentSlug: 'northwind-support' };

  function fakeSession(lists: typeof deny | null) {
    return { deny: lists, denial: null as string | null, page: {} } as unknown as Parameters<typeof act>[0];
  }

  it('is not opened: the action says why and the reason stays on the browser for the run to end with', async () => {
    const s = fakeSession(deny);

    const outcome = await act(s, { kind: 'open', url: 'https://mail.google.com/mail/u/0/' });

    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain('mail.google.com');
    expect(outcome.detail).toContain('northwind-support');
    expect(s.denial).toBe(outcome.detail);
    expect(deniedEnding(s)).toMatchObject({ status: 'failed', summary: outcome.detail, error: outcome.detail });
  });

  it('keeps the first reason and leaves a browser with no lists unrefused', () => {
    const s = fakeSession(deny);

    expect(refuseDeniedSite(s, 'https://mail.google.com/')).not.toBeNull();

    const first = s.denial;
    refuseDeniedSite(s, 'https://mail.google.com/other');

    expect(s.denial).toBe(first);
    expect(refuseDeniedSite(fakeSession(null), 'https://mail.google.com/')).toBeNull();
    expect(deniedEnding(fakeSession(null))).toBeNull();
  });
});
