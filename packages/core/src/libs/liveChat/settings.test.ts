/**
 * A source's `liveChat` YAML block read into the settings a chat runs with:
 * off unless it says on and parses, the provider's own defaults where the YAML
 * is silent, and nothing past the limits the sweep is sized for.
 */
import { describe, expect, it } from 'vitest';
import { liveChatSettingsFrom } from './settings';

const provider = { defaultConcurrency: 5, defaultRetry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 } };

describe('liveChatSettingsFrom', () => {
  it('fills every default, the provider\'s for concurrency and retry', () => {
    expect(liveChatSettingsFrom({ liveChat: { enabled: true } }, provider)).toEqual({
      enabled: true,
      idleMinutes: 15,
      waitingMinutes: 60,
      concurrency: 5,
      retry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 },
    });
  });

  it('takes what the YAML sets over the defaults, a retry field at a time', () => {
    const settings = liveChatSettingsFrom({ liveChat: { enabled: true, idleMinutes: 30, waitingMinutes: 5, concurrency: 25, retry: { maxAttempts: 5 } } }, provider);

    expect(settings).toMatchObject({ idleMinutes: 30, waitingMinutes: 5, concurrency: 25, retry: { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 4_000 } });
  });

  it.each([
    ['no block', {}],
    ['no config', null],
    ['enabled false', { liveChat: { enabled: false } }],
    ['a window under five minutes', { liveChat: { enabled: true, idleMinutes: 4 } }],
    ['a window over a day', { liveChat: { enabled: true, waitingMinutes: 1441 } }],
    ['more than 25 closes at once', { liveChat: { enabled: true, concurrency: 26 } }],
    ['a retry more patient than the sweep allows', { liveChat: { enabled: true, retry: { maxDelayMs: 30_001 } } }],
    ['a misspelt field', { liveChat: { enabled: true, idleMinute: 20 } }],
  ])('reads as off with %s, so a broken setting never opens chats', (_label, config) => {
    expect(liveChatSettingsFrom(config, provider).enabled).toBe(false);
  });
});
