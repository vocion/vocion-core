/**
 * A source's `thirdPartyLiveChat` YAML block read into the settings a chat runs with:
 * off unless it says on and parses, the provider's own defaults where the YAML
 * is silent, and nothing past the limits the sweep is sized for.
 */
import { describe, expect, it } from 'vitest';
import { thirdPartyLiveChatSettingsFrom } from './settings';

const provider = { defaultConcurrency: 5, defaultRetry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 } };

describe('thirdPartyLiveChatSettingsFrom', () => {
  it('fills every default, the provider\'s for concurrency and retry', () => {
    expect(thirdPartyLiveChatSettingsFrom({ thirdPartyLiveChat: { enabled: true } }, provider)).toEqual({
      enabled: true,
      idleMinutes: 15,
      waitingMinutes: 60,
      concurrency: 5,
      environmentTag: null,
      retry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 },
    });
  });

  it('carries the environment tag a source sets, so its chats\' tickets name the install', () => {
    expect(thirdPartyLiveChatSettingsFrom({ thirdPartyLiveChat: { enabled: true, environmentTag: 'vocion_env-dev2' } }, provider).environmentTag).toBe('vocion_env-dev2');
  });

  it('takes what the YAML sets over the defaults, a retry field at a time', () => {
    const settings = thirdPartyLiveChatSettingsFrom({ thirdPartyLiveChat: { enabled: true, idleMinutes: 30, waitingMinutes: 5, concurrency: 25, retry: { maxAttempts: 5 } } }, provider);

    expect(settings).toMatchObject({ idleMinutes: 30, waitingMinutes: 5, concurrency: 25, retry: { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 4_000 } });
  });

  it.each([
    ['no block', {}],
    ['no config', null],
    ['enabled false', { thirdPartyLiveChat: { enabled: false } }],
    ['a window under five minutes', { thirdPartyLiveChat: { enabled: true, idleMinutes: 4 } }],
    ['a window over a day', { thirdPartyLiveChat: { enabled: true, waitingMinutes: 1441 } }],
    ['more than 25 closes at once', { thirdPartyLiveChat: { enabled: true, concurrency: 26 } }],
    ['a retry more patient than the sweep allows', { thirdPartyLiveChat: { enabled: true, retry: { maxDelayMs: 30_001 } } }],
    ['a misspelt field', { thirdPartyLiveChat: { enabled: true, idleMinute: 20 } }],
    ['an environment tag with a space, which the trigger would read as two tags', { thirdPartyLiveChat: { enabled: true, environmentTag: 'vocion env' } }],
    ['an environment tag with a comma', { thirdPartyLiveChat: { enabled: true, environmentTag: 'vocion,env' } }],
    ['an uppercase environment tag, which Zendesk would lowercase so the trigger never matched', { thirdPartyLiveChat: { enabled: true, environmentTag: 'Vocion_Env' } }],
    ['an empty environment tag', { thirdPartyLiveChat: { enabled: true, environmentTag: '' } }],
    ['an environment tag over 50 characters', { thirdPartyLiveChat: { enabled: true, environmentTag: 'x'.repeat(51) } }],
  ])('reads as off with %s, so a broken setting never opens chats', (_label, config) => {
    expect(thirdPartyLiveChatSettingsFrom(config, provider).enabled).toBe(false);
  });
});
