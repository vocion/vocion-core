/**
 * Starting, sending, ending and reading a third-party live chat against a real (PGlite)
 * database and a fake Zendesk: the order a chat is opened in, one open chat per
 * conversation however the starts arrive, the timeouts a chat carries from its
 * source, a message never sent twice, and a close that fails left for the
 * sweep. Webhook rules are in `webhook.pglite.test.ts`, the sweep's in
 * `sweep.pglite.test.ts`. Fixtures are fictional.
 */
import type { ThirdPartyLiveChatDeps } from './chats';
import type { FakeZendesk } from '@/libs/zendesk/fakeZendesk';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/libs/DB';
import { thirdPartyLiveChatMessageSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import { endChat, ThirdPartyLiveChatError, thirdPartyLiveChatHttpStatus, thirdPartyLiveChatLogDetail } from './chats';
import { closeEndedChat } from './close';
import { runThirdPartyLiveChatSweep } from './sweep';
import {
  CALLER,
  CONVERSATION,
  CONVERSATIONS,
  delivery,
  deps,
  FIRST_MESSAGE,
  heldBy,
  MESSAGES,
  messagesOf,
  MINUTE,
  order,
  PASS,
  RELEASE,
  repReply,
  row,
  setSourceConfig,
  settleEveryChat,
  START,
  USERS,
  workspace,
  zendesk,
} from './testKit';
import { endThirdPartyLiveChat, getThirdPartyLiveChat, sendThirdPartyLiveChatMessage, startThirdPartyLiveChat } from './thirdPartyLiveChat';
import { applyThirdPartyLiveChatWebhook } from './webhook';

vi.mock('@/libs/DB');

vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  const { credentialFor } = await import('./testKit');
  return { ...actual, getCredentialsForSource: vi.fn(credentialFor) };
});

beforeEach(async () => {
  vi.clearAllMocks();
  await settleEveryChat();
});

/**
 * Deps whose network runs `before` ahead of each call, to change the database
 * while a start is mid-way.
 * @param base - The deps to wrap.
 * @param fake - The fake Zendesk.
 * @param before - Run with each call's pathname before the fake answers.
 */
function depsWithHook(base: ThirdPartyLiveChatDeps, fake: FakeZendesk, before: (path: string) => Promise<void>): ThirdPartyLiveChatDeps {
  return { ...base, http: { ...base.http, fetch: (url, init) => hookThenSend(before, fake, url, init) } };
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
 * A hook that runs one sweep, a millisecond later, the first time a message is
 * posted: a sweep landing while the person's end is posting the rep's note.
 * @param state - Whether it has run.
 * @param state.ran - Set once it has.
 * @param fake - The fake Zendesk the sweep calls.
 * @param path - The call's pathname.
 */
async function sweepOnFirstNote(state: { ran: boolean }, fake: FakeZendesk, path: string): Promise<void> {
  if (state.ran || path !== MESSAGES) {
    return;
  }
  state.ran = true;
  await runThirdPartyLiveChatSweep(deps(fake, { at: START + 1 }));
}

/**
 * Zendesk's answer to a message post, with this id: the start's first message
 * already took the default one, and a chat's message ids are unique.
 * @param id - Zendesk's message id.
 */
function postedAs(id: string) {
  return { [MESSAGES]: [{ status: 201, body: { messages: [{ id }] } }] };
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
  const [chat] = await db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.orgId, orgId));
  await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat!.id, text: 'Too soon' }, deps(zendesk())).catch(err => refusals.push(err));
}

/**
 * End a workspace's open chats as the person's end route would have, its note
 * posted and its close made (so `updated_at` is past `ended_at`), when `now`
 * is true.
 * @param orgId - The workspace.
 * @param now - Whether to do it on this call.
 */
async function endOpenChatsAt(orgId: string, now: boolean): Promise<void> {
  if (now) {
    await db.update(thirdPartyLiveChatSchema)
      .set({ state: 'ended', endedReason: 'user', endedAt: new Date(START), updatedAt: new Date(START + 1), providerClosedAt: new Date(START), providerCloseOutcome: 'closed' })
      .where(eq(thirdPartyLiveChatSchema.orgId, orgId));
  }
}

/**
 * `db.transaction`, after ending the workspace's open chats first: a person
 * holding a racing start's chat id ended it in the moment before the start
 * stored its first message.
 * @param orgId - The workspace.
 * @param realTransaction - The real `db.transaction`.
 * @param work - The transaction's work.
 */
async function endChatsThenTransact(orgId: string, realTransaction: typeof db.transaction, work: Parameters<typeof db.transaction>[0]) {
  await endOpenChatsAt(orgId, true);
  return realTransaction(work);
}

/**
 * Hook for {@link depsWithHook}: the person ends the workspace's open chat just as the hand-off call goes out.
 * @param orgId - The workspace.
 * @param path - The request's pathname.
 */
async function endOnPass(orgId: string, path: string): Promise<void> {
  if (path === PASS) {
    const [open] = await db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.orgId, orgId));
    await endChat(open!.id, 'user', new Date(START));
  }
}

describe('startThirdPartyLiveChat', () => {
  it('posts the first message before passing the conversation to Agent Workspace, which lets go of an empty one, and tags the ticket with the chat', async () => {
    const orgId = await workspace();
    const fake = zendesk();

    const { created, chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'My cart will not charge' }, deps(fake));

    expect(created).toBe(true);
    expect(order(fake)).toEqual([`POST ${USERS}`, `POST ${CONVERSATIONS}`, `POST ${MESSAGES}`, `POST ${PASS}`]);
    expect(JSON.parse(String(fake.sentTo(MESSAGES)[0]!.init.body))).toEqual({ author: { type: 'user', userId: 'user_1' }, content: { type: 'text', text: 'My cart will not charge' } });
    expect(JSON.parse(String(fake.sentTo(PASS)[0]!.init.body))).toEqual({
      switchboardIntegration: 'zd:agentWorkspace',
      metadata: { 'vocionChatId': String(chat.chatId), 'dataCapture.systemField.tags': `vocion_live_chat vocion_chat_${chat.chatId}` },
    });
    expect(JSON.parse(String(fake.sentTo(USERS)[0]!.init.body))).toEqual({ externalId: `vocion:${orgId}:golfer-7`, profile: { givenName: 'Pat Example', email: 'pat@example.com' } });
    expect(chat).toMatchObject({ state: 'waiting', messages: [{ direction: 'user', body: 'My cart will not charge', status: 'sent' }] });
    expect(await row(chat.chatId)).toMatchObject({ provider: 'zendesk', sourceSlug: 'zendesk', providerUserId: 'user_1', providerConversationId: 'conv_1', providerOpenedAt: new Date(START) });
    expect(await messagesOf(chat.chatId)).toMatchObject([{ direction: 'user', status: 'sent', providerMessageId: 'zd_msg_1' }]);
  });

  it('adds the source\'s environment tag to the ticket, so a Solved trigger for another install sharing the Zendesk account skips it', async () => {
    const orgId = await workspace({ config: { thirdPartyLiveChat: { enabled: true, environmentTag: 'vocion_env_dev' } } });
    const fake = zendesk();

    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'My cart will not charge' }, deps(fake));

    expect(JSON.parse(String(fake.sentTo(PASS)[0]!.init.body)).metadata['dataCapture.systemField.tags']).toBe(`vocion_live_chat vocion_chat_${chat.chatId} vocion_env_dev`);
  });

  it('marks the first message as never reaching a rep when the hand-off to Agent Workspace fails after it was posted, keeping Zendesk\'s id for it', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [PASS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'No such integration' }] } }] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(refusing)).catch(err => err);

    expect(await messagesOf(failure.chatId)).toMatchObject([{ status: 'failed', lastError: 'The chat did not open, so this message did not reach a rep.', providerMessageId: 'zd_msg_1' }]);
    expect(await row(failure.chatId)).toMatchObject({ state: 'failed' });
  });

  it('marks the first message failed, never sent, when the start fails before posting it', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [CONVERSATIONS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Invalid participant' }] } }] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(refusing)).catch(err => err);

    expect(refusing.sentTo(MESSAGES)).toHaveLength(0);
    expect(await messagesOf(failure.chatId)).toMatchObject([{ body: FIRST_MESSAGE, status: 'failed', lastError: 'The chat did not open, so this message did not reach a rep.' }]);
  });

  it('marks a first message whose post timed out as not reaching a rep, and never posts it twice', async () => {
    const orgId = await workspace();
    const dropping = zendesk({ [MESSAGES]: [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(dropping)).catch(err => err);

    expect(failure).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect([dropping.sentTo(MESSAGES).length, dropping.sentTo(PASS).length]).toEqual([1, 0]);
    expect(await messagesOf(failure.chatId)).toMatchObject([{ status: 'failed', lastError: 'The chat did not open, so this message did not reach a rep.' }]);
  });

  it('copies the source\'s timeouts onto the chat, the defaults when the YAML sets none, so the sweep needs no source to end it', async () => {
    const custom = await workspace({ config: { thirdPartyLiveChat: { enabled: true, idleMinutes: 25, waitingMinutes: 45 } } });
    const defaults = await workspace();

    const a = await startThirdPartyLiveChat({ orgId: custom, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const b = await startThirdPartyLiveChat({ orgId: defaults, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));

    expect(await row(a.chat.chatId)).toMatchObject({ idleMinutes: 25, waitingMinutes: 45 });
    expect(await row(b.chat.chatId)).toMatchObject({ idleMinutes: 15, waitingMinutes: 60 });
  });

  it('returns the same chat for a repeated key and for a second key while one is open, opening nothing new', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const first = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));
    const callsAfterFirst = fake.calls.length;

    const repeat = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));
    const otherKey = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2', message: FIRST_MESSAGE }, deps(fake));

    expect([repeat.created, otherKey.created]).toEqual([false, false]);
    expect([repeat.chat.chatId, otherKey.chat.chatId]).toEqual([first.chat.chatId, first.chat.chatId]);
    expect(fake.calls).toHaveLength(callsAfterFirst);
  });

  it('opens one chat when two starts with different keys race', async () => {
    const orgId = await workspace();
    const fake = zendesk();

    const [a, b] = await Promise.all([
      startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'race-a', message: FIRST_MESSAGE }, deps(fake)),
      startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'race-b', message: FIRST_MESSAGE }, deps(fake)),
    ]);

    expect(a.chat.chatId).toBe(b.chat.chatId);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(fake.sentTo(CONVERSATIONS)).toHaveLength(1);
  });

  it('opens one chat when two taps in the same Vocion conversation race', async () => {
    const orgId = await workspace();
    const fake = zendesk();

    const [a, b] = await Promise.all([
      startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'tap-a', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake)),
      startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'tap-b', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake)),
    ]);

    expect(a.chat.chatId).toBe(b.chat.chatId);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(fake.sentTo(CONVERSATIONS)).toHaveLength(1);
  });

  it('gives each Vocion conversation its own open chat, and REST starts with no conversation one more, so no chat spans two conversations', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const first = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'c101', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake));
    const second = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'c202', message: FIRST_MESSAGE, conversationId: 202 }, deps(fake));
    const rest = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'rest-1', message: FIRST_MESSAGE }, deps(fake));

    const againInFirst = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'c101-again', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake));
    const againOverRest = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'rest-2', message: FIRST_MESSAGE }, deps(fake));

    expect([first.created, second.created, rest.created]).toEqual([true, true, true]);
    expect(new Set([first.chat.chatId, second.chat.chatId, rest.chat.chatId]).size).toBe(3);
    expect([againInFirst.created, againInFirst.chat.chatId]).toEqual([false, first.chat.chatId]);
    expect([againOverRest.created, againOverRest.chat.chatId]).toEqual([false, rest.chat.chatId]);
    expect(fake.sentTo(CONVERSATIONS)).toHaveLength(3);
  });

  it('returns a connected chat, as it does a waiting one, for a second start in its conversation and over REST', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const inConversation = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'conn-101', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake));
    const overRest = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'conn-rest', message: FIRST_MESSAGE }, deps(fake));
    await db.update(thirdPartyLiveChatSchema).set({ state: 'connected' }).where(eq(thirdPartyLiveChatSchema.orgId, orgId));

    const againInConversation = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'conn-101-again', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake));
    const againOverRest = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'conn-rest-again', message: FIRST_MESSAGE }, deps(fake));

    expect([againInConversation.created, againInConversation.chat.chatId, againInConversation.chat.state]).toEqual([false, inConversation.chat.chatId, 'connected']);
    expect([againOverRest.created, againOverRest.chat.chatId, againOverRest.chat.state]).toEqual([false, overRest.chat.chatId, 'connected']);
  });

  it('answers a repeated start with the chat it opened even after the workspace turned third-party live chat off', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const first = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));
    await setSourceConfig(orgId, 'zendesk', { thirdPartyLiveChat: { enabled: false } });

    const repeat = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));

    expect([repeat.created, repeat.chat.chatId]).toEqual([false, first.chat.chatId]);
  });

  it('leaves a chat the person ended while the desk was refusing it as ended, never overwriting it with failed', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [PASS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'No such integration' }] } }] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, depsWithHook(deps(refusing), refusing, path => endOnPass(orgId, path))).catch(err => err);

    expect(await row(failure.chatId)).toMatchObject({ state: 'ended', endedReason: 'user' });
  });

  it('never hands one person another person\'s open chat or their idempotency key, in a conversation or over REST', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const other = { id: 'golfer-other', name: 'Sam Ortiz' };
    const mine = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'shared-key', message: FIRST_MESSAGE }, deps(fake));
    const mineInConversation = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'mine-101', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake));

    const theirRest = await startThirdPartyLiveChat({ orgId, caller: other, idempotencyKey: 'their-rest', message: FIRST_MESSAGE }, deps(fake));
    const theirConversation = await startThirdPartyLiveChat({ orgId, caller: other, idempotencyKey: 'their-101', message: FIRST_MESSAGE, conversationId: 101 }, deps(fake));
    const theirReusedKey = await startThirdPartyLiveChat({ orgId, caller: other, idempotencyKey: 'shared-key', message: FIRST_MESSAGE, conversationId: 202 }, deps(fake));

    expect([theirRest.created, theirConversation.created, theirReusedKey.created]).toEqual([true, true, true]);

    const mineIds = [mine.chat.chatId, mineInConversation.chat.chatId];

    expect(mineIds).not.toContain(theirRest.chat.chatId);
    expect(mineIds).not.toContain(theirConversation.chat.chatId);
    expect(mineIds).not.toContain(theirReusedKey.chat.chatId);
  });

  it('refuses a second open chat in one Vocion conversation, and a second open REST chat, at the database, whatever the app read first', async () => {
    const orgId = await workspace();
    const row = { orgId, callerId: CALLER.id, provider: 'zendesk', sourceSlug: 'desk', idleMinutes: 10, waitingMinutes: 10 };
    await db.insert(thirdPartyLiveChatSchema).values([
      { ...row, idempotencyKey: 'a', conversationId: 101 },
      { ...row, idempotencyKey: 'b', conversationId: 202 },
      { ...row, idempotencyKey: 'c', conversationId: null },
      // An ended chat in the same conversation never blocks a new one.
      { ...row, idempotencyKey: 'd', conversationId: 101, state: 'ended' },
    ]);

    await expect(db.insert(thirdPartyLiveChatSchema).values({ ...row, idempotencyKey: 'e', conversationId: 101 })).rejects.toThrow();
    await expect(db.insert(thirdPartyLiveChatSchema).values({ ...row, idempotencyKey: 'f', conversationId: null })).rejects.toThrow();
  });

  it('returns the chat a key made even after it ended, rather than opening another', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const first = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));
    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: first.chat.chatId }, deps(fake));

    const repeat = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));

    expect(repeat).toMatchObject({ created: false, chat: { chatId: first.chat.chatId, state: 'ended' } });
    expect(fake.sentTo(CONVERSATIONS)).toHaveLength(1);
  });

  it('posts a start\'s message only on a new chat, so a repeated start never sends it twice', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));

    const repeat = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2', message: 'Still there?' }, deps(fake));

    expect(repeat).toMatchObject({ created: false, chat: { chatId: chat.chatId } });
    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
    expect((await messagesOf(chat.chatId)).map(m => m.body)).toEqual([FIRST_MESSAGE]);
  });

  it('refuses a start when no source has third-party live chat enabled, and when the only one is a kind with no third-party live chat provider', async () => {
    const off = await workspace({ config: { thirdPartyLiveChat: { enabled: false } } });
    const absent = await workspace({ config: {} });
    const unparsable = await workspace({ config: { thirdPartyLiveChat: { enabled: true, idleMinutes: 2 } } });
    const noProvider = await workspace({ kind: 'web', config: { thirdPartyLiveChat: { enabled: true } } });

    for (const orgId of [off, absent, unparsable, noProvider]) {
      await expect(startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()))).rejects.toMatchObject({ code: 'THIRD_PARTY_LIVE_CHAT_OFF' });
    }
  });

  it('answers START_IN_PROGRESS (409) when another start for the person won the insert and its chat is gone by the re-read', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const insert = vi.spyOn(db, 'insert').mockReturnValueOnce(new InsertThatConflicted() as never);

    await expect(startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake))).rejects.toMatchObject({ code: 'START_IN_PROGRESS' });

    insert.mockRestore();

    expect([thirdPartyLiveChatHttpStatus('START_IN_PROGRESS'), fake.calls.length]).toEqual([409, 0]);
  });

  it('refuses a start when the credential has no Conversations API key, telling the end user nothing about settings, and opens nothing', async () => {
    const orgId = await workspace({ credential: { subdomain: 'acme', clientId: 'c', clientSecret: 's' } });
    const fake = zendesk();

    await expect(startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake))).rejects.toMatchObject({
      code: 'THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED',
      message: 'Live chat is not set up for this workspace yet, so the chat could not be opened. Try again later or contact support.',
    });
    expect(fake.calls).toHaveLength(0);
    expect(await db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.orgId, orgId))).toHaveLength(0);
  });

  it('marks the chat failed with a fixed sentence, never Zendesk\'s own words, when the conversation is refused, and a new key can start again', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [CONVERSATIONS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Invalid participant for app_0001' }] } }] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(refusing)).catch(err => err);
    const stored = await row(failure.chatId);

    expect(failure).toBeInstanceOf(ThirdPartyLiveChatError);
    expect(failure.code).toBe('PROVIDER_REFUSED');
    expect(stored.state).toBe('failed');
    expect([failure.message, stored.lastError]).toEqual([
      'The support desk would not open the chat. Try again later, or contact support if it keeps happening.',
      'The support desk would not open the chat. Try again later, or contact support if it keeps happening.',
    ]);
    expect(refusing.sentTo(PASS)).toHaveLength(0);
    expect(refusing.sentTo(RELEASE)).toHaveLength(0);

    const retry = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k2', message: FIRST_MESSAGE }, deps(zendesk()));

    expect(retry).toMatchObject({ created: true, chat: { state: 'waiting' } });
  });

  it('stamps a failed start\'s end and last update with one time, so the sweep still reads its close as never tried', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [CONVERSATIONS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Invalid participant' }] } }] });
    const clock = new TickingClock(START);

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, { ...deps(refusing), now: () => clock.next() }).catch(err => err);
    const stored = await row(failure.chatId);

    expect(stored.state).toBe('failed');
    expect(stored.updatedAt).toEqual(stored.endedAt);
  });

  it('answers unavailable, not refused, when Zendesk rate limits or fails the start', async () => {
    const orgId = await workspace();
    const failing = zendesk({ [USERS]: [{ status: 503 }] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(failing)).catch(err => err);

    expect(failure).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'The support desk could not be reached, so the chat was not opened. Try again.' });
  });

  it('closes a conversation it made when passing control then failed, so Agent Workspace is not left a chat nobody reads', async () => {
    const orgId = await workspace();
    const refusing = zendesk({ [PASS]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'No such integration' }] } }] });

    const failure = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(refusing)).catch(err => err);

    expect(await row(failure.chatId)).toMatchObject({ state: 'failed', providerConversationId: 'conv_1', providerClosedAt: expect.any(Date), providerCloseOutcome: 'closed' });
    expect(JSON.parse(String(refusing.sentTo(RELEASE)[0]!.init.body))).toEqual({ metadata: { vocionChatId: String(failure.chatId), endedReason: 'failed' } });
    // No rep ever had it, so no note goes before the release: the one message is the person's.
    expect(refusing.sentTo(MESSAGES)).toHaveLength(1);
  });
});

describe('startThirdPartyLiveChat, while it runs', () => {
  it('refuses a message until control has reached Agent Workspace, so Zendesk\'s own responder never gets it', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const refusals: unknown[] = [];
    const sendDuringPass = depsWithHook(deps(fake), fake, path => trySendingAt(orgId, path === PASS, refusals));

    await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, sendDuringPass);

    expect(refusals).toEqual([expect.objectContaining({ code: 'CHAT_NOT_READY' })]);
    // Only the start's own first message was posted.
    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
  });

  it('opens nothing, and answers with the ended chat, when the person ended it before its first message was stored', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const transaction = vi.spyOn(db, 'transaction').mockImplementationOnce(endChatsThenTransact.bind(null, orgId, db.transaction.bind(db)) as never);

    const { created, chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));
    transaction.mockRestore();

    expect(created).toBe(true);
    expect(chat).toMatchObject({ state: 'ended', endedReason: 'user', messages: [] });
    expect(order(fake)).toEqual([]);
  });

  it('closes the conversation again when the chat ended before control reached Agent Workspace', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const endedMidStart = depsWithHook(deps(fake), fake, path => endOpenChatsAt(orgId, path === PASS));

    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'Hello?' }, endedMidStart);

    expect(chat.state).toBe('ended');
    expect(order(fake).slice(0, 4)).toEqual([`POST ${USERS}`, `POST ${CONVERSATIONS}`, `POST ${MESSAGES}`, `POST ${PASS}`]);
    expect(order(fake).at(-1)).toBe(`POST ${RELEASE}`);
    // The end route already noted the rep; the start's second close does not again.
    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
  });
});

describe('sendThirdPartyLiveChatMessage, checking a rep still holds the conversation', () => {
  it('reads the conversation before posting, and posts only while Agent Workspace holds it', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const fake = zendesk(postedAs('zd_msg_2'));

    const message = await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Any update?' }, deps(fake));

    expect(order(fake)).toEqual([`GET ${CONVERSATION}`, `POST ${MESSAGES}`]);
    expect(message.status).toBe('sent');
  });

  it.each([
    ['nothing holds it, as after the rep\'s End session', heldBy(null)],
    ['Zendesk\'s default responder holds it', heldBy('zd-answerBot')],
    ['Zendesk no longer has it', { status: 404, body: { errors: [{ code: 'conversation_not_found', title: 'Conversation not found' }] } }],
  ] as const)('refuses the message without posting it and ends the chat as rep when %s, so no new ticket opens', async (_case, answer) => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const released = zendesk({ [CONVERSATION]: [answer] });

    const refusal = await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Are you still there?' }, deps(released)).catch(err => err);

    expect(refusal).toMatchObject({ code: 'CHAT_CLOSED', message: 'This chat has ended, so this message was not sent. Start a new chat to talk to a rep.' });
    expect(released.sentTo(MESSAGES)).toHaveLength(0);
    expect(released.sentTo(RELEASE)).toHaveLength(0);
    expect(await row(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep', providerCloseOutcome: 'closed' });
    expect((await messagesOf(chat.chatId)).at(-1)).toMatchObject({ body: 'Are you still there?', status: 'failed', lastError: 'This chat has ended, so this message was not sent. Start a new chat to talk to a rep.' });
  });

  it('posts the message when a first read says no rep holds the conversation but the second, a moment later, says Agent Workspace does', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const settling = zendesk({ [CONVERSATION]: [heldBy(null), heldBy('zd-agentWorkspace')], ...postedAs('zd_msg_2') });

    const message = await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Hello?' }, deps(settling));

    expect(message.status).toBe('sent');
    expect(order(settling)).toEqual([`GET ${CONVERSATION}`, `GET ${CONVERSATION}`, `POST ${MESSAGES}`]);
    expect((await row(chat.chatId)).state).toBe('waiting');
  });

  it('does not post, and says it was not sent, when the conversation cannot be read', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const failing = zendesk({ [CONVERSATION]: [{ status: 503 }] });

    const message = await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Hello?' }, deps(failing));

    expect(message).toMatchObject({ status: 'failed', error: 'The support desk did not take this message. Try sending it again.' });
    expect(failing.sentTo(MESSAGES)).toHaveLength(0);
    expect((await row(chat.chatId)).state).toBe('waiting');
  });
});

describe('sendThirdPartyLiveChatMessage', () => {
  it('marks a message whose send may have left as failed, says it may have arrived, and sends it once', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const dropping = zendesk({ [MESSAGES]: [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })] });

    const message = await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Still there?' }, deps(dropping));

    expect(message).toMatchObject({ status: 'failed', error: 'The support desk did not confirm this message, so it may or may not have reached the rep. Check for a reply before sending it again.' });
    expect(dropping.sentTo(MESSAGES)).toHaveLength(1);
  });

  it('says plainly that a refused message was not taken, without Zendesk\'s words', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const refusing = zendesk({ [MESSAGES]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Conversation conv_1 is locked' }] } }] });

    const message = await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Hello?' }, deps(refusing));

    expect(message).toMatchObject({ status: 'failed', error: 'The support desk did not take this message. Try sending it again.' });
  });

  it('moves the idle clock when the person writes, which is what keeps a connected chat open', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));

    await sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'Hello?' }, deps(zendesk(postedAs('zd_msg_2')), { at: START + 7 * MINUTE }));

    expect((await row(chat.chatId)).lastActivityAt).toEqual(new Date(START + 7 * MINUTE));
  });

  it('reads another person\'s chat as not found and an ended chat as closed', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));

    await expect(sendThirdPartyLiveChatMessage({ orgId, callerId: 'someone-else', chatId: chat.chatId, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    await expect(sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: 99_999_999_999, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });

    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    await expect(sendThirdPartyLiveChatMessage({ orgId, callerId: CALLER.id, chatId: chat.chatId, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_CLOSED' });
  });

  it('never lets one workspace read, send to or end another workspace\'s chat, even with the same caller id', async () => {
    const orgId = await workspace();
    const otherOrgId = await workspace();
    const fake = zendesk();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));

    await expect(getThirdPartyLiveChat({ orgId: otherOrgId, callerId: CALLER.id, chatId: chat.chatId })).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    await expect(sendThirdPartyLiveChatMessage({ orgId: otherOrgId, callerId: CALLER.id, chatId: chat.chatId, text: 'hi' }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });
    await expect(endThirdPartyLiveChat({ orgId: otherOrgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake))).rejects.toMatchObject({ code: 'CHAT_NOT_FOUND' });

    expect((await row(chat.chatId)).state).not.toBe('ended');
  });
});

describe('endThirdPartyLiveChat', () => {
  it('ends a waiting chat, closes it on Zendesk at once, and a second end changes nothing', async () => {
    const orgId = await workspace();
    const fake = zendesk();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(fake));

    const ended = await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));
    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    expect(ended).toMatchObject({ state: 'ended', endedReason: 'user' });
    expect(fake.sentTo(RELEASE)).toHaveLength(1);
    expect(await row(chat.chatId)).toMatchObject({ providerClosedAt: new Date(START), providerCloseOutcome: 'closed' });
  });

  it('tells the rep the customer left before releasing the conversation, since the release alone leaves the ticket looking live', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const fake = zendesk();

    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));
    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    expect(order(fake)).toEqual([`POST ${MESSAGES}`, `POST ${RELEASE}`]);
    expect(JSON.parse(String(fake.sentTo(MESSAGES)[0]!.init.body))).toEqual({
      author: { type: 'business', displayName: 'Vocion' },
      content: { type: 'text', text: 'The customer left the chat. Replies here will not reach them.' },
    });
  });

  it('still releases the conversation when the note to the rep fails', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const noteRefused = zendesk({ [MESSAGES]: [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Bad message' }] } }] });

    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(noteRefused));

    expect(order(noteRefused)).toEqual([`POST ${MESSAGES}`, `POST ${RELEASE}`]);
    expect(await row(chat.chatId)).toMatchObject({ providerCloseOutcome: 'closed' });
  });

  it('notes the rep once when the person\'s end and a sweep close the chat at the same moment', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const fake = zendesk();
    const sweepMidNote = depsWithHook(deps(fake), fake, sweepOnFirstNote.bind(null, { ran: false }, fake));

    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, sweepMidNote);

    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
    expect(await row(chat.chatId)).toMatchObject({ providerCloseOutcome: 'closed' });
  });

  it('notes the rep once when two closes of the same ended chat run at once from the same stale read', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const ended = await endChat(chat.chatId, 'user', new Date(START));
    const fake = zendesk();

    await Promise.all([closeEndedChat(ended!, deps(fake)), closeEndedChat(ended!, deps(fake))]);

    expect(fake.sentTo(MESSAGES)).toHaveLength(1);
    expect(fake.sentTo(RELEASE)).toHaveLength(2);
  });

  it('notes the rep once when a chat is closed a second time on the same clock tick, as when a start finishes after its chat ended', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const fake = zendesk();
    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(fake));

    await closeEndedChat(await row(chat.chatId), deps(fake));

    expect(order(fake)).toEqual([`POST ${MESSAGES}`, `POST ${RELEASE}`, `POST ${RELEASE}`]);
  });

  it('does not note the rep again when the sweep retries a close that failed', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const releaseDown = zendesk({ [RELEASE]: [{ status: 503 }] });
    await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(releaseDown));

    const later = zendesk();
    await runThirdPartyLiveChatSweep(deps(later, { at: START + 11 * MINUTE }));

    expect([releaseDown.sentTo(MESSAGES).length, later.sentTo(MESSAGES).length, later.sentTo(RELEASE).length]).toEqual([1, 0, 1]);
  });

  it('still ends the chat when the close fails, and the sweep closes it ten minutes later', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));

    const ended = await endThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId }, deps(zendesk({ [RELEASE]: [{ status: 503 }] })));

    expect(ended.state).toBe('ended');
    expect(await row(chat.chatId)).toMatchObject({ providerClosedAt: null, providerCloseOutcome: null });

    const tooSoon = zendesk();
    await runThirdPartyLiveChatSweep(deps(tooSoon, { at: START + 9 * MINUTE }));
    const later = zendesk();
    await runThirdPartyLiveChatSweep(deps(later, { at: START + 11 * MINUTE }));

    expect([tooSoon.sentTo(RELEASE).length, later.sentTo(RELEASE).length]).toEqual([0, 1]);
    expect(await row(chat.chatId)).toMatchObject({ providerCloseOutcome: 'closed' });
  });
});

describe('getThirdPartyLiveChat', () => {
  it('returns only messages after the cursor, so a poll does not read the whole chat again', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: 'First' }, deps(zendesk()));
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Second')));

    const next = await getThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: chat.cursor! });
    const empty = await getThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: next.cursor! });

    expect(next.messages.map(m => m.body)).toEqual(['Second']);
    expect(empty).toMatchObject({ messages: [], cursor: next.cursor, state: 'connected' });
  });

  it('holds the cursor before a message still pending, so the next read shows how it ended', async () => {
    const orgId = await workspace();
    const { chat } = await startThirdPartyLiveChat({ orgId, caller: CALLER, idempotencyKey: 'k1', message: FIRST_MESSAGE }, deps(zendesk()));
    const [pending] = await db.insert(thirdPartyLiveChatMessageSchema).values({ chatId: chat.chatId, direction: 'user', body: 'Sending', status: 'pending' }).returning();
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Meanwhile')));

    const first = await getThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: chat.cursor ?? 0 });
    await db.update(thirdPartyLiveChatMessageSchema).set({ status: 'sent' }).where(eq(thirdPartyLiveChatMessageSchema.id, pending!.id));
    const second = await getThirdPartyLiveChat({ orgId, callerId: CALLER.id, chatId: chat.chatId, after: first.cursor! });

    expect(first.messages.map(m => [m.body, m.status])).toEqual([['Sending', 'pending'], ['Meanwhile', 'received']]);
    expect(first.cursor).toBe(pending!.id - 1);
    expect(second.messages.map(m => [m.body, m.status])).toEqual([['Sending', 'sent'], ['Meanwhile', 'received']]);
    expect(second.cursor).toBe(second.messages.at(-1)!.id);
  });
});

describe('thirdPartyLiveChatLogDetail', () => {
  it('keeps a database error\'s name and code but never its text, which can hold a person\'s message, and quotes the provider\'s own words', () => {
    const dbError = Object.assign(new Error('Failed query: insert into "third_party_live_chat_message" params: 42,user,My card number is in here'), { name: 'DrizzleQueryError', cause: { code: '23505' } });
    const providerWords = { close: 'refused' as const, refused: true, mayHaveSent: false, logDetail: 'Zendesk answered HTTP 400 for POST /conversations: Invalid participant.' };

    expect([thirdPartyLiveChatLogDetail(dbError), thirdPartyLiveChatLogDetail(new Error('x'), providerWords)]).toEqual(['DrizzleQueryError (23505)', 'Zendesk answered HTTP 400 for POST /conversations: Invalid participant.']);
  });
});

/** A clock one millisecond later on every read, as the real clock can be between two reads. */
class TickingClock {
  private at: number;

  constructor(start: number) {
    this.at = start;
  }

  /** The next millisecond. */
  next(): Date {
    this.at += 1;
    return new Date(this.at);
  }
}

/** An insert that lost to another start: `onConflictDoNothing` inserted no row. */
class InsertThatConflicted {
  /** The same insert, values taken. */
  values(): this {
    return this;
  }

  /** The same insert, told to skip a conflict. */
  onConflictDoNothing(): this {
    return this;
  }

  /** No row came back. */
  async returning(): Promise<never[]> {
    return [];
  }
}
