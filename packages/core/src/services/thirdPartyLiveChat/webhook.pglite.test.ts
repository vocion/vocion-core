/**
 * The third-party live chat webhook against a real (PGlite) database: which deliveries are
 * let in, a rep's reply stored once however often it is delivered, the first
 * reply connecting a waiting chat, the rep closing a chat (and Vocion's own
 * release echo ignored), the rep solving the ticket through the desk-rules
 * webhook, every event of a large delivery applied, and nothing crossing from
 * one workspace, source or provider to another. A second, fake provider proves none of it is wired to
 * Zendesk. Fixtures are fictional.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/libs/Logger';
import { FakeThirdPartyLiveChatProvider } from '@/libs/thirdPartyLiveChat/fakeProvider';
import { registerThirdPartyLiveChatProvider, unregisterThirdPartyLiveChatProvider } from '@/libs/thirdPartyLiveChat/registry';
import { runThirdPartyLiveChatSweep } from './sweep';
import {
  addSource,
  delivery,
  deps,
  insertChats,
  messagesOf,
  MINUTE,
  order,
  ownReleaseEcho,
  RELEASE,
  releaseEvent,
  releasePath,
  repReply,
  row,
  settleEveryChat,
  solvedTicket,
  START,
  workspace,
  zendesk,
} from './testKit';
import { getThirdPartyLiveChat } from './thirdPartyLiveChat';
import { applyThirdPartyLiveChatWebhook, webhookSecretMatches } from './webhook';

vi.mock('@/libs/DB');

vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  const { credentialFor } = await import('./testKit');
  return { ...actual, getCredentialsForSource: vi.fn(credentialFor) };
});

const fakeDesk = new FakeThirdPartyLiveChatProvider();

beforeAll(() => {
  registerThirdPartyLiveChatProvider(fakeDesk);
});

beforeEach(async () => {
  await settleEveryChat();
});

afterAll(() => {
  unregisterThirdPartyLiveChatProvider(fakeDesk.kind);
});

/** The clock a delivery arrives at: two minutes after {@link START}. */
const AT = { now: () => new Date(START + 2 * MINUTE) };

/**
 * Headers carrying a Zendesk webhook secret.
 * @param secret - The `X-API-Key` value.
 */
function zendeskHeaders(secret: string): Headers {
  return new Headers({ 'x-api-key': secret });
}

/**
 * A fake desk delivery item.
 * @param kind - `agent_message` or `agent_closed`.
 * @param thread - The conversation.
 * @param messageId - The message id, for a message.
 * @param text - The text, for a message.
 */
function fakeItem(kind: 'agent_message' | 'agent_closed', thread: string, messageId?: string, text?: string) {
  return { kind, thread, messageId, text, at: '2026-12-07T15:01:00Z' };
}

describe('webhookSecretMatches', () => {
  it('lets in only a delivery carrying the source\'s own secret', async () => {
    const orgId = await workspace();

    expect(await webhookSecretMatches(orgId, 'zendesk', zendeskHeaders('fixture-webhook-secret-0009'))).toBe(true);
    expect(await webhookSecretMatches(orgId, 'zendesk', zendeskHeaders('fixture-webhook-secret-0008'))).toBe(false);
    expect(await webhookSecretMatches(orgId, 'zendesk', new Headers())).toBe(false);
  });

  it('refuses a source with no secret saved, an unknown source, and a source whose kind has no third-party live chat', async () => {
    const noSecret = await workspace({ credential: { subdomain: 'acme', conversationsAppId: 'app_0001', conversationsKeyId: 'k', conversationsKeySecret: 's' } });
    const orgId = await workspace();
    await addSource(orgId, { kind: 'web', slug: 'site', credential: { conversationsWebhookSecret: 'fixture-webhook-secret-0009' } });

    expect(await webhookSecretMatches(noSecret, 'zendesk', zendeskHeaders(''))).toBe(false);
    expect(await webhookSecretMatches(orgId, 'nope', zendeskHeaders('fixture-webhook-secret-0009'))).toBe(false);
    expect(await webhookSecretMatches(orgId, 'site', zendeskHeaders('fixture-webhook-secret-0009'))).toBe(false);
  });

  it('checks a second provider\'s own header, not Zendesk\'s', async () => {
    const orgId = await workspace({ kind: fakeDesk.kind, credential: { accountId: 'acct-1', signingSecret: 'fixture-signing-0001' } });

    expect(await webhookSecretMatches(orgId, fakeDesk.kind, new Headers({ 'x-fake-desk-signature': 'fixture-signing-0001' }))).toBe(true);
    expect(await webhookSecretMatches(orgId, fakeDesk.kind, zendeskHeaders('fixture-signing-0001'))).toBe(false);
  });
});

describe('applyThirdPartyLiveChatWebhook, a rep\'s reply', () => {
  it('connects a waiting chat on the first reply, stamps when it came, and stores it once however often it is delivered', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', state: 'waiting', providerConversationId: 'conv_1' });
    const reply = delivery(repReply('zd_rep_1', 'Hi, Sam here', 'conv_1', '2026-12-07T15:01:00Z'));

    const first = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', reply, AT);
    const again = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', reply, AT);

    expect([first, again]).toEqual([{ events: 1, applied: 1 }, { events: 1, applied: 0 }]);
    expect(await row(chat!.id)).toMatchObject({ state: 'connected', firstRepReplyAt: new Date('2026-12-07T15:01:00Z'), lastActivityAt: new Date('2026-12-07T15:01:00Z') });
    expect((await messagesOf(chat!.id)).map(m => [m.direction, m.body, m.status, m.providerMessageId])).toEqual([['rep', 'Hi, Sam here', 'received', 'zd_rep_1']]);
  });

  it('saves the rep\'s name on their reply and returns it on the next read, and leaves it null when the desk sent none', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'person-1', state: 'waiting', providerConversationId: 'conv_1' });
    const unnamed = repReply('zd_rep_2', 'Still with you', 'conv_1', '2026-12-07T15:02:00Z');
    (unnamed.payload.message.author as { displayName?: string }).displayName = undefined;

    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi, Sam here', 'conv_1', '2026-12-07T15:01:00Z')), AT);
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(unnamed), AT);
    const read = await getThirdPartyLiveChat({ orgId, callerId: 'person-1', chatId: chat!.id });

    expect(read.messages.map(m => [m.body, m.authorName])).toEqual([['Hi, Sam here', 'Sam'], ['Still with you', null]]);
  });

  it('logs a stored rep reply that came with no name, once, and never a named one or a repeat delivery', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'person-1', state: 'waiting', providerConversationId: 'conv_1' });
    const unnamed = repReply('zd_rep_2', 'Still with you', 'conv_1', '2026-12-07T15:02:00Z');
    (unnamed.payload.message.author as { displayName?: string }).displayName = undefined;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi, Sam here', 'conv_1', '2026-12-07T15:01:00Z')), AT);
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(unnamed), AT);
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(unnamed), AT);
    // LogTape's warn is overloaded, so the spy types its calls by the last overload; they are (message, properties) here.
    const nameWarnings = (warn.mock.calls as unknown[][]).filter(call => call[0] === 'third-party live chat rep reply has no author name');
    warn.mockRestore();

    expect(nameWarnings).toEqual([['third-party live chat rep reply has no author name', { orgId, chatId: chat!.id, provider: 'zendesk' }]]);
  });

  it('keeps the first reply\'s time when later replies come', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', state: 'waiting', providerConversationId: 'conv_1' });

    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi', 'conv_1', '2026-12-07T15:01:00Z')), AT);
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_2', 'Still there?', 'conv_1', '2026-12-07T15:01:30Z')), AT);

    expect(await row(chat!.id)).toMatchObject({ firstRepReplyAt: new Date('2026-12-07T15:01:00Z'), lastActivityAt: new Date('2026-12-07T15:01:30Z') });
  });

  it('never moves the idle clock back for a reply delivered late, and stamps a reply dated in the future as now', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1', lastActivityAt: new Date(START + MINUTE) });
    const [other] = await insertChats({ orgId, callerId: 'golfer-2', state: 'waiting', providerConversationId: 'conv_2' });

    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_old', 'Earlier', 'conv_1', '2026-12-07T14:30:00Z')), AT);
    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_future', 'Later', 'conv_2', '2026-12-07T18:00:00Z')), AT);

    expect((await row(chat!.id)).lastActivityAt).toEqual(new Date(START + MINUTE));
    expect(await row(other!.id)).toMatchObject({ firstRepReplyAt: new Date(START + 2 * MINUTE), lastActivityAt: new Date(START + 2 * MINUTE) });
  });

  it('ignores the person\'s own messages echoed back and messages from Zendesk\'s own bot', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', state: 'waiting', providerConversationId: 'conv_1' });
    const echoed = repReply('zd_user_1', 'My cart will not charge');
    echoed.payload.message.author.type = 'user';
    const bot = repReply('zd_bot_1', 'An agent will be with you shortly');
    bot.payload.message.source.type = 'zd:answerBot';

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(echoed, bot), AT);

    expect(result).toEqual({ events: 2, applied: 0 });
    expect((await row(chat!.id)).state).toBe('waiting');
  });

  it('takes a reply up to ten minutes after the rep closed the chat, and none after the person ended it', async () => {
    const orgId = await workspace();
    const ended = { state: 'ended' as const, providerClosedAt: new Date(START), providerCloseOutcome: 'closed' as const };
    const [repClosedRecently] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1', ...ended, endedReason: 'rep', endedAt: new Date(START - 7 * MINUTE) });
    const [repClosedLongAgo] = await insertChats({ orgId, callerId: 'golfer-2', providerConversationId: 'conv_2', ...ended, endedReason: 'rep', endedAt: new Date(START - 9 * MINUTE) });
    const [personEnded] = await insertChats({ orgId, callerId: 'golfer-3', providerConversationId: 'conv_3', ...ended, endedReason: 'user', endedAt: new Date(START) });

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('a', 'Bye', 'conv_1'), repReply('b', 'Bye', 'conv_2'), repReply('c', 'Bye', 'conv_3')), AT);

    expect(result).toEqual({ events: 3, applied: 1 });
    expect([(await messagesOf(repClosedRecently!.id)).length, (await messagesOf(repClosedLongAgo!.id)).length, (await messagesOf(personEnded!.id)).length]).toEqual([1, 0, 0]);
    expect((await row(repClosedRecently!.id)).state).toBe('ended');
  });

  it('lands on the newest chat when a conversation was used twice', async () => {
    const orgId = await workspace();
    await insertChats({ orgId, callerId: 'golfer-1', idempotencyKey: 'old', providerConversationId: 'conv_1', state: 'ended', endedReason: 'user', endedAt: new Date(START - 60 * MINUTE), providerClosedAt: new Date(START), providerCloseOutcome: 'closed' });
    const [newest] = await insertChats({ orgId, callerId: 'golfer-1', idempotencyKey: 'new', providerConversationId: 'conv_1', state: 'waiting' });

    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi again')), AT);

    expect((await messagesOf(newest!.id)).map(m => m.body)).toEqual(['Hi again']);
  });
});

describe('applyThirdPartyLiveChatWebhook, the rep closing', () => {
  it('ends an open chat as closed by the rep, already closed on the provider, so the sweep owes it nothing', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(releaseEvent('conv_1')), AT);
    const fake = zendesk();
    await runThirdPartyLiveChatSweep(deps(fake, { at: START + 30 * MINUTE }));

    expect(result).toEqual({ events: 1, applied: 1 });
    expect(await row(chat!.id)).toMatchObject({ state: 'ended', endedReason: 'rep', endedAt: new Date(START + 2 * MINUTE), providerClosedAt: new Date(START + 2 * MINUTE), providerCloseOutcome: 'closed' });
    expect(fake.sentTo(releasePath('conv_1'))).toHaveLength(0);
  });

  it('changes nothing on a chat that already ended, so the person\'s own end keeps its reason', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1', state: 'ended', endedReason: 'user', endedAt: new Date(START), providerClosedAt: new Date(START), providerCloseOutcome: 'closed' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(releaseEvent('conv_1')), AT);

    expect(result).toEqual({ events: 1, applied: 0 });
    expect(await row(chat!.id)).toMatchObject({ endedReason: 'user', endedAt: new Date(START) });
  });

  it('ignores Vocion\'s own release coming back on the webhook, which no rep did', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(ownReleaseEcho('conv_1')), AT);

    expect(result).toEqual({ events: 1, applied: 0 });
    expect((await row(chat!.id)).state).toBe('connected');
  });

  it('ignores Agent Workspace letting go of a conversation that had no messages, which no rep ended', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', state: 'waiting', providerConversationId: 'conv_1' });
    const emptyHistory = releaseEvent('conv_1');
    emptyHistory.payload.metadata['__zendesk.reason'] = 'empty_history_on_passcontrol';

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(emptyHistory), AT);

    expect(result).toEqual({ events: 1, applied: 0 });
    expect((await row(chat!.id)).state).toBe('waiting');
  });
});

describe('applyThirdPartyLiveChatWebhook, the rep solving the ticket (desk rules)', () => {
  it('ends the chat named by the ticket\'s tag as the rep\'s without calling Zendesk, and the next sweep closes the conversation Agent Workspace still holds, with no note', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1' });
    const fake = zendesk();

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', solvedTicket(`vocion_live_chat vocion_chat_${chat!.id} vip`), deps(fake, { at: START + 2 * MINUTE }), 'desk_rules');
    const callsByTheWebhook = order(fake);
    await runThirdPartyLiveChatSweep(deps(fake, { at: START + 3 * MINUTE }));

    expect(result).toEqual({ events: 1, applied: 1 });
    expect(callsByTheWebhook).toEqual([]);
    expect(await row(chat!.id)).toMatchObject({ state: 'ended', endedReason: 'rep', endedAt: new Date(START + 2 * MINUTE), providerCloseOutcome: 'closed' });
    expect(order(fake)).toEqual([`POST ${RELEASE}`]);
  });

  it('still closes on the next sweep when a rep reply arrives after the solve, rather than waiting out the ten minute retry spacing', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1' });
    const fake = zendesk();

    await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', solvedTicket(`vocion_live_chat vocion_chat_${chat!.id}`), deps(fake, { at: START + 2 * MINUTE }), 'desk_rules');
    const lateReply = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_after_solve', 'Glad that sorted it', 'conv_1', '2026-12-07T15:03:00Z')), deps(fake, { at: START + 3 * MINUTE }));
    await runThirdPartyLiveChatSweep(deps(fake, { at: START + 4 * MINUTE }));

    expect(lateReply).toEqual({ events: 1, applied: 1 });
    expect((await messagesOf(chat!.id)).map(m => m.body)).toEqual(['Glad that sorted it']);
    expect(order(fake)).toEqual([`POST ${RELEASE}`]);
    expect(await row(chat!.id)).toMatchObject({ state: 'ended', endedReason: 'rep', providerCloseOutcome: 'closed' });
  });

  it('changes nothing when the chat already ended, so a solve after the person left releases nothing twice', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1', state: 'ended', endedReason: 'user', endedAt: new Date(START), providerClosedAt: new Date(START), providerCloseOutcome: 'closed' });
    const fake = zendesk();

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', solvedTicket(`vocion_live_chat vocion_chat_${chat!.id}`), deps(fake), 'desk_rules');

    expect(result).toEqual({ events: 1, applied: 0 });
    expect(order(fake)).toEqual([]);
    expect((await row(chat!.id)).endedReason).toBe('user');
  });

  it('never ends a chat of another workspace or source by naming its id, or one past any id a chat can have', async () => {
    const orgId = await workspace();
    await addSource(orgId, { slug: 'zendesk-eu' });
    const otherOrg = await workspace();
    const [otherWorkspace] = await insertChats({ orgId: otherOrg, callerId: 'golfer-1', providerConversationId: 'conv_1' });
    const [otherSource] = await insertChats({ orgId, callerId: 'golfer-2', sourceSlug: 'zendesk-eu', providerConversationId: 'conv_1' });
    const fake = zendesk();

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', solvedTicket(`vocion_live_chat vocion_chat_${otherWorkspace!.id} vocion_chat_${otherSource!.id} vocion_chat_9999999999`), deps(fake), 'desk_rules');

    expect(result).toEqual({ events: 1, applied: 0 });
    expect(order(fake)).toEqual([]);
    expect([(await row(otherWorkspace!.id)).state, (await row(otherSource!.id)).state]).toEqual(['connected', 'connected']);
  });

  it('reads a delivery to the conversation webhook as conversation events, never as desk rules', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', solvedTicket(`vocion_live_chat vocion_chat_${chat!.id}`), AT);

    expect(result).toEqual({ events: 0, applied: 0 });
    expect((await row(chat!.id)).state).toBe('connected');
  });

  it('reads a second provider\'s own desk-rules shape and closes through that provider', async () => {
    const orgId = await workspace({ kind: fakeDesk.kind, credential: { accountId: 'acct-1', signingSecret: 'fixture-signing-0001' } });
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', provider: fakeDesk.kind, sourceSlug: fakeDesk.kind, providerConversationId: 'fake-thread-77' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, fakeDesk.kind, { resolvedChats: [chat!.id] }, AT, 'desk_rules');
    await runThirdPartyLiveChatSweep(deps(zendesk(), { at: START + 3 * MINUTE }));

    expect(result).toEqual({ events: 1, applied: 1 });
    expect(await row(chat!.id)).toMatchObject({ state: 'ended', endedReason: 'rep', providerCloseOutcome: 'closed' });
    expect(fakeDesk.calls).toContain('close fake-thread-77');
    expect(fakeDesk.calls).not.toContain('tell fake-thread-77');
  });
});

describe('applyThirdPartyLiveChatWebhook, scope and volume', () => {
  it('applies every event of a delivery of 150, in order', async () => {
    const orgId = await workspace();
    const callers = Array.from({ length: 75 }, (_, n) => ({ orgId, callerId: `golfer-${n}`, state: 'waiting' as const, providerConversationId: `conv_${n}` }));
    const chats = await insertChats(...callers);
    const events = callers.flatMap(chat => [repReply(`rep_${chat.callerId}`, 'Hi', chat.providerConversationId), releaseEvent(chat.providerConversationId)]);

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(...events), AT);

    expect(result).toEqual({ events: 150, applied: 150 });
    expect((await row(chats.at(-1)!.id)).endedReason).toBe('rep');
    expect(await messagesOf(chats.at(-1)!.id)).toHaveLength(1);
  });

  it('never touches a chat in another workspace, another source, or opened on another provider, on the same conversation id', async () => {
    const orgId = await workspace();
    await addSource(orgId, { slug: 'zendesk-eu' });
    const otherOrg = await workspace();
    const [otherWorkspace] = await insertChats({ orgId: otherOrg, callerId: 'golfer-1', providerConversationId: 'conv_1' });
    const [otherSource] = await insertChats({ orgId, callerId: 'golfer-2', sourceSlug: 'zendesk-eu', providerConversationId: 'conv_1' });
    const [otherProvider] = await insertChats({ orgId, callerId: 'golfer-3', provider: fakeDesk.kind, providerConversationId: 'conv_1' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, 'zendesk', delivery(repReply('zd_rep_1', 'Hi'), releaseEvent('conv_1')), AT);

    expect(result).toEqual({ events: 2, applied: 0 });

    for (const chat of [otherWorkspace!, otherSource!, otherProvider!]) {
      expect((await row(chat.id)).state).toBe('connected');
      expect(await messagesOf(chat.id)).toHaveLength(0);
    }
  });

  it('applies nothing for a source whose kind has no third-party live chat', async () => {
    const orgId = await workspace({ kind: 'web', slug: 'site' });
    await insertChats({ orgId, callerId: 'golfer-1', sourceSlug: 'site', providerConversationId: 'conv_1' });

    expect(await applyThirdPartyLiveChatWebhook(orgId, 'site', delivery(releaseEvent('conv_1')), AT)).toEqual({ events: 0, applied: 0 });
  });

  it('reads a second provider\'s own payload shape and applies it the same way', async () => {
    const orgId = await workspace({ kind: fakeDesk.kind, credential: { accountId: 'acct-1', signingSecret: 'fixture-signing-0001' } });
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', provider: fakeDesk.kind, sourceSlug: fakeDesk.kind, state: 'waiting', providerConversationId: 'fake-thread-1' });

    const result = await applyThirdPartyLiveChatWebhook(orgId, fakeDesk.kind, { items: [fakeItem('agent_message', 'fake-thread-1', 'm1', 'Hello from the desk'), fakeItem('agent_closed', 'fake-thread-1'), { kind: 'typing', thread: 'fake-thread-1' }] }, AT);

    expect(result).toEqual({ events: 3, applied: 2 });
    expect(await row(chat!.id)).toMatchObject({ state: 'ended', endedReason: 'rep', firstRepReplyAt: new Date('2026-12-07T15:01:00Z') });
    expect((await messagesOf(chat!.id)).map(m => m.body)).toEqual(['Hello from the desk']);
  });
});
