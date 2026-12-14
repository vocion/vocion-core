/**
 * The Conversations API client: where the key secret goes, which failures are
 * tried again and which never are (a message must not reach a rep twice), and
 * how a rep's reply is told from everything else. Every test talks to a fake
 * Zendesk; nothing here reaches the network.
 */
import type { ConversationsCredentials, ConversationsDeps } from './conversations';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  activeSwitchboardIntegrationName,
  backoffMs,
  conversationsCredentialsFrom,
  ConversationsError,
  conversationsRequest,
  findOrCreateUser,
  isRepReply,
  MAX_AUTHOR_NAME_CHARS,
  messageFrom,
  passControl,
  postUserMessage,
} from './conversations';
import { FakeZendesk } from './fakeZendesk';

const KEY: ConversationsCredentials = { subdomain: 'acme', appId: 'app_0001', keyId: 'key_0001', keySecret: 'fixture-key-secret-0001' };
const APP = '/sc/v2/apps/app_0001';
const MESSAGES = `${APP}/conversations/conv_1/messages`;
const RETRY = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 };

/**
 * The fake's network, wait and dice.
 * @param fake - The fake Zendesk.
 */
function depsFor(fake: FakeZendesk): ConversationsDeps {
  return { fetch: (url, init) => fake.send(url, init), sleep: ms => fake.wait(ms), random: () => 0.5 };
}

/**
 * What Node's fetch throws when the connection fails with this code.
 * @param code - Like `ECONNRESET`.
 */
function networkError(code: string): Error {
  return Object.assign(new TypeError('fetch failed'), { cause: { code } });
}

/**
 * An answer whose status arrives but whose body cannot be read, as when the
 * connection drops mid-body.
 * @param status - The HTTP status.
 */
function unreadable(status: number): Response {
  return { ok: status < 400, status, headers: new Headers(), text: () => Promise.reject(new TypeError('terminated')) } as unknown as Response;
}

describe('conversationsCredentialsFrom', () => {
  it('names every missing piece of the key, so an admin knows what to paste', () => {
    const parsed = conversationsCredentialsFrom({ subdomain: 'acme', clientId: 'x', clientSecret: 'y' });

    expect(parsed).toEqual({ ok: false, message: expect.stringContaining('Conversations API app ID, Conversations API key ID, Conversations API key secret') });
  });

  it('refuses an app id that would change the request path', () => {
    const parsed = conversationsCredentialsFrom({ subdomain: 'acme', conversationsAppId: '../other', conversationsKeyId: 'k', conversationsKeySecret: 's' });

    expect(parsed.ok).toBe(false);
  });

  it('reads the key off the shared Zendesk credential, subdomain normalized', () => {
    const parsed = conversationsCredentialsFrom({ subdomain: 'https://ACME.zendesk.com/', conversationsAppId: ' app_0001 ', conversationsKeyId: 'key_0001', conversationsKeySecret: 'fixture-key-secret-0001' });

    expect(parsed).toEqual({ ok: true, credentials: KEY });
  });
});

describe('conversationsRequest', () => {
  it('sends Basic auth with the key id and secret to the account\'s own app path only', async () => {
    const fake = new FakeZendesk({ [`${APP}/conversations/conv_1`]: [{ status: 200, body: { conversation: { id: 'conv_1' } } }] });

    await conversationsRequest(KEY, { path: '/conversations/conv_1', method: 'GET', replaySafe: true }, depsFor(fake), RETRY);

    const [call] = fake.calls;

    expect(call!.url).toBe('https://acme.zendesk.com/sc/v2/apps/app_0001/conversations/conv_1');
    expect((call!.init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('key_0001:fixture-key-secret-0001').toString('base64')}`);
    expect(call!.init.redirect).toBe('error');
  });

  it('refuses a path that climbs out of the app, and sends nothing', async () => {
    const fake = new FakeZendesk({});

    await expect(conversationsRequest(KEY, { path: '/../../../api/v2/users', method: 'GET', replaySafe: true }, depsFor(fake), RETRY)).rejects.toThrow('stay under');
    expect(fake.calls).toHaveLength(0);
  });

  it('waits out a 429 as Zendesk asks and sends a message again, since a 429 did nothing', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 429, headers: { 'retry-after': '1' } }, { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    const posted = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY);

    expect(posted).toEqual({ id: 'msg_1' });
    expect(fake.waits).toEqual([1000]);
    expect(fake.sentTo(MESSAGES)).toHaveLength(2);
  });

  it('reports a 429 that asks for longer than maxDelayMs at once, rather than holding the request open', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 429, headers: { 'retry-after': '2' } }, { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    const failure = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY).catch(err => err);

    expect(failure).toMatchObject({ status: 429, mayHaveSent: false });
    expect(fake.waits).toEqual([]);
    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
  });

  it('stops after maxAttempts 429s and reports the rate limit', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 429 }] });

    const failure = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY).catch(err => err);

    expect(failure).toBeInstanceOf(ConversationsError);
    expect(failure.status).toBe(429);
    expect(fake.sentTo(MESSAGES)).toHaveLength(3);
  });

  it('reports a per-conversation switchboard 429 at once instead of retrying a call that cannot succeed for a minute', async () => {
    const tally = { answered: 0 };
    const fake = new FakeZendesk({ [`${APP}/conversations/conv_1/passControl`]: [{ status: 429, body: { errors: [{ code: 'switchboard_too_many_actions', title: 'A maximum of 10 switchboard actions in the span of 60 seconds is allowed per conversation.' }] } }, { status: 200, body: {} }] });

    const failure = await passControl(KEY, 'conv_1', 'zd-agentWorkspace', { chat: 'fixture' }, { ...depsFor(fake), rateLimits: tally }, RETRY).catch(err => err);

    expect(failure).toBeInstanceOf(ConversationsError);
    expect(failure).toMatchObject({ status: 429, code: 'switchboard_too_many_actions' });
    expect(fake.sentTo(`${APP}/conversations/conv_1/passControl`)).toHaveLength(1);
    expect(fake.waits).toEqual([]);
    expect(tally.answered).toBe(1);
  });

  it('still retries a 429 with another code and no Retry-After', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 429, body: { errors: [{ code: 'too_many_requests', title: 'Slow down' }] } }, { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    const posted = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY);

    expect(posted).toEqual({ id: 'msg_1' });
    expect(fake.sentTo(MESSAGES)).toHaveLength(2);
    expect(fake.waits).toHaveLength(1);
  });

  it('still waits out a switchboard 429 that does send Retry-After', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 429, headers: { 'retry-after': '1' }, body: { errors: [{ code: 'switchboard_too_many_actions' }] } }, { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY);

    expect(fake.sentTo(MESSAGES)).toHaveLength(2);
    expect(fake.waits).toEqual([1000]);
  });

  it('never sends a message twice after a connection that dropped once it was sent', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [networkError('ECONNRESET'), { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    const failure = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY).catch(err => err);

    expect(failure).toBeInstanceOf(ConversationsError);
    expect(failure.mayHaveSent).toBe(true);
    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
  });

  it('sends a message again when the connection was refused, because it never left', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [networkError('ECONNREFUSED'), { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    const posted = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY);

    expect(posted).toEqual({ id: 'msg_1' });
    expect(fake.sentTo(MESSAGES)).toHaveLength(2);
  });

  it('retries a replay-safe call after a dropped connection', async () => {
    const path = `${APP}/conversations/conv_1/passControl`;
    const fake = new FakeZendesk({ [path]: [networkError('ECONNRESET'), { status: 200, body: {} }] });

    await passControl(KEY, 'conv_1', 'zd:agentWorkspace', {}, depsFor(fake), RETRY);

    expect(fake.sentTo(path)).toHaveLength(2);
  });

  it('does not retry a 5xx on a message, and says the message may have arrived', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 503 }, { status: 201, body: { messages: [{ id: 'msg_1' }] } }] });

    await expect(postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY)).rejects.toMatchObject({ status: 503, mayHaveSent: true });
    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
  });

  it('says a message may have arrived when a 5xx answer\'s body is lost, and not when a 4xx\'s is', async () => {
    const failures = [];
    for (const status of [500, 400]) {
      const deps: ConversationsDeps = { fetch: async () => unreadable(status), sleep: async () => {}, random: () => 0.5 };
      failures.push(await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', deps, RETRY).catch(err => err));
    }

    expect(failures.map(failure => [failure.status, failure.mayHaveSent])).toEqual([[500, true], [400, false]]);
  });

  it('says a message may have arrived when a 2xx answer has no usable body, a lost body or no message id', async () => {
    const notJson = new FakeZendesk({ [MESSAGES]: [{ status: 200, body: 'ok' }] });
    const noId = new FakeZendesk({ [MESSAGES]: [{ status: 201, body: { messages: [] } }] });
    const lostBody: ConversationsDeps = { fetch: async () => unreadable(200), sleep: async () => {}, random: () => 0.5 };

    const failures = [
      await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(notJson), RETRY).catch(err => err),
      await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(noId), RETRY).catch(err => err),
      await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', lostBody, RETRY).catch(err => err),
    ];

    expect(failures.map(failure => failure.mayHaveSent)).toEqual([true, true, true]);
  });

  it('says a refused message (4xx) did not arrive', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Bad message' }] } }] });

    await expect(postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY)).rejects.toMatchObject({ status: 400, mayHaveSent: false });
  });

  it('blanks the key secret out of Zendesk\'s own words', async () => {
    const fake = new FakeZendesk({ [MESSAGES]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Bad key fixture-key-secret-0001 sent' }] } }] });

    const failure = await postUserMessage(KEY, 'conv_1', 'user_1', 'Hello', depsFor(fake), RETRY).catch(err => err);

    expect(failure.message).toContain('Bad key [redacted] sent');
    expect(failure.message).not.toContain('fixture-key-secret-0001');
  });
});

describe('activeSwitchboardIntegrationName', () => {
  it('reads which integration holds the conversation, and null when none does', async () => {
    const fake = new FakeZendesk({
      [`${APP}/conversations/conv_1`]: [
        { status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd-agentWorkspace' } } } },
        { status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: null } } },
      ],
    });

    const held = await activeSwitchboardIntegrationName(KEY, 'conv_1', depsFor(fake), RETRY);
    const released = await activeSwitchboardIntegrationName(KEY, 'conv_1', depsFor(fake), RETRY);

    expect([held, released]).toEqual(['zd-agentWorkspace', null]);
  });

  it('retries the read after a dropped connection, since reading changes nothing', async () => {
    const fake = new FakeZendesk({
      [`${APP}/conversations/conv_1`]: [
        networkError('ECONNRESET'),
        { status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd-agentWorkspace' } } } },
      ],
    });

    expect(await activeSwitchboardIntegrationName(KEY, 'conv_1', depsFor(fake), RETRY)).toBe('zd-agentWorkspace');
    expect(fake.sentTo(`${APP}/conversations/conv_1`)).toHaveLength(2);
  });

  it('throws on an answer with no conversation in it, rather than reading it as released', async () => {
    const fake = new FakeZendesk({ [`${APP}/conversations/conv_1`]: [{ status: 200, body: {} }] });

    await expect(activeSwitchboardIntegrationName(KEY, 'conv_1', depsFor(fake), RETRY)).rejects.toBeInstanceOf(ConversationsError);
  });

  it('keeps Zendesk\'s error code, so a limit on one conversation can be told from one on the account', async () => {
    const fake = new FakeZendesk({ [`${APP}/conversations/conv_1`]: [{ status: 404, body: { errors: [{ code: 'conversation_not_found', title: 'Conversation not found' }] } }] });

    await expect(activeSwitchboardIntegrationName(KEY, 'conv_1', depsFor(fake), RETRY)).rejects.toMatchObject({ status: 404, code: 'conversation_not_found' });
  });
});

describe('findOrCreateUser', () => {
  it('reads an existing user back by external id when the create answers 409', async () => {
    const getPath = `${APP}/users/${encodeURIComponent('vocion:org_1:doc 7')}`;
    const fake = new FakeZendesk({
      [`${APP}/users`]: [{ status: 409, body: { errors: [{ code: 'conflict', title: 'User already exists' }] } }],
      [getPath]: [{ status: 200, body: { user: { id: 'user_9', externalId: 'vocion:org_1:doc 7' } } }],
    });

    const user = await findOrCreateUser(KEY, { externalId: 'vocion:org_1:doc 7', givenName: 'Pat Example' }, depsFor(fake), RETRY);

    expect(user).toEqual({ id: 'user_9', externalId: 'vocion:org_1:doc 7' });
    expect(fake.sentTo(getPath)).toHaveLength(1);
  });
});

describe('isRepReply', () => {
  it('counts only a business text message from Agent Workspace as a rep reply', () => {
    const rep = messageFrom({ id: 'm1', author: { type: 'business' }, source: { type: 'zd:agentWorkspace' }, content: { type: 'text', text: 'Hi, I can help' } });
    const echo = messageFrom({ id: 'm2', author: { type: 'user' }, source: { type: 'api' }, content: { type: 'text', text: 'Hello' } });
    const bot = messageFrom({ id: 'm3', author: { type: 'business' }, source: { type: 'zd:answerBot' }, content: { type: 'text', text: 'Try this article' } });
    const image = messageFrom({ id: 'm4', author: { type: 'business' }, source: { type: 'zd:agentWorkspace' }, content: { type: 'image', mediaUrl: 'https://example.com/a.png' } });

    expect([rep, echo, bot, image].map(message => isRepReply(message!))).toEqual([true, false, false, false]);
  });
});

describe('messageFrom, the author\'s name', () => {
  it('reads the name Zendesk shows for the author, trimmed, and null when it is missing, blank or not text', () => {
    const named = messageFrom({ id: 'm1', author: { type: 'business', displayName: ' Sam Rivera ' }, content: { type: 'text', text: 'Hi' } });
    const missing = messageFrom({ id: 'm2', author: { type: 'business' }, content: { type: 'text', text: 'Hi' } });
    const blank = messageFrom({ id: 'm3', author: { type: 'business', displayName: '   ' }, content: { type: 'text', text: 'Hi' } });
    const notText = messageFrom({ id: 'm4', author: { type: 'business', displayName: 42 }, content: { type: 'text', text: 'Hi' } });

    expect([named, missing, blank, notText].map(message => message!.authorName)).toEqual(['Sam Rivera', null, null, null]);
  });

  it('keeps the name plain text the app can show beside a message: no control characters, and no longer than the cap', () => {
    const withControls = messageFrom({ id: 'm1', author: { type: 'business', displayName: 'Sam\u0000 Riv\u001Bera\n' }, content: { type: 'text', text: 'Hi' } });
    const onlyControls = messageFrom({ id: 'm2', author: { type: 'business', displayName: '\u0007\u0008' }, content: { type: 'text', text: 'Hi' } });
    const long = messageFrom({ id: 'm3', author: { type: 'business', displayName: 'R'.repeat(MAX_AUTHOR_NAME_CHARS + 50) }, content: { type: 'text', text: 'Hi' } });
    // An emoji (two UTF-16 units) straddling the cut is dropped whole, never left as half a character.
    const emojiAtCut = messageFrom({ id: 'm4', author: { type: 'business', displayName: `${'R'.repeat(MAX_AUTHOR_NAME_CHARS - 1)}\u{1F600}` }, content: { type: 'text', text: 'Hi' } });

    expect(withControls!.authorName).toBe('Sam Rivera');
    expect(onlyControls!.authorName).toBeNull();
    expect(long!.authorName).toBe('R'.repeat(MAX_AUTHOR_NAME_CHARS));
    expect(emojiAtCut!.authorName).toBe('R'.repeat(MAX_AUTHOR_NAME_CHARS - 1));
  });
});

describe('backoffMs', () => {
  it('doubles the ceiling each attempt and never passes the cap', () => {
    const top = () => 0.999;

    expect([0, 1, 2, 3, 10].map(attempt => backoffMs(attempt, RETRY, top))).toEqual([99, 199, 399, 799, 999]);
  });
});
