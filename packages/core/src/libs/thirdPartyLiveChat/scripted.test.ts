/**
 * The scripted third-party live chat providers the e2e run uses in place of a real desk:
 * refused in production without the allow flag, each call playing its part,
 * a provider the script does not name refusing everything (so a test cannot
 * reach a real desk by forgetting it), and the real provider's webhook rules
 * kept. Fixtures are fictional.
 */
import type { ThirdPartyLiveChatProvider, ThirdPartyLiveChatStartProgress } from './types';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeThirdPartyLiveChatProvider } from './fakeProvider';
import { scriptedThirdPartyLiveChatProvidersFromEnv } from './scripted';
import { zendeskThirdPartyLiveChatProvider } from './zendesk';

const REAL: ThirdPartyLiveChatProvider[] = [zendeskThirdPartyLiveChatProvider, new FakeThirdPartyLiveChatProvider()];

/**
 * Write a script into a throwaway directory and point the environment at it.
 * @param script - The script.
 */
function pointAtScript(script: unknown): void {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'third-party-live-chat-script-')), 'third-party-live-chat.json');
  writeFileSync(file, JSON.stringify(script));
  vi.stubEnv('VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT', file);
}

/** Records the ids a start reports. */
class Progress implements ThirdPartyLiveChatStartProgress {
  readonly ids: string[] = [];

  async userCreated(userId: string): Promise<void> {
    this.ids.push(userId);
  }

  async conversationCreated(conversationId: string): Promise<void> {
    this.ids.push(conversationId);
  }

  async firstMessagePosted(providerMessageId: string): Promise<void> {
    this.ids.push(providerMessageId);
  }
}

/**
 * A scripted provider's connection.
 * @param provider - The provider.
 */
function connectionOf(provider: ThirdPartyLiveChatProvider) {
  const connected = provider.connect(undefined, provider.defaultRetry, {});
  if (!connected.ok) {
    throw new Error(connected.message);
  }
  return connected.connection;
}

/**
 * What a call threw, or null.
 * @param call - The call.
 */
async function thrownBy(call: Promise<unknown>): Promise<unknown> {
  return call.then(() => null, (err: unknown) => err);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('scriptedThirdPartyLiveChatProvidersFromEnv', () => {
  it('is off when no script is named', () => {
    vi.stubEnv('VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT', '');

    expect(scriptedThirdPartyLiveChatProvidersFromEnv(REAL)).toBeNull();
  });

  it('refuses to run in production unless the allow flag is set, and names the flag', () => {
    pointAtScript({ providers: {} });
    vi.stubEnv('NODE_ENV', 'production');

    expect(() => scriptedThirdPartyLiveChatProvidersFromEnv(REAL)).toThrow(/VOCION_ALLOW_SCRIPTED_THIRD_PARTY_LIVE_CHAT=1/);

    vi.stubEnv('VOCION_ALLOW_SCRIPTED_THIRD_PARTY_LIVE_CHAT', '1');

    expect(scriptedThirdPartyLiveChatProvidersFromEnv(REAL)).toHaveLength(2);
  });

  it('throws on a script it cannot read rather than falling back to the real desk', () => {
    pointAtScript({ providers: { zendesk: { start: 'maybe' } } });

    expect(() => scriptedThirdPartyLiveChatProvidersFromEnv(REAL)).toThrow();
  });

  it('plays each call as scripted, naming the conversation after the chat, and sorts a failure as the sweep needs', async () => {
    pointAtScript({ providers: { zendesk: { send: 'refuse', close: 'unavailable' } } });
    const [zendesk] = scriptedThirdPartyLiveChatProvidersFromEnv(REAL)!;
    const connection = connectionOf(zendesk!);
    const progress = new Progress();

    await connection.start({ chatId: '12', person: { externalId: 'vocion:org_1:golfer-7' }, firstMessage: 'My cart will not charge', environmentTag: null }, progress);
    const stillHeld = await connection.stillWithReps({ conversationId: 'scripted-conversation-12' });
    const sendFailure = await thrownBy(connection.sendUserMessage({ conversationId: 'scripted-conversation-12', userId: 'u', text: 'hi' }));
    const closeFailure = await thrownBy(connection.close({ conversationId: 'scripted-conversation-12', chatId: '12', reason: 'user' }));

    expect(progress.ids).toEqual(['scripted-user-vocion:org_1:golfer-7', 'scripted-conversation-12', 'scripted-message-scripted-conversation-12-first']);
    // A scripted desk always holds its conversation, so a scripted send is decided by `send` alone.
    expect(stillHeld).toBe(true);
    expect(zendesk!.failureOf(sendFailure)).toMatchObject({ refused: true, close: 'refused' });
    expect(zendesk!.failureOf(closeFailure)).toMatchObject({ refused: false, close: 'source_failing' });
  });

  it('has a provider the script does not name refuse every call', async () => {
    pointAtScript({ providers: { zendesk: {} } });
    const [, unnamed] = scriptedThirdPartyLiveChatProvidersFromEnv(REAL)!;
    const connection = connectionOf(unnamed!);

    const failures = await Promise.all([
      thrownBy(connection.start({ chatId: '1', person: { externalId: 'x' }, firstMessage: 'hi', environmentTag: null }, new Progress())),
      thrownBy(connection.sendUserMessage({ conversationId: 'c', userId: 'u', text: 'hi' })),
      thrownBy(connection.close({ conversationId: 'c', chatId: '1', reason: 'user' })),
    ]);

    expect(failures.map(err => unnamed!.failureOf(err).close)).toEqual(['refused', 'refused', 'refused']);
  });

  it('keeps the real provider\'s kind, webhook secret check, and payload and desk-rule parsing', () => {
    pointAtScript({ providers: { zendesk: {} } });
    const [zendesk] = scriptedThirdPartyLiveChatProvidersFromEnv(REAL)!;

    expect(zendesk!.kind).toBe('zendesk');
    expect(zendesk!.webhookSecretMatches({ conversationsWebhookSecret: 'fixture-webhook-secret-0009' }, new Headers({ 'x-api-key': 'wrong' }))).toBe(false);

    const repEnded = { type: 'switchboard:releaseControl', payload: { conversation: { id: 'scripted-conversation-12' }, metadata: { '__zendesk.reason': 'AGENT_END_SESSION' }, source: { type: 'zd:agentWorkspace' } } };

    expect(zendesk!.webhookEvents({ events: [repEnded] }).events).toEqual([{ type: 'rep_closed', conversationId: 'scripted-conversation-12' }]);
    expect(zendesk!.deskRuleEvents!({ ticketId: '1001', tags: 'vocion_live_chat vocion_chat_12' }).events).toEqual([{ type: 'rep_resolved', chatId: 12 }]);
  });
});
