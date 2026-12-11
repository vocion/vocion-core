import { describe, expect, it, vi } from 'vitest';
import { fillSecrets, maskSecrets } from './browserLoop';

describe('a secret input', () => {
  const secrets = { password: 'fixture-pass-42' };

  it('reaches the page only as the engine types it', () => {
    expect(fillSecrets('{{password}}', secrets, {})).toBe('fixture-pass-42');
    expect(fillSecrets('{{ password }}', secrets, {})).toBe('fixture-pass-42');
    expect(fillSecrets('{{email}}', secrets, { email: 'ap@larkfield.example' })).toBe('ap@larkfield.example');
    expect(fillSecrets('{{unknown}}', secrets, {})).toBe('{{unknown}}');
  });

  it('is never read back: any echo of its value is its placeholder again', () => {
    expect(maskSecrets('textbox "Password": fixture-pass-42', secrets)).toBe('textbox "Password": {{password}}');
  });
});

describe('goingInCircles', () => {
  it('sees two pages visited in turn three times', async () => {
    const { goingInCircles } = await import('./browserLoop');

    expect(goingInCircles(['click:/users', 'click:/users/new', 'click:/users', 'click:/users/new', 'click:/users', 'click:/users/new'])).toBe(true);
    expect(goingInCircles(['click:/users', 'click:/users/new', 'type:/users/new', 'click:/users/new', 'click:/users', 'click:/users/new'])).toBe(false);
    expect(goingInCircles(['open:/a', 'open:/a', 'open:/a', 'open:/a', 'open:/a', 'open:/a'])).toBe(false);
  });
});

describe('a secret the page echoes back', () => {
  it('is said to have gone in as its real value, so a refused sign-in never blames the placeholder', async () => {
    const { SECRET_ECHO_RULE, typedSecretNote } = await import('./browserLoop');
    const secrets = { password: 'fixture-pass-42', body_html: '<p>x</p>' };

    expect(typedSecretNote('{{password}}', secrets)).toContain('typed the real value of {{password}}');
    expect(typedSecretNote('{{ password }}', secrets)).toContain('{{password}}');
    expect(typedSecretNote('editor@northwind-home.example', secrets)).toBeNull();
    expect(typedSecretNote('{{email}}', secrets)).toBeNull();
    expect(SECRET_ECHO_RULE).toContain('never the braces');
    expect(SECRET_ECHO_RULE).toContain('never blame the placeholder');
  });
});

describe('a page the browser was redirected to', () => {
  it('ends the run failed with the reason, before the page is read or the model called', async () => {
    const { runBrowserLoop } = await import('./browserLoop');
    const { deniedSiteSentence } = await import('@/libs/actions/browserSites');
    const url = 'https://mail.google.com/mail/u/0/';
    const deny = { workspace: ['gmail'], agent: [], agentSlug: null };
    const invoke = vi.fn(async () => {
      throw new Error('the model must not be called');
    });
    const session = { deny, denial: null as string | null, page: { url: () => url, isClosed: () => false } };
    const hooks = { step: vi.fn(async () => {}), wait: vi.fn(), charge: vi.fn(async () => {}), stopped: () => false, now: () => 0 };
    const input = { task: 'Read the open tickets', startUrl: null, inputs: {}, secrets: {}, outputs: [], continuing: true };

    const result = await runBrowserLoop({ bindTools: () => ({ invoke }) } as never, session as never, input as never, hooks as never);

    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('"gmail" is on the workspace\'s deny list') });
    expect(result.summary).toContain('mail.google.com');
    expect(result.summary).toBe(deniedSiteSentence(url, { entry: 'gmail', list: 'workspace', agentSlug: null }));
    expect(invoke).not.toHaveBeenCalled();
    expect(hooks.charge).not.toHaveBeenCalled();
  });
});
