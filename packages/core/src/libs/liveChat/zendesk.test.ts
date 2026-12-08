/**
 * Zendesk as a live chat provider, without a network: how each failure is
 * sorted (which the sweep and the start both act on), which webhook events
 * change a chat, and the webhook secret check. Fixtures are fictional.
 */
import { describe, expect, it } from 'vitest';
import { ConversationsError } from '@/libs/zendesk/conversations';
import { zendeskLiveChatProvider } from './zendesk';

/**
 * A Conversations API webhook event.
 * @param type - The event type.
 * @param payload - Its payload.
 */
function event(type: string, payload: Record<string, unknown>) {
  return { id: 'evt_1', type, payload };
}

/**
 * A message event's payload.
 * @param authorType - `business` or `user`.
 * @param sourceType - Where it came from, like `zd:agentWorkspace`.
 * @param content - The message content.
 */
function message(authorType: string, sourceType: string, content: Record<string, unknown> = { type: 'text', text: 'Hi, Sam here' }) {
  return { conversation: { id: 'conv_1' }, message: { id: 'msg_1', received: '2026-12-07T15:01:00Z', author: { type: authorType }, source: { type: sourceType }, content } };
}

describe('zendeskLiveChatProvider.failureOf', () => {
  it.each([
    [null, 'source_failing', false],
    [401, 'source_failing', true],
    [403, 'source_failing', true],
    [429, 'source_failing', false],
    [500, 'source_failing', false],
    [503, 'source_failing', false],
    [404, 'already_gone', true],
    [400, 'refused', true],
    [409, 'refused', true],
    [422, 'refused', true],
    [408, 'try_again', false],
    [200, 'closed', false],
  ] as const)('sorts HTTP %s as a close that is %s, refused at start: %s', (status, close, refused) => {
    const failure = zendeskLiveChatProvider.failureOf(new ConversationsError(`Zendesk answered HTTP ${status}.`, status));

    expect(failure).toMatchObject({ close, refused, logDetail: `Zendesk answered HTTP ${status}.` });
  });

  it('keeps the client\'s word that a send may have left', () => {
    expect(zendeskLiveChatProvider.failureOf(new ConversationsError('reset', null, true)).mayHaveSent).toBe(true);
  });

  it('treats anything that is not Zendesk\'s own error as worth another try, quoting nothing', () => {
    expect(zendeskLiveChatProvider.failureOf(new Error('relation "live_chat" does not exist'))).toEqual({ close: 'try_again', refused: false, mayHaveSent: false, logDetail: null });
  });
});

describe('zendeskLiveChatProvider.webhookEvents', () => {
  it('reads a rep\'s text reply from Agent Workspace and the conversation being let go, and counts every event received', () => {
    const delivery = {
      events: [
        event('conversation:message', message('business', 'zd:agentWorkspace')),
        event('conversation:message', message('user', 'api:conversations')),
        event('conversation:message', message('business', 'zd:answerBot')),
        event('conversation:message', message('business', 'zd:agentWorkspace', { type: 'image', mediaUrl: 'https://example.com/a.png' })),
        event('conversation:read', { conversation: { id: 'conv_1' } }),
        event('switchboard:releaseControl', { conversation: { id: 'conv_1' } }),
        event('switchboard:releaseControl', { conversation: {} }),
        null,
      ],
    };

    expect(zendeskLiveChatProvider.webhookEvents(delivery)).toEqual({
      events: [
        { type: 'rep_replied', conversationId: 'conv_1', message: { id: 'msg_1', text: 'Hi, Sam here', receivedAt: '2026-12-07T15:01:00Z' } },
        { type: 'rep_closed', conversationId: 'conv_1' },
      ],
      received: 8,
    });
  });

  it('reads a body with no events as an empty delivery', () => {
    expect([zendeskLiveChatProvider.webhookEvents({}), zendeskLiveChatProvider.webhookEvents(null), zendeskLiveChatProvider.webhookEvents({ events: 'x' })]).toEqual([
      { events: [], received: 0 },
      { events: [], received: 0 },
      { events: [], received: 0 },
    ]);
  });
});

describe('zendeskLiveChatProvider.webhookSecretMatches', () => {
  const credential = { conversationsWebhookSecret: 'fixture-webhook-secret-0009' };

  it('matches only the stored secret in X-API-Key, and nothing when none is stored', () => {
    expect([
      zendeskLiveChatProvider.webhookSecretMatches(credential, new Headers({ 'x-api-key': 'fixture-webhook-secret-0009' })),
      zendeskLiveChatProvider.webhookSecretMatches(credential, new Headers({ 'x-api-key': 'fixture-webhook-secret-000' })),
      zendeskLiveChatProvider.webhookSecretMatches(credential, new Headers({ authorization: 'fixture-webhook-secret-0009' })),
      zendeskLiveChatProvider.webhookSecretMatches({ conversationsWebhookSecret: '' }, new Headers({ 'x-api-key': '' })),
      zendeskLiveChatProvider.webhookSecretMatches(undefined, new Headers({ 'x-api-key': 'fixture-webhook-secret-0009' })),
    ]).toEqual([true, false, false, false, false]);
  });
});

describe('zendeskLiveChatProvider.connect', () => {
  it('refuses a credential with no Conversations API key, saying what is missing', () => {
    const connected = zendeskLiveChatProvider.connect({ subdomain: 'acme', clientId: 'c', clientSecret: 's' }, zendeskLiveChatProvider.defaultRetry, {});

    expect(connected.ok).toBe(false);
    expect(connected.ok ? '' : connected.message).toMatch(/Conversations/);
  });

  it('counts a 429 that a retry got past, so the sweep\'s rate-limit count is not short', async () => {
    const answers = [new Response('{}', { status: 429 }), new Response('{}', { status: 429 }), new Response('{}', { status: 200 })];
    const connected = zendeskLiveChatProvider.connect(
      { subdomain: 'northwind', conversationsAppId: 'app_fixture_0001', conversationsKeyId: 'app_key_fixture_0002', conversationsKeySecret: 'fixture-key-secret-0003' },
      { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
      { fetch: nextAnswerFrom(answers), sleep: noWait },
    );
    if (!connected.ok) {
      throw new Error(connected.message);
    }

    await connected.connection.close({ conversationId: 'conv_1', chatId: '7', reason: 'idle' });

    expect([connected.connection.rateLimitedAnswers(), answers.length]).toEqual([2, 0]);
  });
});

/**
 * A fetch that answers with the next of `answers`, removing it.
 * @param answers - The answers, in order.
 */
function nextAnswerFrom(answers: Response[]): (url: string, init: RequestInit) => Promise<Response> {
  return fetchNextOf.bind(null, answers);
}

/**
 * {@link nextAnswerFrom}'s fetch.
 * @param answers - The answers left.
 */
async function fetchNextOf(answers: Response[]): Promise<Response> {
  const answer = answers.shift();
  if (!answer) {
    throw new Error('No answer left for this call.');
  }
  return answer;
}

/** A sleep that returns at once. */
async function noWait(): Promise<void> {}
