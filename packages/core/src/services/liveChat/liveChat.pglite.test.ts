/**
 * Live chat against a real (PGlite) database and a fake Zendesk: the order a
 * chat is opened in, one open chat per person however the starts arrive, a
 * message never sent twice, rep replies stored once however often they are
 * delivered, and the sweep that ends idle chats and recovers what a webhook
 * lost. Fixtures are fictional.
 */
import type { LiveChatDeps } from './liveChat';
import type { Answer } from '@/libs/zendesk/fakeZendesk';
import { eq, inArray, isNull } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/libs/DB';
import { ConversationsError } from '@/libs/zendesk/conversations';
import { FakeZendesk } from '@/libs/zendesk/fakeZendesk';
import { knowledgeSourceSchema, liveChatMessageSchema, liveChatSchema } from '@/models/Schema';
import {
  applyLiveChatWebhook,
  endLiveChat,
  getLiveChat,
  LiveChatError,
  liveChatLogDetail,
  runLiveChatSweep,
  sendLiveChatMessage,
  startLiveChat,
  webhookSecretMatches,
} from './liveChat';

vi.mock('@/libs/DB');

const credentialBags = new Map<string, Record<string, unknown> | undefined>();

vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  return { ...actual, getCredentialsForSource: vi.fn(async (orgId: string, slug: string) => credentialBags.get(`${orgId}/${slug}`)) };
});

const APP = '/sc/v2/apps/app_0001';
const USERS = `${APP}/users`;
const CONVERSATIONS = `${APP}/conversations`;
const PASS = `${APP}/conversations/conv_1/passControl`;
const RELEASE = `${APP}/conversations/conv_1/releaseControl`;
const MESSAGES = `${APP}/conversations/conv_1/messages`;
const CONVERSATION = `${APP}/conversations/conv_1`;
const CALLER = { id: 'golfer-7', name: 'Pat Example', email: 'pat@example.com' };
const KEY_BAG = {
  subdomain: 'acme',
  clientId: 'oauth-client',
  clientSecret: 'fixture-secret-0009',
  conversationsAppId: 'app_0001',
  conversationsKeyId: 'key_0001',
  conversationsKeySecret: 'fixture-key-secret-0009',
  conversationsWebhookSecret: 'fixture-webhook-secret-0009',
};
const START = Date.parse('2026-12-07T15:00:00Z');
/** Past the minute after control reached Agent Workspace, so the sweep reconciles. */
const RECONCILED = START + 4 * 60_000;
/** Past the ten minutes a failed release waits before the sweep tries it again. */
const RETRIED = START + 11 * 60_000;

let orgCount = 0;

/**
 * A workspace no other test has used, with a zendesk source and its credential.
 * @param config - The source's config.
 * @param bag - The credential bag; undefined for none.
 */
async function workspace(config: Record<string, unknown> = { liveChat: { enabled: true } }, bag: Record<string, unknown> | undefined = KEY_BAG): Promise<string> {
  orgCount += 1;
  const orgId = `org_live_chat_${orgCount}`;
  await db.insert(knowledgeSourceSchema).values({ orgId, slug: 'zendesk', kind: 'zendesk', configJson: config });
  credentialBags.set(`${orgId}/zendesk`, bag);
  return orgId;
}

/**
 * A fake Zendesk that opens a chat cleanly, with these answers merged over.
 * @param overrides - Answers by path.
 */
function zendesk(overrides: Record<string, Answer[]> = {}): FakeZendesk {
  return new FakeZendesk({
    [USERS]: [{ status: 201, body: { user: { id: 'user_1', externalId: 'x' } } }],
    [CONVERSATIONS]: [{ status: 201, body: { conversation: { id: 'conv_1' } } }],
    [PASS]: [{ status: 200, body: {} }],
    [MESSAGES]: [{ status: 201, body: { messages: [{ id: 'zd_msg_1' }] } }],
    [RELEASE]: [{ status: 200, body: {} }],
    ...overrides,
  });
}

/**
 * Deps on the fake, with a clock the test moves.
 * @param fake - The fake Zendesk.
 * @param clock - The time, in ms.
 * @param clock.at - Epoch ms.
 */
function deps(fake: FakeZendesk, clock: { at: number } = { at: START }): LiveChatDeps {
  return { conversations: { fetch: (url, init) => fake.send(url, init), sleep: ms => fake.wait(ms), random: () => 0 }, now: () => new Date(clock.at) };
}

/**
 * The pathnames the fake was sent, in order.
 * @param fake - The fake Zendesk.
 */
function order(fake: FakeZendesk): string[] {
  return fake.calls.map(call => `${call.init.method} ${new URL(call.url).pathname}`);
}

/**
 * A webhook delivery as the Conversations API shapes it.
 * @param events - The events.
 */
function delivery(...events: unknown[]) {
  return { app: { id: 'app_0001' }, webhook: { id: 'wh_1', version: 'v2' }, events };
}

/**
 * A rep's reply event.
 * @param id - Zendesk's message id.
 * @param text - What the rep wrote.
 * @param conversationId - The conversation.
 * @param received - When Zendesk says it got the reply.
 */
function repReply(id: string, text: string, conversationId = 'conv_1', received = '2026-12-07T15:01:00Z') {
  return {
    id: `evt_${id}`,
    type: 'conversation:message',
    payload: {
      conversation: { id: conversationId },
      message: { id, received, author: { type: 'business', displayName: 'Sam' }, source: { type: 'zd:agentWorkspace' }, content: { type: 'text', text } },
    },
  };
}

/**
 * The stored chat row.
 * @param chatId - Our id.
 */
async function row(chatId: number) {
  const [chat] = await db.select().from(liveChatSchema).where(eq(liveChatSchema.id, chatId));
  return chat!;
}

/**
 * The stored messages of a chat.
 * @param chatId - Our id.
 */
async function messagesOf(chatId: number) {
  return db.select().from(liveChatMessageSchema).where(eq(liveChatMessageSchema.chatId, chatId)).orderBy(liveChatMessageSchema.id);
}

beforeEach(async () => {
  vi.clearAllMocks();
  // The sweep reads every workspace's chats, so each test starts with none open and none owed a release.
  await db.update(liveChatSchema).set({ state: 'ended', zendeskReleasedAt: new Date(START) }).where(inArray(liveChatSchema.state, ['waiting', 'connected']));
  await db.update(liveChatSchema).set({ zendeskReleasedAt: new Date(START) }).where(isNull(liveChatSchema.zendeskReleasedAt));
  await db.update(liveChatMessageSchema).set({ status: 'failed' }).where(eq(liveChatMessageSchema.status, 'pending'));
});

/**
 * Deps whose network runs `before` ahead of each call, to change the database
 * while a start or a sweep is mid-way.
 * @param base - The deps to wrap.
 * @param fake - The fake Zendesk.
 * @param before - Run with each call's pathname before the fake answers.
 */
function depsWithHook(base: LiveChatDeps, fake: FakeZendesk, before: (path: string) => Promise<void>): LiveChatDeps {
  return { ...base, conversations: { ...base.conversations!, fetch: (url, init) => hookThenSend(before, fake, url, init) } };
}

/**
 * {@link depsWithHook}'s network: the hook, then the fake.
 * @param before - The hook.
 * @param fake - The fake Zendesk.
 * @param url - The request URL.
 * @param init - The request.
 */
async function hookThenSend(before: (path: string) => Promise<void>, fake: FakeZendesk, url: string, init: RequestInit): Promise<Response> {
  await before(new URL(url).pathname);
  return fake.send(url, init);
}

/**
 * A wall clock that reads 0 for its first `reads` reads, then far past any budget.
 * @param reads - How many reads stay at 0.
 */
function jumpingClock(reads: number): () => number {
  let count = 0;
  return () => (count++ < reads ? 0 : 10 * 60_000);
}

/**
 * An open chat already on Zendesk, written straight to the table.
 * @param orgId - The workspace.
 * @param callerId - The end user.
 * @param conversationId - Zendesk's conversation id.
 * @param times - The row's clocks.
 * @param times.updatedAt - When the sweep last visited it, or anything last changed.
 * @param times.lastActivityAt - The idle clock.
 */
async function openChatRow(orgId: string, callerId: string, conversationId: string, times: { updatedAt: number; lastActivityAt: number }) {
  const [chat] = await db.insert(liveChatSchema).values({
    orgId,
    callerId,
    idempotencyKey: 'k1',
    sourceSlug: 'zendesk',
    state: 'waiting',
    zendeskUserId: 'user_1',
    zendeskConversationId: conversationId,
    zendeskOpenedAt: new Date(START - 60 * 60_000),
    createdAt: new Date(START - 60 * 60_000),
    updatedAt: new Date(times.updatedAt),
    lastActivityAt: new Date(times.lastActivityAt),
  }).returning();
  return chat!;
}

/**
 * A fake Zendesk where each named conversation has no new messages and is held by Agent Workspace.
 * @param conversationIds - The conversations.
 */
function quietZendesk(...conversationIds: string[]): FakeZendesk {
  const answers: Record<string, Answer[]> = {};
  for (const id of conversationIds) {
    answers[`${APP}/conversations/${id}/messages`] = [{ status: 200, body: { messages: [] } }];
    answers[`${APP}/conversations/${id}`] = [{ status: 200, body: { conversation: { id, activeSwitchboardIntegration: { name: 'zd:agentWorkspace' } } } }];
  }
  return zendesk(answers);
}

/**
 * Zendesk's answer to GET conversation, with this switchboard holder.
 * @param holder - `activeSwitchboardIntegration`.
 */
function holding(holder: unknown): Answer[] {
  return [{ status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: holder } } }];
}

describe('startLiveChat', () => {
  it('makes the user, opens the conversation, passes it to Agent Workspace, and only then posts the first message', async () => {
    const orgId = await workspace();
    const fake = zendesk();

    const { created, chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'My cart will not charge' }, deps(fake));

    expect(created).toBe(true);
    expect(order(fake)).toEqual([`POST ${USERS}`, `POST ${CONVERSATIONS}`, `POST ${PASS}`, `POST ${MESSAGES}`]);
    expect(JSON.parse(String(fake.sentTo(PASS)[0]!.init.body))).toEqual({ switchboardIntegration: 'zd:agentWorkspace', metadata: { vocionChatId: String(chat.chatId) } });
    expect(JSON.parse(String(fake.sentTo(USERS)[0]!.init.body))).toEqual({ externalId: `vocion:${orgId}:golfer-7`, profile: { givenName: 'Pat Example', email: 'pat@example.com' } });
    expect(chat).toMatchObject({ state: 'waiting', messages: [{ direction: 'user', body: 'My cart will not charge', status: 'sent' }] });
    expect(await row(chat.chatId)).toMatchObject({ zendeskUserId: 'user_1', zendeskConversationId: 'conv_1', sourceSlug: 'zendesk' });
  });

  it('returns the same chat for a repeated key and for a second key while one is open, opening nothing new', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const first = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));
    const callsAfterFirst = fake.calls.length;

    const repeat = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));
    const otherKey = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2' }, deps(fake));

    expect([repeat.created, otherKey.created]).toEqual([false, false]);
    expect([repeat.chat.chatId, otherKey.chat.chatId]).toEqual([first.chat.chatId, first.chat.chatId]);
    expect(fake.calls).toHaveLength(callsAfterFirst);
  });

  it('opens one chat when two starts with different keys race', async () => {
    const orgId = await workspace();
    const fake = zendesk();

    const [a, b] = await Promise.all([
      startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'race-a' }, deps(fake)),
      startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'race-b' }, deps(fake)),
    ]);

    expect(a.chat.chatId).toBe(b.chat.chatId);
    expect(fake.sentTo(CONVERSATIONS)).toHaveLength(1);
  });

  it('returns the chat a key made even after it ended, rather than opening another', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const first = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));
    await endLiveChat({ orgId, callerId: CALLER.id, chatId: first.chat.chatId }, deps(fake));

    const repeat = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));

    expect(repeat).toMatchObject({ created: false, chat: { chatId: first.chat.chatId, state: 'ended' } });
    expect(fake.sentTo(CONVERSATIONS)).toHaveLength(1);
  });

  it('posts a start\'s message only on a new chat, so a repeated start never sends it twice', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));

    const repeat = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2', message: 'Still there?' }, deps(fake));

    expect(repeat).toMatchObject({ created: false, chat: { chatId: chat.chatId } });
    expect(fake.sentTo(MESSAGES)).toHaveLength(0);
    expect(await messagesOf(chat.chatId)).toHaveLength(0);
  });

  it('refuses a start when no zendesk source has live chat enabled', async () => {
    const off = await workspace({ liveChat: { enabled: false } });
    const absent = await workspace({});

    for (const orgId of [off, absent]) {
      await expect(startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()))).rejects.toMatchObject({ code: 'LIVE_CHAT_OFF' });
    }
  });

  it('refuses a start when the credential has no Conversations API key, and opens nothing', async () => {
    const orgId = await workspace({ liveChat: { enabled: true } }, { subdomain: 'acme', clientId: 'c', clientSecret: 's' });
    const fake = zendesk();

    await expect(startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake))).rejects.toMatchObject({ code: 'LIVE_CHAT_NOT_CONFIGURED' });
    expect(fake.calls).toHaveLength(0);
    expect(await db.select().from(liveChatSchema).where(eq(liveChatSchema.orgId, orgId))).toHaveLength(0);
  });

  it('marks the chat failed with a fixed sentence, never Zendesk\'s own words, when the conversation is refused, and a new key can start again', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [CONVERSATIONS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Invalid participant for app_0001' }] } }] });

    const failure = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(refusing)).catch(err => err);
    const stored = await row(failure.chatId);

    expect(failure).toBeInstanceOf(LiveChatError);
    expect(failure.code).toBe('ZENDESK_REFUSED');
    expect(stored.state).toBe('failed');
    expect([failure.message, stored.lastError]).toEqual([
      'Zendesk refused to open the chat. A workspace admin can see why in the server log.',
      'Zendesk refused to open the chat. A workspace admin can see why in the server log.',
    ]);
    expect(refusing.sentTo(PASS)).toHaveLength(0);
    expect(refusing.sentTo(RELEASE)).toHaveLength(0);

    const retry = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2' }, deps(zendesk()));

    expect(retry).toMatchObject({ created: true, chat: { state: 'waiting' } });
  });

  it('lets go of a conversation it made when passing control then failed, so Agent Workspace is not left a chat nobody reads', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [PASS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'No such integration' }] } }] });

    const failure = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(refusing)).catch(err => err);

    expect(await row(failure.chatId)).toMatchObject({ state: 'failed', zendeskConversationId: 'conv_1', zendeskReleasedAt: expect.any(Date) });
    expect(JSON.parse(String(refusing.sentTo(RELEASE)[0]!.init.body))).toEqual({ metadata: { vocionChatId: String(failure.chatId), endedReason: 'failed' } });
  });
});

describe('startLiveChat, while it runs', () => {
  it('refuses a message until control has reached Agent Workspace, so Zendesk\'s own responder never gets it', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const refusals: unknown[] = [];
    const sendDuringPass = depsWithHook(deps(fake), fake, path => trySendingAt(orgId, path === PASS, refusals));

    await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, sendDuringPass);

    expect(refusals).toEqual([expect.objectContaining({ code: 'CHAT_NOT_READY' })]);
    expect(fake.sentTo(MESSAGES)).toHaveLength(0);
  });

  it('lets the conversation go again when the chat ended before control reached Agent Workspace, and posts nothing', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const endedMidStart = depsWithHook(deps(fake), fake, path => endOpenChatsAt(orgId, path === PASS));

    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'Hello?' }, endedMidStart);

    expect(chat.state).toBe('ended');
    expect(order(fake)).toEqual([`POST ${USERS}`, `POST ${CONVERSATIONS}`, `POST ${PASS}`, `POST ${RELEASE}`]);
  });
});

/**
 * Move a chat's idle clock, as a message the person sends does.
 * @param chatId - The chat.
 * @param at - Epoch ms.
 */
async function touch(chatId: number, at: number): Promise<void> {
  await db.update(liveChatSchema).set({ lastActivityAt: new Date(at) }).where(eq(liveChatSchema.id, chatId));
}

/**
 * Move the test clock to `at` when `now` is true: time passing while Zendesk answers.
 * @param clock - The clock the deps read.
 * @param clock.at
 * @param now - Whether to do it on this call.
 * @param at - The new time, epoch ms.
 */
async function moveClockOn(clock: { at: number }, now: boolean, at: number): Promise<void> {
  if (now) {
    clock.at = at;
  }
}

/**
 * Try to send on the workspace's open chat when `now` is true, keeping what it threw.
 * @param orgId - The workspace.
 * @param now - Whether to do it on this call.
 * @param refusals - Where the failure goes.
 */
async function trySendingAt(orgId: string, now: boolean, refusals: unknown[]): Promise<void> {
  if (!now) {
    return;
  }
  const [chat] = await db.select().from(liveChatSchema).where(eq(liveChatSchema.orgId, orgId));
  await sendLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat!.id, text: 'Too soon' }, deps(zendesk())).catch(err => refusals.push(err));
}

/**
 * End a workspace's open chats as the person would, released already, when `now` is true.
 * @param orgId - The workspace.
 * @param now - Whether to do it on this call.
 */
async function endOpenChatsAt(orgId: string, now: boolean): Promise<void> {
  if (now) {
    await db.update(liveChatSchema)
      .set({ state: 'ended', endedReason: 'user', endedAt: new Date(START), zendeskReleasedAt: new Date(START) })
      .where(eq(liveChatSchema.orgId, orgId));
  }
}

describe('sendLiveChatMessage', () => {
  it('marks a message whose send may have left as failed, says it may have arrived, and sends it once', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const dropping = zendesk({ [MESSAGES]: [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })] });

    const message = await sendLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Still there?' }, deps(dropping));

    expect(message).toMatchObject({ status: 'failed', error: expect.stringContaining('may or may not have reached the rep') });
    expect(dropping.sentTo(MESSAGES)).toHaveLength(1);
  });

  it('says plainly that a refused message was not taken, without Zendesk\'s words', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const refusing = zendesk({ [MESSAGES]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Conversation conv_1 is locked' }] } }] });

    const message = await sendLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Hello?' }, deps(refusing));

    expect(message).toMatchObject({ status: 'failed', error: 'Zendesk did not take this message.' });
  });

  it('reads another person\'s chat as not found and an ended chat as closed', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));

    await expect(sendLiveChatMessage({ orgId, callerId: 'someone-else', chatId: chat.chatId, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    await expect(sendLiveChatMessage({ orgId, callerId: CALLER.id, chatId: 99_999_999_999, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });

    await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    await expect(sendLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_CLOSED' });
  });
});

describe('endLiveChat', () => {
  it('ends a waiting chat, lets Zendesk\'s side go, and a second end changes nothing', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));

    const ended = await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));
    await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    expect(ended).toMatchObject({ state: 'ended', endedReason: 'user' });
    expect(fake.sentTo(RELEASE)).toHaveLength(1);
    expect((await row(chat.chatId)).zendeskReleasedAt).not.toBeNull();
  });

  it('still ends the chat when the release fails, and the sweep lets it go later', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));

    const ended = await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(zendesk({ [RELEASE]: [{ status: 503 }] })));

    expect(ended.state).toBe('ended');
    expect((await row(chat.chatId)).zendeskReleasedAt).toBeNull();

    const later = zendesk();
    await runLiveChatSweep(deps(later, { at: RETRIED }));

    expect(later.sentTo(RELEASE)).toHaveLength(1);
    expect((await row(chat.chatId)).zendeskReleasedAt).not.toBeNull();
  });
});

describe('applyLiveChatWebhook', () => {
  it('stores a rep reply once when Zendesk delivers it twice, and connects the chat', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));

    const first = await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi Pat, I can help')), deps(zendesk(), { at: START + 60_000 }));
    const again = await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi Pat, I can help')), deps(zendesk(), { at: START + 2 * 60_000 }));

    expect([first.applied, again.applied]).toEqual([1, 0]);
    expect((await messagesOf(chat.chatId)).map(m => [m.direction, m.body, m.status])).toEqual([['rep', 'Hi Pat, I can help', 'received']]);
    // The chat row is updated (and so locked) before the insert; the redelivery's update is rolled back.
    expect(await row(chat.chatId)).toMatchObject({ state: 'connected', updatedAt: new Date(START + 60_000) });
  });

  it('ignores the user\'s own echoed message, a bot\'s message, and replies to a chat in another workspace or source', async () => {
    const orgId = await workspace();
    const otherOrg = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const echo = { type: 'conversation:message', payload: { conversation: { id: 'conv_1' }, message: { id: 'zd_msg_1', author: { type: 'user' }, content: { type: 'text', text: 'hello' } } } };
    const bot = { type: 'conversation:message', payload: { conversation: { id: 'conv_1' }, message: { id: 'zd_bot', author: { type: 'business' }, source: { type: 'zd:answerBot' }, content: { type: 'text', text: 'Try this' } } } };

    const result = await applyLiveChatWebhook(orgId, 'zendesk', delivery(echo, bot));
    const crossed = await applyLiveChatWebhook(otherOrg, 'zendesk', delivery(repReply('zd_rep_2', 'Wrong workspace')));
    const crossedSource = await applyLiveChatWebhook(orgId, 'zendesk-eu', delivery(repReply('zd_rep_3', 'Wrong desk')));

    expect([result.applied, crossed.applied, crossedSource.applied]).toEqual([0, 0, 0]);
    expect(await messagesOf(chat.chatId)).toHaveLength(0);
    expect((await row(chat.chatId)).state).toBe('waiting');
  });

  it('ignores a release of a conversation id that belongs to another workspace or source', async () => {
    const orgId = await workspace();
    const otherOrg = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const release = delivery({ type: 'switchboard:releaseControl', payload: { conversation: { id: 'conv_1' } } });

    const crossedOrg = await applyLiveChatWebhook(otherOrg, 'zendesk', release);
    const crossedSource = await applyLiveChatWebhook(orgId, 'zendesk-eu', release);

    expect([crossedOrg.applied, crossedSource.applied]).toEqual([0, 0]);
    expect((await row(chat.chatId)).state).toBe('waiting');
  });

  it('dates a rep reply by when Zendesk received it, not when it was stored', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));

    await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hello', 'conv_1', '2026-12-07T15:01:00Z')), deps(zendesk(), { at: START + 9 * 60_000 }));

    expect((await messagesOf(chat.chatId))[0]!.createdAt).toEqual(new Date('2026-12-07T15:01:00Z'));
  });

  it('ends the chat when Zendesk releases the conversation, with nothing left to let go', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));

    await applyLiveChatWebhook(orgId, 'zendesk', delivery({ type: 'switchboard:releaseControl', payload: { conversation: { id: 'conv_1' } } }));

    expect(await row(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep', zendeskReleasedAt: expect.any(Date) });
  });

  it('stores a closing reply that arrives just after Zendesk\'s side let go, but not one long after', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const clock = { at: START + 60_000 };
    await applyLiveChatWebhook(orgId, 'zendesk', delivery({ type: 'switchboard:releaseControl', payload: { conversation: { id: 'conv_1' } } }), deps(zendesk(), clock));

    clock.at = START + 5 * 60_000;
    const soon = await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_bye', 'Glad I could help')), deps(zendesk(), clock));
    clock.at = START + 12 * 60_000;
    const late = await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_late', 'One more thing')), deps(zendesk(), clock));

    expect([soon.applied, late.applied]).toEqual([1, 0]);
    expect((await messagesOf(chat.chatId)).map(m => m.body)).toEqual(['Glad I could help']);
    expect((await row(chat.chatId)).state).toBe('ended');
  });

  it('does not store a reply that arrives after the user ended the chat', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(fake));
    await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    // Seconds later, well inside the late-reply window, which is only for chats Zendesk's side ended.
    const result = await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_3', 'Are you there?')), deps(fake, { at: START + 30_000 }));

    expect(result.applied).toBe(0);
    expect(await messagesOf(chat.chatId)).toHaveLength(0);
  });
});

describe('applyLiveChatWebhook, the idle clock and the size of a delivery', () => {
  it('moves the idle clock to when Zendesk got a reply, never back and never past now', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const at = { at: START + 60_000 };
    const idleClock = [];

    await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_old', 'Older', 'conv_1', '2026-12-07T14:50:00Z')), deps(zendesk(), at));
    idleClock.push((await row(chat.chatId)).lastActivityAt);
    await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_mid', 'Recovered', 'conv_1', '2026-12-07T15:00:30Z')), deps(zendesk(), at));
    idleClock.push((await row(chat.chatId)).lastActivityAt);
    await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_future', 'Clock skew', 'conv_1', '2026-12-07T16:00:00Z')), deps(zendesk(), at));
    idleClock.push((await row(chat.chatId)).lastActivityAt);

    expect(idleClock).toEqual([new Date(START), new Date(START + 30_000), new Date(START + 60_000)]);
  });

  it('reads at most 100 events from one delivery', async () => {
    const orgId = await workspace();
    await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const events = Array.from({ length: 101 }, (_, index) => repReply(`zd_bulk_${index}`, `Reply ${index}`));

    const result = await applyLiveChatWebhook(orgId, 'zendesk', delivery(...events));

    expect(result).toEqual({ events: 100, applied: 100 });
  });
});

describe('liveChatLogDetail', () => {
  it('keeps a database error\'s name and code but never its text, which can hold a person\'s message', () => {
    const dbError = Object.assign(new Error('Failed query: insert into "live_chat_message" params: 42,user,My card number is in here'), { name: 'DrizzleQueryError', cause: { code: '23505' } });
    const zendeskError = new ConversationsError('Zendesk refused POST /conversations (HTTP 400): Invalid participant.', 400);

    expect([liveChatLogDetail(dbError), liveChatLogDetail(zendeskError)]).toEqual(['DrizzleQueryError (23505)', 'Zendesk refused POST /conversations (HTTP 400): Invalid participant.']);
  });
});

describe('webhookSecretMatches', () => {
  it('accepts only the secret stored on the source\'s credential', async () => {
    const orgId = await workspace();
    const noSecret = await workspace({ liveChat: { enabled: true } }, { ...KEY_BAG, conversationsWebhookSecret: undefined });

    expect(await webhookSecretMatches(orgId, 'zendesk', 'fixture-webhook-secret-0009')).toBe(true);
    expect(await webhookSecretMatches(orgId, 'zendesk', 'fixture-webhook-secret-000')).toBe(false);
    expect(await webhookSecretMatches(orgId, 'zendesk', null)).toBe(false);
    expect(await webhookSecretMatches(orgId, 'other-source', 'fixture-webhook-secret-0009')).toBe(false);
    expect(await webhookSecretMatches(noSecret, 'zendesk', '')).toBe(false);
  });
});

describe('getLiveChat', () => {
  it('returns only messages after the cursor, so a poll does not read the whole chat again', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'First' }, deps(zendesk()));
    await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Second')));

    const next = await getLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: chat.cursor! });
    const empty = await getLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: next.cursor! });

    expect(next.messages.map(m => m.body)).toEqual(['Second']);
    expect(empty).toMatchObject({ messages: [], cursor: next.cursor, state: 'connected' });
  });

  it('holds the cursor before a message still pending, so the next read shows how it ended', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const [pending] = await db.insert(liveChatMessageSchema).values({ chatId: chat.chatId, direction: 'user', body: 'Sending', status: 'pending' }).returning();
    await applyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Meanwhile')));

    const first = await getLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: chat.cursor ?? 0 });
    await db.update(liveChatMessageSchema).set({ status: 'sent' }).where(eq(liveChatMessageSchema.id, pending!.id));
    const second = await getLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: first.cursor! });

    expect(first.messages.map(m => [m.body, m.status])).toEqual([['Sending', 'pending'], ['Meanwhile', 'received']]);
    expect(first.cursor).toBe(pending!.id - 1);
    expect(second.messages.map(m => [m.body, m.status])).toEqual([['Sending', 'sent'], ['Meanwhile', 'received']]);
    expect(second.cursor).toBe(second.messages.at(-1)!.id);
  });
});

describe('runLiveChatSweep', () => {
  it('ends a chat idle past the source\'s window and lets it go, and leaves a recent one alone', async () => {
    const orgId = await workspace({ liveChat: { enabled: true, idleMinutes: 10 } });
    const fake = zendesk({ [MESSAGES]: [{ status: 200, body: { messages: [] } }], [CONVERSATION]: [{ status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd:agentWorkspace' } } } }] });
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));

    const early = await runLiveChatSweep(deps(fake, { at: START + 9 * 60_000 }));
    const onTheMinute = await runLiveChatSweep(deps(fake, { at: START + 10 * 60_000 }));

    expect((await row(chat.chatId)).state).toBe('waiting');
    expect([early.endedIdle, onTheMinute.endedIdle]).toEqual([0, 0]);

    await runLiveChatSweep(deps(fake, { at: START + 11 * 60_000 }));

    expect(await row(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'idle', zendeskReleasedAt: new Date(START + 11 * 60_000) });
    expect(JSON.parse(String(fake.sentTo(RELEASE)[0]!.init.body))).toEqual({ metadata: { vocionChatId: String(chat.chatId), endedReason: 'idle' } });
  });

  it('recovers a rep reply the webhook lost, and does not end a chat Agent Workspace still holds', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const fake = zendesk({
      [MESSAGES]: [{ status: 200, body: { messages: [repReply('zd_lost', 'Sorry for the wait').payload.message] } }],
      [CONVERSATION]: [{ status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: { name: 'zd:agentWorkspace' } } } }],
    });

    const result = await runLiveChatSweep(deps(fake, { at: RECONCILED }));

    expect(result.repliesRecovered).toBe(1);
    expect(await row(chat.chatId)).toMatchObject({ state: 'connected' });
    expect((await messagesOf(chat.chatId)).map(m => m.body)).toEqual(['Sorry for the wait']);
  });

  it('ends a chat whose conversation nobody holds any more, as when its ticket closed', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const fake = zendesk({ [MESSAGES]: [{ status: 200, body: { messages: [] } }], [CONVERSATION]: [{ status: 200, body: { conversation: { id: 'conv_1', activeSwitchboardIntegration: null } } }] });

    await runLiveChatSweep(deps(fake, { at: RECONCILED }));

    expect(await row(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep' });
    expect(fake.sentTo(RELEASE)).toHaveLength(0);
  });

  it('leaves a chat open when its holder has no name it can read, or Zendesk answers without the conversation', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const unnamed = zendesk({ [MESSAGES]: [{ status: 200, body: { messages: [] } }], [CONVERSATION]: holding({ id: 'sbi_1' }) });
    const empty = zendesk({ [MESSAGES]: [{ status: 200, body: { messages: [] } }], [CONVERSATION]: [{ status: 200, body: {} }] });

    const first = await runLiveChatSweep(deps(unnamed, { at: RECONCILED }));
    const second = await runLiveChatSweep(deps(empty, { at: RECONCILED + 2 * 60_000 }));

    expect((await row(chat.chatId)).state).toBe('waiting');
    expect(unnamed.sentTo(CONVERSATION)).toHaveLength(1);
    expect([first.errors, second.errors]).toEqual([0, 1]);
  });

  it('leaves a chat alone for a minute after control reached Agent Workspace', async () => {
    const orgId = await workspace();
    await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const fake = zendesk({ [CONVERSATION]: holding(null) });

    await runLiveChatSweep(deps(fake, { at: START + 50_000 }));

    expect(fake.calls).toHaveLength(0);
  });

  it('counts that minute from when control reached Agent Workspace, not from when the chat was made', async () => {
    const orgId = await workspace();
    await db.insert(liveChatSchema).values({ orgId, callerId: 'golfer-9', idempotencyKey: 'k1', sourceSlug: 'zendesk', zendeskUserId: 'user_1', zendeskConversationId: 'conv_1', zendeskOpenedAt: new Date(START), createdAt: new Date(START - 10 * 60_000), updatedAt: new Date(START), lastActivityAt: new Date(START) });
    const fake = quietZendesk('conv_1');

    await runLiveChatSweep(deps(fake, { at: START + 50_000 }));

    expect(fake.calls).toHaveLength(0);

    await runLiveChatSweep(deps(fake, { at: START + 61_000 }));

    expect([fake.sentTo(MESSAGES).length, fake.sentTo(CONVERSATION).length]).toEqual([1, 1]);
  });

  it('leaves a start alone for as long as its calls could take under the source\'s retry policy, then fails it and lets its conversation go', async () => {
    // 5 attempts of 15 s plus 4 waits of 30 s is 195 s a call; 4 calls is 13 minutes.
    const orgId = await workspace({ liveChat: { enabled: true, retry: { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 30_000 } } });
    const [starting] = await db.insert(liveChatSchema).values({ orgId, callerId: 'golfer-9', idempotencyKey: 'k1', sourceSlug: 'zendesk', zendeskUserId: 'user_1', zendeskConversationId: 'conv_1', createdAt: new Date(START), updatedAt: new Date(START), lastActivityAt: new Date(START) }).returning();
    const fake = zendesk({ [CONVERSATION]: holding(null) });

    await runLiveChatSweep(deps(fake, { at: START + 12 * 60_000 }));

    expect((await row(starting!.id)).state).toBe('waiting');
    expect(fake.calls).toHaveLength(0);

    const result = await runLiveChatSweep(deps(fake, { at: START + 14 * 60_000 }));

    expect(result).toMatchObject({ failedStarts: 1, released: 1 });
    expect(await row(starting!.id)).toMatchObject({ state: 'failed', zendeskReleasedAt: new Date(START + 14 * 60_000) });
    expect(order(fake)).toEqual([`POST ${RELEASE}`]);
  });

  it('counts a 429 as Zendesk not answering, and calls that source no more this run', async () => {
    const orgId = await workspace();
    await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    await startLiveChat({ orgId, caller: { id: 'golfer-8', name: 'Lee Example' }, idempotencyKey: 'k1' }, deps(zendesk()));
    const limited = zendesk({ [MESSAGES]: [{ status: 429 }], [CONVERSATION]: [{ status: 429 }] });

    const result = await runLiveChatSweep(deps(limited, { at: RECONCILED }));

    expect(result).toMatchObject({ errors: 1, deferred: 1 });
    expect(limited.sentTo(MESSAGES)).toHaveLength(3);
  });

  it('counts a refused key as failing the source, and calls that source no more this run', async () => {
    const orgId = await workspace();
    await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    await startLiveChat({ orgId, caller: { id: 'golfer-8', name: 'Lee Example' }, idempotencyKey: 'k1' }, deps(zendesk()));
    const revoked = zendesk({ [MESSAGES]: [{ status: 401 }], [CONVERSATION]: [{ status: 401 }] });

    const result = await runLiveChatSweep(deps(revoked, { at: RECONCILED }));

    expect(result).toMatchObject({ errors: 1, deferred: 1 });
    expect(revoked.calls).toHaveLength(1);
  });

  it('ends a chat whose conversation Zendesk no longer has, with nothing left to let go', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const gone = zendesk({ [MESSAGES]: [{ status: 404 }] });

    const result = await runLiveChatSweep(deps(gone, { at: RECONCILED }));

    expect(result).toMatchObject({ endedByRep: 1, errors: 0 });
    expect(await row(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep', zendeskReleasedAt: new Date(RECONCILED) });
    expect(gone.sentTo(RELEASE)).toHaveLength(0);
  });

  it('gives up at once on a release Zendesk refuses outright, and counts a release with an unreadable answer as done', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(zendesk({ [RELEASE]: [{ status: 503 }] })));
    const refusing = zendesk({ [RELEASE]: [{ status: 422, body: { errors: [{ code: 'invalid', title: 'Nothing to release' }] } }] });

    const result = await runLiveChatSweep(deps(refusing, { at: RETRIED }));
    await runLiveChatSweep(deps(refusing, { at: RETRIED + 11 * 60_000 }));

    expect(result).toMatchObject({ releasesGivenUp: 1, errors: 0 });
    expect(refusing.sentTo(RELEASE)).toHaveLength(1);
    expect((await row(chat.chatId)).zendeskReleasedAt).toEqual(new Date(RETRIED));

    const other = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2' }, deps(zendesk()));
    const unreadable = await endLiveChat({ orgId, callerId: CALLER.id, chatId: other.chat.chatId }, deps(zendesk({ [RELEASE]: [{ status: 200, body: '<html>' }] })));

    expect(unreadable.state).toBe('ended');
    expect((await row(other.chat.chatId)).zendeskReleasedAt).toEqual(expect.any(Date));
  });

  it('stores a rep reply a lost webhook missed before ending an idle chat, so the reply keeps it open', async () => {
    const orgId = await workspace();
    const quiet = await openChatRow(orgId, 'golfer-1', 'conv_1', { updatedAt: START, lastActivityAt: START - 20 * 60_000 });
    const fake = zendesk({
      [MESSAGES]: [{ status: 200, body: { messages: [repReply('zd_late', 'Still here', 'conv_1', '2026-12-07T14:59:00Z').payload.message] } }],
      [CONVERSATION]: holding({ name: 'zd:agentWorkspace' }),
    });

    const result = await runLiveChatSweep(deps(fake, { at: START }));

    expect(result).toMatchObject({ repliesRecovered: 1, endedIdle: 0 });
    expect(await row(quiet.id)).toMatchObject({ state: 'connected', lastActivityAt: new Date('2026-12-07T14:59:00Z') });
  });

  it('still ends an idle chat when Zendesk cannot be read first, and when its conversation is gone', async () => {
    const down = await openChatRow(await workspace(), 'golfer-1', 'conv_1', { updatedAt: START, lastActivityAt: START - 20 * 60_000 });
    const gone = await openChatRow(await workspace(), 'golfer-2', 'conv_gone', { updatedAt: START + 1, lastActivityAt: START - 20 * 60_000 });

    const result = await runLiveChatSweep(deps(zendesk({ [MESSAGES]: [{ status: 503 }] }), { at: START }));

    expect(result).toMatchObject({ endedIdle: 2, errors: 1 });
    expect(await row(down.id)).toMatchObject({ state: 'ended', endedReason: 'idle', zendeskReleasedAt: null });
    expect(await row(gone.id)).toMatchObject({ state: 'ended', endedReason: 'idle' });
  });

  it('dates a reply the sweep recovers by the clock after the read, not when the run began', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const clock = { at: RECONCILED };
    const fake = zendesk({
      [MESSAGES]: [{ status: 200, body: { messages: [repReply('zd_lost', 'Sorry', 'conv_1', new Date(RECONCILED + 30_000).toISOString()).payload.message] } }],
      [CONVERSATION]: holding({ name: 'zd:agentWorkspace' }),
    });

    await runLiveChatSweep(depsWithHook(deps(fake, clock), fake, path => moveClockOn(clock, path === MESSAGES, RECONCILED + 60_000)));

    expect((await messagesOf(chat.chatId))[0]!.createdAt).toEqual(new Date(RECONCILED + 30_000));
  });

  it('counts a release refused right after an idle end as given up, so the run warns', async () => {
    const orgId = await workspace();
    const quiet = await openChatRow(orgId, 'golfer-1', 'conv_1', { updatedAt: START, lastActivityAt: START - 20 * 60_000 });
    const refusing = zendesk({ [RELEASE]: [{ status: 422, body: { errors: [{ code: 'invalid', title: 'Nothing to release' }] } }] });

    const result = await runLiveChatSweep(deps(refusing, { at: START }));

    expect(result).toMatchObject({ endedIdle: 1, releasesGivenUp: 1, errors: 0 });
    expect((await row(quiet.id)).zendeskReleasedAt).toEqual(new Date(START));
  });

  it('ends an idle chat but does not call a source that already failed this run', async () => {
    const orgId = await workspace();
    const at = START + 60 * 60_000;
    await openChatRow(orgId, 'golfer-1', 'conv_a', { updatedAt: START, lastActivityAt: at - 60_000 });
    const idle = await openChatRow(orgId, 'golfer-2', 'conv_b', { updatedAt: START + 60_000, lastActivityAt: START });
    const down = zendesk({ [`${APP}/conversations/conv_a/messages`]: [{ status: 503 }] });

    const result = await runLiveChatSweep(deps(down, { at }));

    expect(result).toMatchObject({ endedIdle: 1, errors: 1 });
    expect(await row(idle.id)).toMatchObject({ state: 'ended', endedReason: 'idle', zendeskReleasedAt: null });
    expect(down.calls).toHaveLength(1);
  });

  it('tries a failed release again only after ten minutes, and leaves it when its time runs out', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(zendesk({ [RELEASE]: [{ status: 403 }] })));
    const fake = zendesk();

    await runLiveChatSweep(deps(fake, { at: START + 9 * 60_000 }));
    const outOfTime = await runLiveChatSweep({ ...deps(fake, { at: RETRIED }), wallClock: jumpingClock(1) });

    expect(fake.sentTo(RELEASE)).toHaveLength(0);
    expect(outOfTime.deferred).toBe(1);

    await runLiveChatSweep(deps(fake, { at: RETRIED }));

    expect(fake.sentTo(RELEASE)).toHaveLength(1);
  });

  it('stops calling a source that did not answer for the rest of the run, and tries its other chats next time', async () => {
    const orgId = await workspace();
    await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    await startLiveChat({ orgId, caller: { id: 'golfer-8', name: 'Lee Example' }, idempotencyKey: 'k1' }, deps(zendesk()));
    const down = zendesk({ [MESSAGES]: [{ status: 503 }], [CONVERSATION]: [{ status: 503 }] });

    const result = await runLiveChatSweep(deps(down, { at: RECONCILED }));

    expect(result).toMatchObject({ looked: 2, errors: 1, deferred: 1 });
    expect(down.calls).toHaveLength(1);
  });

  it('runs one sweep at a time', async () => {
    const results = await Promise.all([runLiveChatSweep(deps(zendesk())), runLiveChatSweep(deps(zendesk()))]);

    expect(results.map(result => result.skipped).sort()).toEqual([false, true]);
  });

  it('marks failed a user message a crash left pending, once it is five minutes old', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    const [stuck] = await db.insert(liveChatMessageSchema).values({ chatId: chat.chatId, direction: 'user', body: 'Cut off', status: 'pending', createdAt: new Date(START) }).returning();
    const quiet = zendesk({ [MESSAGES]: [{ status: 200, body: { messages: [] } }], [CONVERSATION]: holding({ name: 'zd:agentWorkspace' }) });

    const before = await runLiveChatSweep(deps(quiet, { at: START + 4 * 60_000 }));
    const after = await runLiveChatSweep(deps(quiet, { at: START + 6 * 60_000 }));

    expect([before.stuckMessagesFailed, after.stuckMessagesFailed]).toEqual([0, 1]);
    expect((await messagesOf(chat.chatId)).find(m => m.id === stuck!.id)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('may or may not have reached the rep') });
  });

  it('counts a release Zendesk answers 404 to as done, since the conversation is gone', async () => {
    const orgId = await workspace();
    const { chat } = await startLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1' }, deps(zendesk()));
    await endLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(zendesk({ [RELEASE]: [{ status: 503 }] })));

    await runLiveChatSweep(deps(zendesk({ [RELEASE]: [{ status: 404, body: { errors: [{ code: 'not_found', title: 'Conversation not found' }] } }] }), { at: RETRIED }));

    expect((await row(chat.chatId)).zendeskReleasedAt).not.toBeNull();
  });

  it('does not end as idle a chat the person wrote to after this run read it', async () => {
    const orgId = await workspace();
    const at = START + 60 * 60_000;
    await openChatRow(orgId, 'golfer-1', 'conv_a', { updatedAt: START, lastActivityAt: at - 60_000 });
    const writing = await openChatRow(orgId, 'golfer-2', 'conv_b', { updatedAt: START + 60_000, lastActivityAt: START });
    const fake = quietZendesk('conv_a', 'conv_b');
    const personWritesMidRun = depsWithHook(deps(fake, { at }), fake, () => touch(writing.id, at));

    const result = await runLiveChatSweep(personWritesMidRun);

    expect(result.endedIdle).toBe(0);
    expect((await row(writing.id)).state).toBe('waiting');
  });

  it('visits the chats it visited least recently first, moves each to the back, and leaves the rest when its time runs out', async () => {
    const orgId = await workspace();
    const at = START + 60 * 60_000;
    const a = await openChatRow(orgId, 'golfer-1', 'conv_a', { updatedAt: START + 10 * 60_000, lastActivityAt: at - 60_000 });
    const b = await openChatRow(orgId, 'golfer-2', 'conv_b', { updatedAt: START + 5 * 60_000, lastActivityAt: at - 60_000 });
    const c = await openChatRow(orgId, 'golfer-3', 'conv_c', { updatedAt: START + 20 * 60_000, lastActivityAt: at - 60_000 });
    const fake = quietZendesk('conv_a', 'conv_b', 'conv_c');

    await runLiveChatSweep(deps(fake, { at }));
    const visited = fake.calls.filter(call => call.url.endsWith('/messages')).map(call => new URL(call.url).pathname.split('/')[6]);

    expect(visited).toEqual(['conv_b', 'conv_a', 'conv_c']);
    expect((await Promise.all([a, b, c].map(chat => row(chat.id)))).map(chat => chat.updatedAt)).toEqual([new Date(at), new Date(at), new Date(at)]);

    await db.update(liveChatSchema).set({ updatedAt: new Date(START) }).where(eq(liveChatSchema.id, b.id));
    const short = await runLiveChatSweep({ ...deps(quietZendesk('conv_a', 'conv_b', 'conv_c'), { at: at + 2 * 60_000 }), wallClock: jumpingClock(2) });

    expect(short).toMatchObject({ looked: 3, deferred: 2 });
    expect((await Promise.all([a, b, c].map(chat => row(chat.id)))).map(chat => chat.updatedAt)).toEqual([new Date(at), new Date(at + 2 * 60_000), new Date(at)]);
  });

  it('lets go of a failed start\'s conversation on a later run', async () => {
    const orgId = await workspace();
    const [failed] = await db.insert(liveChatSchema).values({ orgId, callerId: 'golfer-9', idempotencyKey: 'k1', sourceSlug: 'zendesk', state: 'failed', zendeskConversationId: 'conv_1', createdAt: new Date(START), updatedAt: new Date(START), endedAt: new Date(START) }).returning();
    const fake = zendesk();

    await runLiveChatSweep(deps(fake, { at: RETRIED }));

    expect(JSON.parse(String(fake.sentTo(RELEASE)[0]!.init.body))).toEqual({ metadata: { vocionChatId: String(failed!.id), endedReason: 'failed' } });
    expect((await row(failed!.id)).zendeskReleasedAt).toEqual(new Date(RETRIED));
  });

  it('gives up a release still failing seven days after the chat ended, and keeps trying a younger one', async () => {
    const orgId = await workspace();
    const day = 24 * 60 * 60_000;
    const [old, young] = await db.insert(liveChatSchema).values([
      { orgId, callerId: 'golfer-8', idempotencyKey: 'k1', sourceSlug: 'zendesk', state: 'ended', endedReason: 'user', zendeskConversationId: 'conv_1', endedAt: new Date(START - 8 * day), updatedAt: new Date(START - 6 * day) },
      { orgId, callerId: 'golfer-9', idempotencyKey: 'k1', sourceSlug: 'zendesk', state: 'ended', endedReason: 'user', zendeskConversationId: 'conv_1', endedAt: new Date(START - 6 * day), updatedAt: new Date(START - 6 * day) },
    ]).returning();
    const fake = zendesk({ [RELEASE]: [{ status: 403, body: { errors: [{ code: 'forbidden', title: 'Forbidden' }] } }] });

    const result = await runLiveChatSweep(deps(fake, { at: START }));

    expect(result).toMatchObject({ releasesGivenUp: 1, errors: 1 });
    expect(fake.sentTo(RELEASE)).toHaveLength(1);
    expect([(await row(old!.id)).zendeskReleasedAt, (await row(young!.id)).zendeskReleasedAt]).toEqual([new Date(START), null]);
  });

  it('moves releases it skipped for a failing source to the back', async () => {
    const orgId = await workspace();
    const ended = await db.insert(liveChatSchema).values([
      { orgId, callerId: 'golfer-8', idempotencyKey: 'k1', sourceSlug: 'zendesk', state: 'ended', endedReason: 'user', zendeskConversationId: 'conv_1', endedAt: new Date(START), updatedAt: new Date(START) },
      { orgId, callerId: 'golfer-9', idempotencyKey: 'k1', sourceSlug: 'zendesk', state: 'ended', endedReason: 'user', zendeskConversationId: 'conv_1', endedAt: new Date(START), updatedAt: new Date(START + 1000) },
    ]).returning();
    const fake = zendesk({ [RELEASE]: [{ status: 503 }] });

    const result = await runLiveChatSweep(deps(fake, { at: RETRIED }));

    expect(result).toMatchObject({ errors: 1, deferred: 1 });
    expect(fake.sentTo(RELEASE)).toHaveLength(1);
    expect((await Promise.all(ended.map(chat => row(chat.id)))).map(chat => chat.updatedAt)).toEqual([new Date(RETRIED), new Date(RETRIED)]);
  });

  it('fails a start that never reached Zendesk once it is five minutes old', async () => {
    const orgId = await workspace();
    const [stuck] = await db.insert(liveChatSchema).values({ orgId, callerId: 'golfer-9', idempotencyKey: 'k1', sourceSlug: 'zendesk', createdAt: new Date(START), lastActivityAt: new Date(START) }).returning();

    await runLiveChatSweep(deps(zendesk(), { at: START + 4 * 60_000 }));

    expect((await row(stuck!.id)).state).toBe('waiting');

    await runLiveChatSweep(deps(zendesk(), { at: START + 6 * 60_000 }));

    expect((await row(stuck!.id)).state).toBe('failed');
  });
});
