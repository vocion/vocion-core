/**
 * Zendesk as a third-party live chat provider, without a network: how each failure is
 * sorted (which the sweep and the start both act on), which webhook events
 * change a chat (only a rep's own release ends one), which solved tickets
 * name a chat, whether Agent Workspace still holds a conversation, and the
 * webhook secret check. Fixtures are fictional.
 */
import { describe, expect, it } from 'vitest';
import { ConversationsError } from '@/libs/zendesk/conversations';
import { zendeskThirdPartyLiveChatProvider } from './zendesk';

describe('how long a Zendesk start or send can run under the most patient retry the YAML allows', () => {
  it('allows five calls for a start and three, with the one-second second read, for a send, each call up to 5 tries of 15 s with 30 s between', () => {
    const worstCall = 5 * 15_000 + 4 * 30_000;

    expect(zendeskThirdPartyLiveChatProvider.longestStartMs).toBe(5 * worstCall);
    expect(zendeskThirdPartyLiveChatProvider.longestSendMs).toBe(3 * worstCall + 1_000);
  });
});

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

describe('zendeskThirdPartyLiveChatProvider.failureOf', () => {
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
    const failure = zendeskThirdPartyLiveChatProvider.failureOf(new ConversationsError(`Zendesk answered HTTP ${status}.`, status));

    expect(failure).toMatchObject({ close, refused, logDetail: `Zendesk answered HTTP ${status}.` });
  });

  it('sorts Zendesk\'s limit on one conversation as that chat\'s close to try later, not the whole source failing', () => {
    const perConversation = zendeskThirdPartyLiveChatProvider.failureOf(new ConversationsError('Zendesk rate limited releasing the conversation.', 429, false, 'switchboard_too_many_actions'));
    const forTheAccount = zendeskThirdPartyLiveChatProvider.failureOf(new ConversationsError('Zendesk rate limited releasing the conversation.', 429, false, 'too_many_requests'));

    expect([perConversation.close, forTheAccount.close]).toEqual(['try_again', 'source_failing']);
  });

  it('keeps the client\'s word that a send may have left', () => {
    expect(zendeskThirdPartyLiveChatProvider.failureOf(new ConversationsError('reset', null, true)).mayHaveSent).toBe(true);
  });

  it('treats anything that is not Zendesk\'s own error as worth another try, quoting nothing', () => {
    expect(zendeskThirdPartyLiveChatProvider.failureOf(new Error('relation "third_party_live_chat" does not exist'))).toEqual({ close: 'try_again', refused: false, mayHaveSent: false, logDetail: null });
  });
});

describe('zendeskThirdPartyLiveChatProvider.webhookEvents', () => {
  it('reads a rep\'s text reply from Agent Workspace and the rep ending the session, and counts every event received', () => {
    const delivery = {
      events: [
        event('conversation:message', message('business', 'zd:agentWorkspace')),
        event('conversation:message', message('user', 'api:conversations')),
        event('conversation:message', message('business', 'zd:answerBot')),
        event('conversation:message', message('business', 'zd:agentWorkspace', { type: 'image', mediaUrl: 'https://example.com/a.png' })),
        event('conversation:read', { conversation: { id: 'conv_1' } }),
        event('switchboard:releaseControl', release('conv_1', 'zd:agentWorkspace', 'AGENT_END_SESSION')),
        event('switchboard:releaseControl', { ...release('conv_1', 'zd:agentWorkspace', 'AGENT_END_SESSION'), conversation: {} }),
        null,
      ],
    };

    expect(zendeskThirdPartyLiveChatProvider.webhookEvents(delivery)).toEqual({
      events: [
        { type: 'rep_replied', conversationId: 'conv_1', message: { id: 'msg_1', text: 'Hi, Sam here', receivedAt: '2026-12-07T15:01:00Z', authorName: null } },
        { type: 'rep_closed', conversationId: 'conv_1' },
      ],
      received: 8,
    });
  });

  it('carries the rep\'s name from the reply\'s author, so the app can show who answered', () => {
    const named = message('business', 'zd:agentWorkspace');
    named.message.author = { type: 'business', displayName: '  Sam Rivera ' } as typeof named.message.author;

    const { events } = zendeskThirdPartyLiveChatProvider.webhookEvents({ events: [event('conversation:message', named)] });

    expect(events).toEqual([{ type: 'rep_replied', conversationId: 'conv_1', message: { id: 'msg_1', text: 'Hi, Sam here', receivedAt: '2026-12-07T15:01:00Z', authorName: 'Sam Rivera' } }]);
  });

  it.each([
    ['Vocion\'s own release coming back', release('conv_1', 'api', null)],
    ['Agent Workspace letting go of a conversation with no messages', release('conv_1', 'zd:agentWorkspace', 'empty_history_on_passcontrol')],
    ['a release that names no source', { conversation: { id: 'conv_1' }, metadata: { '__zendesk.reason': 'AGENT_END_SESSION' } }],
  ])('ignores %s, which no rep did', (_case, payload) => {
    expect(zendeskThirdPartyLiveChatProvider.webhookEvents({ events: [event('switchboard:releaseControl', payload)] })).toEqual({ events: [], received: 1 });
  });

  it('reads a body with no events as an empty delivery', () => {
    expect([zendeskThirdPartyLiveChatProvider.webhookEvents({}), zendeskThirdPartyLiveChatProvider.webhookEvents(null), zendeskThirdPartyLiveChatProvider.webhookEvents({ events: 'x' })]).toEqual([
      { events: [], received: 0 },
      { events: [], received: 0 },
      { events: [], received: 0 },
    ]);
  });
});

describe('zendeskThirdPartyLiveChatProvider.deskRuleEvents', () => {
  it('reads every chat a solved ticket\'s tags name, once each, whether the tags come as text (split on spaces or commas) or a list', () => {
    expect([
      zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ ticketId: '1001', tags: 'vip vocion_live_chat vocion_chat_12 VOCION_CHAT_12 vocion_chat_30' }),
      zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ ticketId: '1001', tags: ['vocion_live_chat', 'vocion_chat_7', 3] }),
      zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ ticketId: '1001', tags: 'vocion_live_chat,vocion_chat_8, vip' }),
    ]).toEqual([
      { events: [{ type: 'rep_resolved', chatId: 12 }, { type: 'rep_resolved', chatId: 30 }], received: 1 },
      { events: [{ type: 'rep_resolved', chatId: 7 }], received: 1 },
      { events: [{ type: 'rep_resolved', chatId: 8 }], received: 1 },
    ]);
  });

  it('reads the ticket reply trigger\'s body as one ticket_replied event, and the Solved trigger\'s ticketId never as one', () => {
    expect([
      zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ event: 'ticket_replied', ticketId: '4821' }),
      zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ event: 'ticket_replied', ticketId: 4821 }),
      zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ ticketId: '4821', tags: 'vocion vocion-handoff' }),
    ]).toEqual([
      { events: [{ type: 'ticket_replied', ticketId: 4821 }], received: 1 },
      { events: [{ type: 'ticket_replied', ticketId: 4821 }], received: 1 },
      { events: [], received: 1 },
    ]);
  });

  it('reads no ticket from a reply delivery whose ticketId is not a ticket number', () => {
    const bodies = [{ event: 'ticket_replied', ticketId: '' }, { event: 'ticket_replied', ticketId: '0' }, { event: 'ticket_replied', ticketId: '12a' }, { event: 'ticket_replied', ticketId: '-5' }, { event: 'ticket_replied' }, { event: 'ticket_replied', ticketId: '1234567890123456' }];

    expect(bodies.map(body => zendeskThirdPartyLiveChatProvider.deskRuleEvents!(body).events)).toEqual([[], [], [], [], [], []]);
  });

  it('names no chat from a tag that is not exactly a chat tag', () => {
    const tags = 'vocion_live_chat vocion_chat_ vocion_chat_abc vocion_chat_12345678901 old_vocion_chat_5 vocion_chat_5x';

    expect(zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ ticketId: '1001', tags })).toEqual({ events: [], received: 1 });
  });

  it('reads a body that is not a trigger\'s as nothing received', () => {
    expect([zendeskThirdPartyLiveChatProvider.deskRuleEvents!(null), zendeskThirdPartyLiveChatProvider.deskRuleEvents!('vocion_chat_1'), zendeskThirdPartyLiveChatProvider.deskRuleEvents!({ ticketId: '1001' })]).toEqual([
      { events: [], received: 0 },
      { events: [], received: 0 },
      { events: [], received: 1 },
    ]);
  });
});

describe('zendeskThirdPartyLiveChatProvider.webhookSecretMatches', () => {
  const credential = { conversationsWebhookSecret: 'fixture-webhook-secret-0009' };

  it('matches only the stored secret in X-API-Key, and nothing when none is stored', () => {
    expect([
      zendeskThirdPartyLiveChatProvider.webhookSecretMatches(credential, new Headers({ 'x-api-key': 'fixture-webhook-secret-0009' })),
      zendeskThirdPartyLiveChatProvider.webhookSecretMatches(credential, new Headers({ 'x-api-key': 'fixture-webhook-secret-000' })),
      zendeskThirdPartyLiveChatProvider.webhookSecretMatches(credential, new Headers({ authorization: 'fixture-webhook-secret-0009' })),
      zendeskThirdPartyLiveChatProvider.webhookSecretMatches({ conversationsWebhookSecret: '' }, new Headers({ 'x-api-key': '' })),
      zendeskThirdPartyLiveChatProvider.webhookSecretMatches(undefined, new Headers({ 'x-api-key': 'fixture-webhook-secret-0009' })),
    ]).toEqual([true, false, false, false, false]);
  });
});

describe('zendeskThirdPartyLiveChatProvider.connect', () => {
  it('refuses a credential with no Conversations API key, saying what is missing', () => {
    const connected = zendeskThirdPartyLiveChatProvider.connect({ subdomain: 'acme', clientId: 'c', clientSecret: 's' }, zendeskThirdPartyLiveChatProvider.defaultRetry, {});

    expect(connected.ok).toBe(false);
    expect(connected.ok ? '' : connected.message).toMatch(/Conversations/);
  });

  it('counts a 429 that a retry got past, so the sweep\'s rate-limit count is not short', async () => {
    const answers = [new Response('{}', { status: 429 }), new Response('{}', { status: 429 }), new Response('{}', { status: 200 })];
    const connected = zendeskThirdPartyLiveChatProvider.connect(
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

  it.each([
    ['Agent Workspace holds it', { status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd-agentWorkspace', integrationType: 'zd:agentWorkspace' } } } }, true],
    ['nothing holds it', { status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: null } } }, false],
    ['the default responder holds it', { status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd-answerBot', integrationType: 'zd:answerBot' } } } }, false],
    ['Zendesk no longer has it', { status: 404, body: { errors: [{ code: 'conversation_not_found', title: 'Conversation not found' }] } }, false],
  ] as const)('says a rep still has the conversation only when Agent Workspace holds it: %s', async (_case, answer, held) => {
    // The same answer twice: a "not held" is read again before it counts.
    const connection = connectionAnswering([new Response(JSON.stringify(answer.body), { status: answer.status }), new Response(JSON.stringify(answer.body), { status: answer.status })]);

    expect(await connection.stillWithReps({ conversationId: 'conv_1' })).toBe(held);
  });

  it('reads a conversation again before saying no rep holds it, so a hand-off still settling does not end the chat', async () => {
    const released = { conversation: { id: 'conv_1', activeSwitchboardIntegration: null } };
    const held = { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd-agentWorkspace' } } };
    const answers = [new Response(JSON.stringify(released), { status: 200 }), new Response(JSON.stringify(held), { status: 200 })];
    const waits: Array<{ ms: number; answersLeft: number }> = [];

    expect(await connectionAnswering(answers, recordWait.bind(null, waits, answers)).stillWithReps({ conversationId: 'conv_1' })).toBe(true);
    expect(answers).toHaveLength(0);
    // One wait of a second, after the first read and before the second.
    expect(waits).toEqual([{ ms: 1_000, answersLeft: 1 }]);
  });

  it('says no rep holds a conversation Zendesk no longer has on the first read, with no wait and no second read', async () => {
    const answers = [new Response(JSON.stringify({ errors: [{ code: 'conversation_not_found' }] }), { status: 404 }), new Response('{}', { status: 200 })];
    const waits: Array<{ ms: number; answersLeft: number }> = [];

    expect(await connectionAnswering(answers, recordWait.bind(null, waits, answers)).stillWithReps({ conversationId: 'conv_1' })).toBe(false);
    expect(answers).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('throws, rather than guessing, when the conversation cannot be read', async () => {
    const connection = connectionAnswering([new Response('{}', { status: 503 })]);

    await expect(connection.stillWithReps({ conversationId: 'conv_1' })).rejects.toBeInstanceOf(ConversationsError);
  });
});

/**
 * A Zendesk connection whose calls get these answers, in order, with no retry.
 * @param answers - The answers.
 * @param sleep - Its waits; none by default.
 */
function connectionAnswering(answers: Response[], sleep: (ms: number) => Promise<void> = noWait) {
  const connected = zendeskThirdPartyLiveChatProvider.connect(
    { subdomain: 'northwind', conversationsAppId: 'app_fixture_0001', conversationsKeyId: 'app_key_fixture_0002', conversationsKeySecret: 'fixture-key-secret-0003' },
    { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    { fetch: nextAnswerFrom(answers), sleep },
  );
  if (!connected.ok) {
    throw new Error(connected.message);
  }
  return connected.connection;
}

/**
 * A `switchboard:releaseControl` payload.
 * @param conversationId - The conversation.
 * @param sourceType - Who released it: `zd:agentWorkspace` for a rep, `api` for Vocion.
 * @param reason - Zendesk's `__zendesk.reason`, or null for none.
 */
function release(conversationId: string, sourceType: string, reason: string | null) {
  const metadata: Record<string, string> = reason === null ? { vocionChatId: '12' } : { '__zendesk.reason': reason };
  return { conversation: { id: conversationId }, metadata, source: { type: sourceType } };
}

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

/**
 * A wait that returns at once and records how long it was asked for and how
 * many answers were still unread, so a test can see where it fell between calls.
 * @param waits - Where each wait is recorded.
 * @param answers - The connection's answers still unread.
 * @param ms - How long it was asked to wait.
 */
async function recordWait(waits: Array<{ ms: number; answersLeft: number }>, answers: Response[], ms: number): Promise<void> {
  waits.push({ ms, answersLeft: answers.length });
}
