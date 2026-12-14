/**
 * The third-party live chat sweep against a real (PGlite) database: which chats it ends
 * and why, each by the timeouts the chat was opened with; how it closes owed
 * conversations at volume within its limits (five calls at once per source,
 * twenty-five overall, ninety seconds of new calls); what each close answer
 * does to the chat; and the one log line a run leaves. Zendesk is a fake
 * Zendesk; the volume and limit rules run on a second, fake provider, so none
 * of them is wired to Zendesk. Fixtures are fictional.
 */
import type { ThirdPartyLiveChatDeps } from './chats';
import type { Answer, FakeZendesk } from '@/libs/zendesk/fakeZendesk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import { FakeThirdPartyLiveChatProvider } from '@/libs/thirdPartyLiveChat/fakeProvider';
import { registerThirdPartyLiveChatProvider, unregisterThirdPartyLiveChatProvider } from '@/libs/thirdPartyLiveChat/registry';
import { thirdPartyLiveChatMessageSchema } from '@/models/Schema';
import { closeEndedChat } from './close';
import { abandonedStartMs, runThirdPartyLiveChatSweep, stuckPendingMs } from './sweep';
import {
  deps,
  insertChats,
  MESSAGES,
  messagesOf,
  MINUTE,
  order,
  RELEASE,
  releasePath,
  row,
  setSourceConfig,
  settleEveryChat,
  START,
  workspace,
  zendesk,
} from './testKit';
import { StartProgressRecorder } from './thirdPartyLiveChat';

vi.mock('@/libs/DB');

vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  const { credentialFor } = await import('./testKit');
  return { ...actual, getCredentialsForSource: vi.fn(credentialFor) };
});

const DESK = 'fake-desk';
const BULK_DESK = 'fake-bulk-desk';

beforeEach(async () => {
  vi.restoreAllMocks();
  await settleEveryChat();
});

afterEach(() => {
  unregisterThirdPartyLiveChatProvider(DESK);
  unregisterThirdPartyLiveChatProvider(BULK_DESK);
});

/**
 * A fresh fake desk, registered for this test.
 * @param options - As {@link FakeThirdPartyLiveChatProvider}.
 * @param options.kind - Its kind.
 * @param options.bulk - Whether it has a bulk close.
 * @param options.maxPerBulkClose - Its bulk size.
 */
function freshDesk(options: { kind?: string; bulk?: boolean; maxPerBulkClose?: number } = {}): FakeThirdPartyLiveChatProvider {
  const desk = new FakeThirdPartyLiveChatProvider({ kind: DESK, ...options });
  registerThirdPartyLiveChatProvider(desk);
  return desk;
}

/**
 * A workspace whose one source is a fake desk account.
 * @param desk - The desk.
 * @param accountId - The account, as the desk counts calls by it.
 * @param thirdPartyLiveChat - The source's third-party live chat settings.
 */
async function deskWorkspace(desk: FakeThirdPartyLiveChatProvider, accountId: string, thirdPartyLiveChat: Record<string, unknown> = { enabled: true }): Promise<string> {
  return workspace({ kind: desk.kind, config: { thirdPartyLiveChat }, credential: { accountId, signingSecret: 'fixture-signing-0001' } });
}

/**
 * Chats on a fake desk that ended half an hour before {@link START} and still owe their close.
 * @param desk - The desk.
 * @param orgId - The workspace.
 * @param count - How many.
 * @param prefix - Names the callers and so the conversations.
 */
async function owedOnDesk(desk: FakeThirdPartyLiveChatProvider, orgId: string, count: number, prefix = 'golfer') {
  const values = Array.from({ length: count }, (_, n) => owedValues(orgId, `${prefix}-${n}`, { provider: desk.kind, sourceSlug: desk.kind }));
  return insertChats(...values);
}

/**
 * The desk's close calls, without the notes to the rep that go before a
 * first close of a chat the person or the sweep ended.
 * @param desk - The desk.
 */
function closeCallsOf(desk: FakeThirdPartyLiveChatProvider): string[] {
  return desk.calls.filter(isCloseCall);
}

/**
 * Whether a fake desk call is a close (`close` or `closeMany`).
 * @param call - The call, as the desk records it.
 */
function isCloseCall(call: string): boolean {
  return call.startsWith('close');
}

/**
 * A chat that ended half an hour before {@link START} and still owes its close.
 * @param orgId - The workspace.
 * @param callerId - The person; the conversation is `conv_<callerId>`.
 * @param extra - Anything else.
 */
function owedValues(orgId: string, callerId: string, extra: Partial<Parameters<typeof insertChats>[0]> = {}) {
  const ended = new Date(START - 30 * MINUTE);
  return { orgId, callerId, state: 'ended' as const, endedReason: 'user' as const, endedAt: ended, updatedAt: ended, ...extra };
}

/**
 * A fake Zendesk that answers the release of each named conversation with its answers; any other release is answered 404.
 * @param answers - Conversation id to its answers.
 */
function releasing(answers: Record<string, Answer[]>): FakeZendesk {
  const byPath: Record<string, Answer[]> = {};
  for (const [conversationId, answer] of Object.entries(answers)) {
    byPath[releasePath(conversationId)] = answer;
  }
  return zendesk(byPath);
}

/**
 * Deps whose wall clock is the fake desk's, so close times and the run's budget are measured on it.
 * @param desk - The desk.
 * @param clock - The sweep's own time.
 * @param clock.at - Its epoch milliseconds, moved by the test between runs.
 */
function onDeskClock(desk: FakeThirdPartyLiveChatProvider, clock: { at: number } = { at: START }): ThirdPartyLiveChatDeps {
  return { ...deps(zendesk(), clock), wallClock: () => desk.clockMs };
}

describe('runThirdPartyLiveChatSweep, ending chats', () => {
  it('ends a connected chat idle past its own window and closes it in the same run, and leaves one a minute short', async () => {
    const orgId = await workspace();
    const [idle, almost, patient] = await insertChats(
      { orgId, callerId: 'golfer-1', lastActivityAt: new Date(START - 16 * MINUTE) },
      { orgId, callerId: 'golfer-2', lastActivityAt: new Date(START - 14 * MINUTE) },
      { orgId, callerId: 'golfer-3', lastActivityAt: new Date(START - 20 * MINUTE), idleMinutes: 25 },
    );
    const fake = releasing({ 'conv_golfer-1': [{ status: 200, body: {} }] });

    const result = await runThirdPartyLiveChatSweep(deps(fake));

    expect(result).toMatchObject({ endedIdle: 1, closed: 1 });
    expect(await row(idle!.id)).toMatchObject({ state: 'ended', endedReason: 'idle', providerCloseOutcome: 'closed' });
    expect([(await row(almost!.id)).state, (await row(patient!.id)).state]).toEqual(['connected', 'connected']);
    expect(fake.sentTo(releasePath('conv_golfer-1'))).toHaveLength(1);
  });

  it('ends a waiting chat no rep answered within its own window as no_rep, whatever the person wrote, and never a chat still opening or one a rep answered', async () => {
    const orgId = await workspace();
    const [unanswered, wrote, shortWindow, opening, answered] = await insertChats(
      { orgId, callerId: 'golfer-1', state: 'waiting', createdAt: new Date(START - 61 * MINUTE) },
      { orgId, callerId: 'golfer-2', state: 'waiting', createdAt: new Date(START - 59 * MINUTE), lastActivityAt: new Date(START - MINUTE) },
      { orgId, callerId: 'golfer-3', state: 'waiting', createdAt: new Date(START - 21 * MINUTE), waitingMinutes: 20 },
      // Past its five-minute window but inside the abandoned-start cutoff: still opening, so not unanswered.
      { orgId, callerId: 'golfer-4', state: 'waiting', createdAt: new Date(START - 8 * MINUTE), waitingMinutes: 5, providerOpenedAt: null, providerConversationId: null },
      // Started over an hour ago, but a rep answered and the chat is active: only the idle window applies to it.
      { orgId, callerId: 'golfer-5', state: 'connected', createdAt: new Date(START - 61 * MINUTE), firstRepReplyAt: new Date(START - 50 * MINUTE), lastActivityAt: new Date(START - MINUTE) },
    );

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result.endedNoRep).toBe(2);
    expect(await row(unanswered!.id)).toMatchObject({ state: 'ended', endedReason: 'no_rep' });
    expect(await row(shortWindow!.id)).toMatchObject({ state: 'ended', endedReason: 'no_rep' });
    expect([(await row(wrote!.id)).state, (await row(opening!.id)).state, (await row(answered!.id)).state]).toEqual(['waiting', 'waiting', 'connected']);
  });

  it('keeps the windows a chat was opened with when the source\'s YAML changes later', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', lastActivityAt: new Date(START - 20 * MINUTE), idleMinutes: 15 });
    await setSourceConfig(orgId, 'zendesk', { thirdPartyLiveChat: { enabled: true, idleMinutes: 60 } });

    await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect((await row(chat!.id)).endedReason).toBe('idle');
  });

  it('fails a start cut off before it opened, closes the conversation it had made, and leaves a start that may still be running', async () => {
    const orgId = await workspace();
    const cutoff = abandonedStartMs();
    const [abandoned, noConversation, running] = await insertChats(
      { orgId, callerId: 'golfer-1', state: 'waiting', providerOpenedAt: null, createdAt: new Date(START - cutoff - MINUTE) },
      { orgId, callerId: 'golfer-2', state: 'waiting', providerOpenedAt: null, providerConversationId: null, createdAt: new Date(START - cutoff - MINUTE) },
      { orgId, callerId: 'golfer-3', state: 'waiting', providerOpenedAt: null, createdAt: new Date(START - cutoff + MINUTE) },
    );
    const fake = releasing({ 'conv_golfer-1': [{ status: 200, body: {} }] });

    const result = await runThirdPartyLiveChatSweep(deps(fake));

    expect(cutoff).toBeGreaterThanOrEqual(5 * MINUTE);
    expect(result).toMatchObject({ failedStarts: 2, closed: 1, closesOwed: 1 });
    expect(await row(abandoned!.id)).toMatchObject({ state: 'failed', lastError: 'The chat did not finish opening with the support desk. Start a new chat.', providerCloseOutcome: 'closed' });
    expect(await row(noConversation!.id)).toMatchObject({ state: 'failed', providerClosedAt: null });
    expect((await row(running!.id)).state).toBe('waiting');
  });

  it('waits out the slowest registered provider\'s start before calling a start abandoned', async () => {
    const slow = freshDesk();
    Object.assign(slow, { longestStartMs: 40 * MINUTE });

    expect(abandonedStartMs()).toBe(40 * MINUTE);
  });

  it('waits out the slowest registered provider\'s send before calling a pending message cut off', async () => {
    const slow = freshDesk();
    Object.assign(slow, { longestSendMs: 50 * MINUTE });

    expect(stuckPendingMs()).toBe(50 * MINUTE);
  });

  it('fails a message a crash left pending, saying it may have arrived, so the poll cursor moves on', async () => {
    const orgId = await workspace();
    const cutoff = stuckPendingMs();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', lastActivityAt: new Date(START - MINUTE) });
    await db.insert(thirdPartyLiveChatMessageSchema).values([
      { chatId: chat!.id, direction: 'user', body: 'Cut off', status: 'pending', createdAt: new Date(START - cutoff - MINUTE) },
      { chatId: chat!.id, direction: 'user', body: 'Sending now', status: 'pending', createdAt: new Date(START - cutoff + MINUTE) },
    ]);

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    // A start posts the first message, so a message waits out at least the start window (Zendesk's send window, tested in zendesk.test.ts, is shorter).
    expect(cutoff).toBeGreaterThanOrEqual(abandonedStartMs());
    expect(result.stuckMessagesFailed).toBe(1);
    expect((await messagesOf(chat!.id)).map(m => [m.body, m.status, m.lastError])).toEqual([
      ['Cut off', 'failed', 'The support desk did not confirm this message, so it may or may not have reached the rep. Check for a reply before sending it again.'],
      ['Sending now', 'pending', null],
    ]);
  });
});

describe('runThirdPartyLiveChatSweep, closing at volume', () => {
  it('ends and closes 250 idle chats in one run', async () => {
    const desk = freshDesk();
    const orgId = await deskWorkspace(desk, 'acct-1');
    const values = Array.from({ length: 250 }, (_, n) => ({ orgId, callerId: `golfer-${n}`, provider: desk.kind, sourceSlug: desk.kind, lastActivityAt: new Date(START - 30 * MINUTE) }));
    const chats = await insertChats(...values);

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result).toMatchObject({ endedIdle: 250, closesOwed: 250, closed: 250, closeCalls: 250, closesDeferred: 0 });
    expect(await row(chats.at(-1)!.id)).toMatchObject({ state: 'ended', providerCloseOutcome: 'closed' });
  });

  it('keeps each source to five closes at once and the run to twenty-five', async () => {
    const desk = freshDesk();
    desk.closeWaitMs = 15;
    for (let account = 1; account <= 6; account += 1) {
      await owedOnDesk(desk, await deskWorkspace(desk, `acct-${account}`), 10);
    }

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result).toMatchObject({ closesOwed: 60, closed: 60 });
    expect([...desk.mostInFlight.values()]).toEqual([5, 5, 5, 5, 5, 5]);
    expect(desk.mostInFlightOverall).toBe(25);
  });

  it('uses the concurrency a source\'s YAML sets', async () => {
    const desk = freshDesk();
    desk.closeWaitMs = 15;
    await owedOnDesk(desk, await deskWorkspace(desk, 'acct-1', { enabled: true, concurrency: 2 }), 8);

    await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(desk.mostInFlight.get('acct-1')).toBe(2);
  });

  it('closes in batches of the provider\'s bulk size when it has a bulk close, after one note to the rep per chat', async () => {
    const desk = freshDesk({ kind: BULK_DESK, bulk: true, maxPerBulkClose: 4 });
    desk.closeAnswers.set('conv_golfer-9', { status: 404 });
    await owedOnDesk(desk, await deskWorkspace(desk, 'acct-1'), 10);

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result).toMatchObject({ closeCalls: 3, closed: 9, alreadyGone: 1 });
    expect(closeCallsOf(desk).map(call => call.split(' ')[0])).toEqual(['closeMany', 'closeMany', 'closeMany']);
    // The batches run at once, each after its notes to the rep, so they can finish in any order.
    expect(closeCallsOf(desk).map(call => call.split(',').length).sort()).toEqual([2, 4, 4]);
    expect(desk.calls.filter(call => call.startsWith('tell ')).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `tell conv_golfer-${n}`).sort());
  });

  it('starts no new close after ninety seconds and closes the rest on the next run, two minutes later', async () => {
    const desk = freshDesk();
    desk.closeDurationMs = 40_000;
    const orgId = await deskWorkspace(desk, 'acct-1', { enabled: true, concurrency: 1 });
    const values = Array.from({ length: 6 }, (_, n) => ({ orgId, callerId: `golfer-${n}`, provider: desk.kind, sourceSlug: desk.kind, lastActivityAt: new Date(START - 30 * MINUTE) }));
    await insertChats(...values);
    const clock = { at: START };

    const first = await runThirdPartyLiveChatSweep(onDeskClock(desk, clock));
    clock.at = START + 2 * MINUTE;
    const second = await runThirdPartyLiveChatSweep(onDeskClock(desk, clock));

    expect(first).toMatchObject({ endedIdle: 6, closeCalls: 3, closed: 3, closesDeferred: 3 });
    expect(second).toMatchObject({ closesOwed: 3, closed: 3, closesDeferred: 0 });
  });

  it('still owes a close at once when a start records its user and conversation after the sweep failed its chat', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', state: 'failed', providerOpenedAt: null, providerConversationId: null, endedAt: new Date(START - MINUTE), updatedAt: new Date(START - MINUTE) });

    // No first message is posted in this test, so the recorder's message id is never used.
    const recorder = new StartProgressRecorder(chat!.id, 0, deps(zendesk()));
    await recorder.userCreated('user_golfer-1');
    await recorder.conversationCreated('conv_golfer-1');
    const result = await runThirdPartyLiveChatSweep(deps(releasing({ 'conv_golfer-1': [{ status: 200, body: {} }] })));

    expect(result).toMatchObject({ closesOwed: 1, closed: 1 });
    expect(await row(chat!.id)).toMatchObject({ providerConversationId: 'conv_golfer-1', providerCloseOutcome: 'closed' });
  });

  it('waits ten minutes to retry a failed close, even one tried in the run that ended its chat', async () => {
    const desk = freshDesk();
    const orgId = await deskWorkspace(desk, 'acct-1');
    await insertChats({ orgId, callerId: 'golfer-1', provider: desk.kind, sourceSlug: desk.kind, lastActivityAt: new Date(START - 30 * MINUTE) });
    desk.closeAnswers.set('conv_golfer-1', { status: 408 });
    const clock = { at: START };

    const first = await runThirdPartyLiveChatSweep(deps(zendesk(), clock));
    clock.at = START + 2 * MINUTE;
    const second = await runThirdPartyLiveChatSweep(deps(zendesk(), clock));
    clock.at = START + 11 * MINUTE;
    const third = await runThirdPartyLiveChatSweep(deps(zendesk(), clock));

    expect([first.closeErrors, second.closesOwed, third.closesOwed]).toEqual([1, 0, 1]);
  });

  it('skips the rest of a source\'s closes once it stops answering, but not another source\'s', async () => {
    const desk = freshDesk();
    const failing = await deskWorkspace(desk, 'acct-1', { enabled: true, concurrency: 1 });
    const healthy = await deskWorkspace(desk, 'acct-2', { enabled: true, concurrency: 1 });
    const [first] = await owedOnDesk(desk, failing, 3, 'failing');
    await owedOnDesk(desk, healthy, 2, 'healthy');
    desk.closeAnswers.set(first!.providerConversationId!, { status: 503 });

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result).toMatchObject({ closeErrors: 1, closesDeferred: 2, closed: 2 });
    expect(desk.calls.filter(call => call.startsWith('close conv_failing'))).toEqual([`close ${first!.providerConversationId}`]);
  });

  it('never calls the provider when the source has no usable credential, and leaves the closes owed', async () => {
    const desk = freshDesk();
    const orgId = await workspace({ kind: desk.kind, credential: { signingSecret: 'fixture-signing-0001' } });
    const [chat] = await owedOnDesk(desk, orgId, 2);

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result).toMatchObject({ closesOwed: 2, closesDeferred: 2, closeCalls: 0 });
    expect(desk.calls).toEqual([]);
    expect((await row(chat!.id)).providerClosedAt).toBeNull();
  });

  it('leaves the closes of a provider no longer registered owed, rather than losing them', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats(owedValues(orgId, 'golfer-1', { provider: 'retired-desk' }));

    const result = await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect(result).toMatchObject({ closesDeferred: 1, closeCalls: 0 });
    expect((await row(chat!.id)).providerClosedAt).toBeNull();
  });

  it('does nothing while another sweep holds the lock', async () => {
    const desk = freshDesk();
    desk.closeWaitMs = 20;
    await owedOnDesk(desk, await deskWorkspace(desk, 'acct-1'), 1);

    const [a, b] = await Promise.all([runThirdPartyLiveChatSweep(deps(zendesk())), runThirdPartyLiveChatSweep(deps(zendesk()))]);

    expect([a.skipped, b.skipped].sort()).toEqual([false, true]);
    expect(closeCallsOf(desk)).toHaveLength(1);
  });
});

describe('runThirdPartyLiveChatSweep, what each close answer does (Zendesk)', () => {
  it('settles a close Zendesk took, even when its answer could not be read, and one whose conversation is gone', async () => {
    const orgId = await workspace();
    const [took, unreadable, gone] = await insertChats(owedValues(orgId, 'golfer-1'), owedValues(orgId, 'golfer-2'), owedValues(orgId, 'golfer-3'));
    const fake = releasing({ 'conv_golfer-1': [{ status: 200, body: {} }], 'conv_golfer-2': [{ status: 200, body: '<html>not json' }], 'conv_golfer-3': [{ status: 404 }] });

    const result = await runThirdPartyLiveChatSweep(deps(fake));

    expect(result).toMatchObject({ closed: 2, alreadyGone: 1 });
    expect([(await row(took!.id)).providerCloseOutcome, (await row(unreadable!.id)).providerCloseOutcome, (await row(gone!.id)).providerCloseOutcome]).toEqual(['closed', 'closed', 'already_gone']);
    expect((await row(took!.id)).providerClosedAt).toEqual(new Date(START));
  });

  it('keeps the outcome of a close another path settled first, rather than overwriting it with a later answer', async () => {
    const orgId = await workspace();
    // The rep's side closed it (webhook), and a close from another path lands after: Zendesk answers 404.
    const [chat] = await insertChats(owedValues(orgId, 'golfer-1', { endedReason: 'rep', providerClosedAt: new Date(START - MINUTE), providerCloseOutcome: 'closed' }));

    await closeEndedChat(chat!, deps(releasing({})));

    expect(await row(chat!.id)).toMatchObject({ providerCloseOutcome: 'closed', providerClosedAt: new Date(START - MINUTE) });
  });

  it('records a close Zendesk refuses as refused, once, warns that a rep may still hold it, and never tries it again', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats(owedValues(orgId, 'golfer-1'));
    const fake = releasing({ 'conv_golfer-1': [{ status: 400, body: { errors: [{ code: 'bad_request', title: 'Conversation is not controlled by this integration' }] } }] });
    const warn = vi.spyOn(logger, 'warn');

    const first = await runThirdPartyLiveChatSweep(deps(fake));
    await runThirdPartyLiveChatSweep(deps(fake, { at: START + 11 * MINUTE }));

    expect(first.closesRefused).toBe(1);
    expect(warn).toHaveBeenCalledWith('third-party live chat close refused by the provider, so it is not tried again; a rep may still hold the conversation', expect.objectContaining({ chatId: chat!.id, error: expect.stringContaining('not controlled by this integration') }));
    expect(await row(chat!.id)).toMatchObject({ providerCloseOutcome: 'refused', providerClosedAt: new Date(START) });
    expect(fake.sentTo(releasePath('conv_golfer-1'))).toHaveLength(1);
  });

  it('tries a close that timed out again ten minutes later, not before', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats(owedValues(orgId, 'golfer-1'));
    const timingOut = releasing({ 'conv_golfer-1': [{ status: 408 }] });
    await runThirdPartyLiveChatSweep(deps(timingOut));
    const callsAfterFirstRun = timingOut.sentTo(releasePath('conv_golfer-1')).length;

    const tooSoon = await runThirdPartyLiveChatSweep(deps(releasing({ 'conv_golfer-1': [{ status: 200 }] }), { at: START + 9 * MINUTE }));
    const later = await runThirdPartyLiveChatSweep(deps(releasing({ 'conv_golfer-1': [{ status: 200 }] }), { at: START + 11 * MINUTE }));

    expect(callsAfterFirstRun).toBeGreaterThan(0);
    expect([tooSoon.closesOwed, later.closed]).toEqual([0, 1]);
    expect((await row(chat!.id)).providerCloseOutcome).toBe('closed');
  });

  it.each([
    ['503', { status: 503 }],
    ['429', { status: 429 }],
    ['401', { status: 401 }],
    ['403', { status: 403 }],
    ['no answer', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })],
  ])('stops calling a source that answered %s for the rest of the run, and keeps its closes owed', async (_label, answer) => {
    const orgId = await workspace({ config: { thirdPartyLiveChat: { enabled: true, concurrency: 1 } } });
    const chats = await insertChats(owedValues(orgId, 'golfer-1'), owedValues(orgId, 'golfer-2'), owedValues(orgId, 'golfer-3'));
    const fake = releasing({ 'conv_golfer-1': [answer], 'conv_golfer-2': [{ status: 200 }], 'conv_golfer-3': [{ status: 200 }] });

    const result = await runThirdPartyLiveChatSweep(deps(fake));

    expect(result).toMatchObject({ closeErrors: 1, closesDeferred: 2, closed: 0 });
    expect([fake.sentTo(releasePath('conv_golfer-2')).length, fake.sentTo(releasePath('conv_golfer-3')).length]).toEqual([0, 0]);

    for (const chat of chats) {
      expect((await row(chat.id)).providerClosedAt).toBeNull();
    }
  });

  it('holds up only the one chat when Zendesk limits actions on its conversation, and closes the rest of the source in the same run', async () => {
    const orgId = await workspace({ config: { thirdPartyLiveChat: { enabled: true, concurrency: 1 } } });
    const [limited, second, third] = await insertChats(owedValues(orgId, 'golfer-1'), owedValues(orgId, 'golfer-2'), owedValues(orgId, 'golfer-3'));
    const perConversationLimit = { status: 429, body: { errors: [{ code: 'switchboard_too_many_actions', title: 'Too many switchboard actions' }] } };
    const fake = releasing({ 'conv_golfer-1': [perConversationLimit], 'conv_golfer-2': [{ status: 200 }], 'conv_golfer-3': [{ status: 200 }] });

    const result = await runThirdPartyLiveChatSweep(deps(fake));
    const nextRun = await runThirdPartyLiveChatSweep(deps(releasing({ 'conv_golfer-1': [{ status: 200 }] }), { at: START + 11 * MINUTE }));

    expect(result).toMatchObject({ closeErrors: 1, closesDeferred: 0, closed: 2 });
    expect([(await row(second!.id)).providerCloseOutcome, (await row(third!.id)).providerCloseOutcome]).toEqual(['closed', 'closed']);
    expect(nextRun.closed).toBe(1);
    expect((await row(limited!.id)).providerCloseOutcome).toBe('closed');
  });

  it('tells the rep why a chat it ended for no messages closed, once, before releasing it', async () => {
    const orgId = await workspace();
    const [chat] = await insertChats({ orgId, callerId: 'golfer-1', providerConversationId: 'conv_1', lastActivityAt: new Date(START - 31 * MINUTE) });
    const fake = zendesk();

    const result = await runThirdPartyLiveChatSweep(deps(fake));
    await runThirdPartyLiveChatSweep(deps(fake, { at: START + 11 * MINUTE }));

    expect(result).toMatchObject({ endedIdle: 1, closed: 1 });
    expect(await row(chat!.id)).toMatchObject({ endedReason: 'idle', providerCloseOutcome: 'closed' });
    expect(order(fake)).toEqual([`POST ${MESSAGES}`, `POST ${RELEASE}`]);
    expect(JSON.parse(String(fake.sentTo(MESSAGES)[0]!.init.body)).content.text).toBe('The chat ended after a while with no messages. Replies here will not reach the customer.');
  });

  it('gives up a close still failing seven days after its chat ended, without calling Zendesk', async () => {
    const orgId = await workspace();
    const sevenDays = 7 * 24 * 60 * MINUTE;
    const [stale, recent] = await insertChats(
      owedValues(orgId, 'golfer-1', { endedAt: new Date(START - sevenDays - MINUTE), updatedAt: new Date(START - 20 * MINUTE) }),
      owedValues(orgId, 'golfer-2', { endedAt: new Date(START - sevenDays + MINUTE), updatedAt: new Date(START - 20 * MINUTE) }),
    );
    const fake = releasing({ 'conv_golfer-2': [{ status: 200 }] });

    const result = await runThirdPartyLiveChatSweep(deps(fake));

    expect(result).toMatchObject({ closesGivenUp: 1, closed: 1 });
    expect(await row(stale!.id)).toMatchObject({ providerCloseOutcome: 'gave_up', providerClosedAt: new Date(START) });
    expect(fake.sentTo(releasePath('conv_golfer-1'))).toHaveLength(0);
    expect((await row(recent!.id)).providerCloseOutcome).toBe('closed');
  });
});

describe('runThirdPartyLiveChatSweep, its log line', () => {
  it('logs how long closes took and how many were rate limited', async () => {
    const desk = freshDesk();
    desk.closeDurationMs = 3_000;
    // One at a time: the fake desk's clock is shared, so overlapping closes would each read the other's time.
    await owedOnDesk(desk, await deskWorkspace(desk, 'acct-1', { enabled: true, concurrency: 1 }), 2);
    const info = vi.spyOn(logger, 'info');

    await runThirdPartyLiveChatSweep(onDeskClock(desk));

    expect(info).toHaveBeenCalledWith('third-party live chat sweep', expect.objectContaining({ closeCalls: 2, closed: 2, closeMedianMs: 3_000, closeLongestMs: 3_000, rateLimited: 0 }));
  });

  it('warns when a close failed, counting every 429 answer, the ones retried inside the call included', async () => {
    const orgId = await workspace();
    await insertChats(owedValues(orgId, 'golfer-1'));
    const warn = vi.spyOn(logger, 'warn');

    await runThirdPartyLiveChatSweep(deps(releasing({ 'conv_golfer-1': [{ status: 429, headers: { 'retry-after': '1' } }] })));

    expect(warn).toHaveBeenCalledWith('third-party live chat sweep finished with close failures', expect.objectContaining({ closeErrors: 1, closeCalls: 1, rateLimited: 3 }));
  });

  it('logs nothing when there was nothing to do', async () => {
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');

    await runThirdPartyLiveChatSweep(deps(zendesk()));

    expect([info.mock.calls.length, warn.mock.calls.length]).toEqual([0, 0]);
  });
});
