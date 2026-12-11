/**
 * `third_party_live_chat.start`, the "Chat with a rep" card, against a real (PGlite)
 * database and a fake Zendesk: whose chat a tap opens, which message it opens
 * with, what the app is handed back, how a second tap and Try again behave, and
 * how a failed run is read. The card path around it (dedupe, the caller check,
 * the off switch) is `run_workspace_card`'s and is tested there; the tap over
 * real HTTP is the last test in `e2e/third-party-live-chat/third-party-live-chat-api.spec.ts`. Fixtures are fictional.
 */
import type { ActionContext } from './types';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/libs/DB';
import { actionRunSchema, conversationMessageSchema, conversationSchema, projectSchema, tenantAccountSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import { executeAction, proposeAction, RUNS_ONLY_ON_TAP } from '@/services/ActionService';
import { CALLER, CONVERSATIONS, deps, messagesOf, order, settleEveryChat, workspace, zendesk } from '@/services/thirdPartyLiveChat/testKit';
import { thirdPartyLiveChatsInConversation } from '@/services/thirdPartyLiveChat/thirdPartyLiveChat';
import { cardRunnableOf, checkCardInput } from './cardRunnable';
import { getAction } from './registry';
import {
  isRetryableThirdPartyLiveChatStartFailure,
  startThirdPartyLiveChatForTap,
  THIRD_PARTY_LIVE_CHAT_UNAVAILABLE_SENTENCE,
  thirdPartyLiveChatCodeOf,
  thirdPartyLiveChatStartAction,
  thirdPartyLiveChatStartFailureKind,
} from './third-party-live-chat-start';

vi.mock('@/libs/DB');

vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  const { credentialFor } = await import('@/services/thirdPartyLiveChat/testKit');
  return { ...actual, getCredentialsForSource: vi.fn(credentialFor) };
});

beforeEach(async () => {
  vi.clearAllMocks();
  await settleEveryChat();
});

let runCount = 0;

/**
 * A conversation in a workspace with these messages, oldest first.
 * @param orgId - The workspace.
 * @param messages - Role and text of each message.
 */
async function conversationWith(orgId: string, messages: Array<['user' | 'assistant', string]>): Promise<number> {
  const [conversation] = await db.insert(conversationSchema).values({ orgId, agentSlug: 'support-lead', title: 'Help' }).returning({ id: conversationSchema.id });
  for (const [role, content] of messages) {
    await db.insert(conversationMessageSchema).values({ conversationId: conversation!.id, role, content });
  }
  return conversation!.id;
}

/**
 * The context `run_workspace_card` hands the action for one tap.
 * @param orgId - The workspace.
 * @param conversationId - The conversation the card was in.
 * @param runId - The run; a new one by default.
 */
function tapContext(orgId: string, conversationId: number, runId?: number): ActionContext {
  runCount += 1;
  return { orgId, caller: CALLER, origin: { conversationId, byPerson: false }, runId: runId ?? runCount };
}

/**
 * Every chat a workspace holds.
 * @param orgId - The workspace.
 */
async function chatsOf(orgId: string) {
  return db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.orgId, orgId));
}

describe('a tap on Chat with a rep', () => {
  it('opens the tapping person\'s chat with their latest message, and hands the app only the chat id, state and receipt', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [
      ['user', 'My cart will not charge'],
      ['assistant', 'I could not find an article for that.'],
      ['user', 'Can I talk to someone?'],
    ]);
    const fake = zendesk();

    const result = await startThirdPartyLiveChatForTap(tapContext(orgId, conversationId), deps(fake));

    expect(result).toEqual({ chatId: expect.any(Number), state: 'waiting', created: true, receipt: { text: 'Live chat opened' } });

    const [chat] = await chatsOf(orgId);

    // The conversation is recorded so the app can find the chat by it without keeping the chat id.
    expect(chat).toMatchObject({ id: result.chatId, callerId: CALLER.id, state: 'waiting', conversationId });
    expect((await messagesOf(result.chatId)).map(message => [message.direction, message.body])).toEqual([['user', 'Can I talk to someone?']]);
  });

  it('opens a second chat when the person taps in another conversation while the first one\'s chat is open, each with its own messages', async () => {
    const orgId = await workspace();
    const firstConversation = await conversationWith(orgId, [['user', 'Where is my order?']]);
    const secondConversation = await conversationWith(orgId, [['user', 'Still need help']]);
    const fake = zendesk();
    const first = await startThirdPartyLiveChatForTap(tapContext(orgId, firstConversation), deps(fake));

    const second = await startThirdPartyLiveChatForTap(tapContext(orgId, secondConversation), deps(fake));

    expect(second).toMatchObject({ state: 'waiting', created: true });
    expect(second.chatId).not.toBe(first.chatId);
    expect((await thirdPartyLiveChatsInConversation({ orgId, callerId: CALLER.id, conversationId: firstConversation })).map(chat => [chat.chatId, chat.state])).toEqual([[first.chatId, 'waiting']]);
    expect((await thirdPartyLiveChatsInConversation({ orgId, callerId: CALLER.id, conversationId: secondConversation })).map(chat => chat.chatId)).toEqual([second.chatId]);
    expect((await messagesOf(first.chatId)).map(message => message.body)).toEqual(['Where is my order?']);
    expect((await messagesOf(second.chatId)).map(message => message.body)).toEqual(['Still need help']);
  });

  it('returns the person\'s open chat on a second card\'s tap, and calls the desk no further', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['user', 'Where is my order?']]);
    const fake = zendesk();
    const first = await startThirdPartyLiveChatForTap(tapContext(orgId, conversationId), deps(fake));
    const callsAfterFirst = order(fake).length;

    const second = await startThirdPartyLiveChatForTap(tapContext(orgId, conversationId), deps(fake));

    expect(second).toEqual({ chatId: first.chatId, state: 'waiting', created: false, receipt: { text: 'Live chat already open' } });
    expect(order(fake)).toHaveLength(callsAfterFirst);
    expect(await chatsOf(orgId)).toHaveLength(1);
  });

  it('opens a new chat on Try again after the desk could not be reached, instead of handing back the failed one', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['user', 'My booking vanished']]);
    const fake = zendesk({ [CONVERSATIONS]: [{ status: 503 }, { status: 201, body: { conversation: { id: 'conv_1' } } }] });
    const sameRun = tapContext(orgId, conversationId);

    const failure = await startThirdPartyLiveChatForTap(sameRun, deps(fake)).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/^third_party_live_chat\.start \[PROVIDER_UNAVAILABLE\] /);
    expect(isRetryableThirdPartyLiveChatStartFailure((failure as Error).message)).toBe(true);

    const retried = await startThirdPartyLiveChatForTap(sameRun, deps(fake));
    const chats = await chatsOf(orgId);

    expect(retried).toMatchObject({ state: 'waiting', created: true });
    expect(chats.map(chat => chat.state).sort()).toEqual(['failed', 'waiting']);
    expect(chats.find(chat => chat.state === 'failed')?.id).not.toBe(retried.chatId);
  });

  it('cuts a message longer than a chat takes to the longest one it does', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['user', 'a'.repeat(4100)]]);

    const result = await startThirdPartyLiveChatForTap(tapContext(orgId, conversationId), deps(zendesk()));

    expect((await messagesOf(result.chatId))[0]?.body).toHaveLength(4000);
  });

  it('cuts before an emoji the limit would split, so the rep never gets half a character', async () => {
    const orgId = await workspace();
    // The emoji is two UTF-16 units at positions 3999 and 4000: a plain cut keeps only its first half.
    const conversationId = await conversationWith(orgId, [['user', `${'a'.repeat(3999)}😀b`]]);

    const result = await startThirdPartyLiveChatForTap(tapContext(orgId, conversationId), deps(zendesk()));
    const body = (await messagesOf(result.chatId))[0]?.body ?? '';

    expect(body).toBe('a'.repeat(3999));
    expect(body).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it('refuses a run with no end user\'s tap behind it, and opens nothing', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['user', 'Help please']]);
    const fake = zendesk();
    const { caller: _caller, ...noTap } = tapContext(orgId, conversationId);

    await expect(startThirdPartyLiveChatForTap(noTap, deps(fake))).rejects.toThrow(/runs only from an end user's tap/);
    expect(order(fake)).toEqual([]);
    expect(await chatsOf(orgId)).toEqual([]);
  });

  it('refuses when the person has said nothing in the conversation, and opens nothing', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['assistant', 'Hi, how can I help?']]);

    await expect(startThirdPartyLiveChatForTap(tapContext(orgId, conversationId), deps(zendesk()))).rejects.toThrow(/has none from them/);
    expect(await chatsOf(orgId)).toEqual([]);
  });

  it('never reads another workspace\'s conversation as the person\'s message', async () => {
    const otherOrgId = await workspace();
    const otherConversationId = await conversationWith(otherOrgId, [['user', 'Private note from another workspace']]);
    const orgId = await workspace();

    await expect(startThirdPartyLiveChatForTap(tapContext(orgId, otherConversationId), deps(zendesk()))).rejects.toThrow(/has none from them/);
    expect(await chatsOf(orgId)).toEqual([]);
  });
});

describe('a tap that cannot open a chat', () => {
  it('refuses a tap from no conversation, and a conversation whose only message from the person is blank', async () => {
    const orgId = await workspace();
    const blank = await conversationWith(orgId, [['user', '   \n ']]);

    await expect(startThirdPartyLiveChatForTap({ orgId, caller: CALLER, runId: 1 } as ActionContext, deps(zendesk()))).rejects.toThrow(/needs the conversation the tap came from/);
    await expect(startThirdPartyLiveChatForTap(tapContext(orgId, blank), deps(zendesk()))).rejects.toThrow(/has none from them/);
    expect(await chatsOf(orgId)).toHaveLength(0);
  });
});

describe('whether the card can be tapped at all', () => {
  it('refuses the tap with one plain sentence when the workspace has third-party live chat off, and lets it through when on', async () => {
    const off = await workspace({ config: { thirdPartyLiveChat: { enabled: false } } });
    const on = await workspace();

    expect(await thirdPartyLiveChatStartAction.precheck!({ orgId: off }, {})).toBe(THIRD_PARTY_LIVE_CHAT_UNAVAILABLE_SENTENCE);
    expect(await thirdPartyLiveChatStartAction.precheck!({ orgId: on }, {})).toBeUndefined();
  });

  it('is a card an end user runs by tapping, with no input the model can fill', () => {
    const action = getAction('third_party_live_chat.start');

    expect(cardRunnableOf(action)).toMatchObject({ tapIsApproval: true });
    expect(checkCardInput(action!, {})).toEqual({ ok: true, input: {} });
    expect(checkCardInput(action!, { message: 'Open it with this instead' })).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('is never filed for a member to approve when no end user tapped it, since no approval could make it run', async () => {
    const orgId = await workspace();
    const agent = { kind: 'agent' as const, id: 'agent:support-lead', role: 'member' as const, scope: { orgId } };
    const filing = proposeAction({ orgId, actionId: 'third_party_live_chat.start', input: {}, principal: agent, proposal: { confidence: 0.9, rationale: 'They asked for a person.', suggestedDecision: 'approve', suggestedDecisionReason: 'They asked for it.' }, origin: { conversationId: 1, byPerson: false } });

    await expect(filing).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining('runs only when an end user taps it') });
    expect(await db.select().from(actionRunSchema).where(eq(actionRunSchema.orgId, orgId))).toEqual([]);
  });
});

/**
 * Propose Chat with a rep the way an end user's tap does (`proposeEndUserRun`):
 * as the agent, approved by the tap, for the caller, under the card's key.
 * @param orgId - The workspace.
 * @param conversationId - The conversation the card is on.
 * @param extra - Anything the tap carries besides, such as a hold.
 * @param extra.hold - A hold on the run, as a declared gate puts one.
 */
function tapCard(orgId: string, conversationId: number, extra: { hold?: string } = {}) {
  const agent = { kind: 'agent' as const, id: 'agent:support-lead', role: 'member' as const, scope: { orgId } };
  return proposeAction({ orgId, actionId: 'third_party_live_chat.start', input: {}, principal: agent, proposal: { confidence: 0.9, rationale: 'They asked for a person.', suggestedDecision: null, suggestedDecisionReason: null }, origin: { conversationId, byPerson: false, caller: CALLER }, approvedByTap: true, dedupKey: `card:third_party_live_chat.start:c${conversationId}:card-1`, ...extra });
}

/**
 * Every run of Chat with a rep in the workspace, with its status.
 * @param orgId - The workspace.
 */
async function runsOf(orgId: string) {
  return db.select({ id: actionRunSchema.id, status: actionRunSchema.status }).from(actionRunSchema).where(eq(actionRunSchema.orgId, orgId));
}

describe('a Chat with a rep run never waits for a person', () => {
  it('refuses the tap after a failure a retry cannot fix, instead of putting the run in Review to open a chat later', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['assistant', 'How can I help?']]);

    const first = await tapCard(orgId, conversationId);
    const again = tapCard(orgId, conversationId);

    expect(first.status).toBe('failed');
    await expect(again).rejects.toMatchObject({ code: RUNS_ONLY_ON_TAP });
    expect(await runsOf(orgId)).toEqual([{ id: first.runId, status: 'failed' }]);
  });

  it('refuses the tap when a hold would keep the run for a person, and keeps nothing', async () => {
    const orgId = await workspace();
    const conversationId = await conversationWith(orgId, [['user', 'My booking vanished']]);

    await expect(tapCard(orgId, conversationId, { hold: 'Every third-party live chat waits for a lead.' })).rejects.toMatchObject({ code: RUNS_ONLY_ON_TAP });
    expect(await runsOf(orgId)).toEqual([]);
  });

  it('refuses the tap while the workspace is paused, and keeps nothing to run on resume', async () => {
    const orgId = await workspace();
    await db.insert(tenantAccountSchema).values({ id: `acct_${orgId}`, name: 'Northwind', slug: `northwind-${orgId}` } as never);
    await db.insert(projectSchema).values({ id: orgId, accountId: `acct_${orgId}`, slug: orgId, name: 'Northwind Support' } as never);
    const { pauseWorkspace } = await import('@/services/workspacePause');
    await pauseWorkspace(orgId, { by: { id: 'usr-dana', name: 'Dana' }, note: 'Holding everything for the migration.' });
    const conversationId = await conversationWith(orgId, [['user', 'My booking vanished']]);

    await expect(tapCard(orgId, conversationId)).rejects.toMatchObject({ code: RUNS_ONLY_ON_TAP });
    expect(await runsOf(orgId)).toEqual([]);
  });

  it('is never run by a decision made later, such as an approval in Review', async () => {
    const orgId = await workspace();
    // No message from the person, so even a run that wrongly went ahead fails before calling the desk.
    const conversationId = await conversationWith(orgId, [['assistant', 'How can I help?']]);
    const [waiting] = await db.insert(actionRunSchema).values({ orgId, actionId: 'third_party_live_chat.start', input: {}, status: 'pending', invokedBy: 'agent:support-lead', proposal: { origin: { conversationId, byPerson: false, caller: CALLER } } as never }).returning({ id: actionRunSchema.id });

    await expect(executeAction(waiting!.id, orgId, { reviewedBy: 'usr-dana' })).rejects.toMatchObject({ code: RUNS_ONLY_ON_TAP });
    expect(await chatsOf(orgId)).toEqual([]);
    expect(await runsOf(orgId)).toEqual([{ id: waiting!.id, status: 'pending' }]);
  });
});

describe('how a failed run is read', () => {
  it('wires the readers onto the action, so a failed run is read by them, and marks it as reaching outside Vocion', () => {
    const unreachable = 'third_party_live_chat.start [PROVIDER_UNAVAILABLE] The support desk could not be reached.';

    expect(thirdPartyLiveChatStartAction.retryableFailure?.(unreachable)).toBe(true);
    expect(thirdPartyLiveChatStartAction.failureKind?.(unreachable)).toBe('unavailable');
    expect(thirdPartyLiveChatStartAction.external).toBe(true);
  });

  it('reads a code only from an error this action wrote, not from an unrelated one with a bracket in it', () => {
    expect(thirdPartyLiveChatCodeOf('third_party_live_chat.start [PROVIDER_REFUSED] The support desk would not open the chat.')).toBe('PROVIDER_REFUSED');
    expect(thirdPartyLiveChatCodeOf('an unrelated failure from somewhere else [PROVIDER_UNAVAILABLE] and more')).toBeNull();
    expect(thirdPartyLiveChatCodeOf('third_party_live_chat.start [PROVIDER_UNAVAILABLE no closing bracket')).toBeNull();
  });

  it('lets Try again run at once only when the desk was busy or another start was underway', () => {
    expect(isRetryableThirdPartyLiveChatStartFailure('third_party_live_chat.start [PROVIDER_UNAVAILABLE] The support desk could not be reached.')).toBe(true);
    expect(isRetryableThirdPartyLiveChatStartFailure('third_party_live_chat.start [START_IN_PROGRESS] Another start was underway.')).toBe(true);
    expect(isRetryableThirdPartyLiveChatStartFailure('third_party_live_chat.start [PROVIDER_REFUSED] The support desk would not open the chat.')).toBe(false);
    expect(isRetryableThirdPartyLiveChatStartFailure('third_party_live_chat.start [THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED] Third-party live chat is not set up.')).toBe(false);
    expect(isRetryableThirdPartyLiveChatStartFailure('PROVIDER_UNAVAILABLE somewhere in an error this action did not write')).toBe(false);
  });

  it('tells the agent an admin must fix a missing setup, and that an unreachable desk usually passes', () => {
    expect(thirdPartyLiveChatStartFailureKind('third_party_live_chat.start [THIRD_PARTY_LIVE_CHAT_NOT_CONFIGURED] Third-party live chat is not set up.')).toBe('not_authorized');
    expect(thirdPartyLiveChatStartFailureKind('third_party_live_chat.start [PROVIDER_UNAVAILABLE] The support desk could not be reached.')).toBe('unavailable');
    expect(thirdPartyLiveChatStartFailureKind('third_party_live_chat.start [PROVIDER_REFUSED] The support desk would not open the chat.')).toBeNull();
    expect(thirdPartyLiveChatStartFailureKind('third_party_live_chat.start runs only from an end user\'s tap')).toBeNull();
  });
});
