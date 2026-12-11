import type { APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { expect, test } from '@playwright/test';

/**
 * Third-party live chat with a rep, end to end over real HTTP: an app starts a chat with a
 * Bearer token, the rep's reply arrives on the webhook (with Zendesk's own
 * payload shape and its secret in X-API-Key), the app sees it on its next
 * poll, sends a message, and ends the chat; a rep ending the session ends a
 * chat too (and Vocion's own release coming back does not); a solved ticket
 * reported by a Zendesk Support trigger to the desk-rules webhook ends one; a
 * start with no first message is refused; a delivery without the secret
 * changes nothing; and the agent puts up the "Chat with a rep" card
 * (`third_party_live_chat.start`) in an MCP `ask_workspace` turn, and a tap on it over
 * `run_workspace_card` opens the tapping person's chat with their latest
 * message, which then goes on over the same API.
 *
 * Everything on our side is real: the routes, the token check, the vault that
 * holds the source's credential, the webhook secret check, the chat rows. The
 * support desk is the scripted Zendesk (`libs/thirdPartyLiveChat/scripted.ts`), so
 * nothing reaches Zendesk: the server must run with
 * `VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT=e2e/third-party-live-chat/scripts/third-party-live-chat.json`, and the
 * project is defined only then. The scripted desk names the conversation for
 * chat 12 `scripted-conversation-12`, which is how a delivery here names a
 * chat. The agent is the scripted model (`libs/llm/scripted.ts`): the server
 * also runs with `VOCION_LLM_PROVIDER=scripted` and
 * `VOCION_LLM_SCRIPT=e2e/third-party-live-chat/scripts/model.json`, whose one line puts up
 * the card when the person asks to talk to someone; `npm run e2e:third-party-live-chat`
 * sets all three.
 *
 * Uses Playwright's `request` fixture only: every assertion is on a JSON
 * answer or on the stored row (read by `support/read-third-party-live-chat.ts`).
 *
 * Run with: npm run e2e:third-party-live-chat
 */

type SeedFixtures = { orgId: string; token: string };
/** What a `run_workspace_card` tap answers. */
type TapAnswer = { status: string; outcome: string; actionId: string; result: Record<string, unknown> | null };

/** What `ask_workspace` answers, the parts this spec reads. */
type AskAnswer = { conversationId: number; cards?: Array<{ id: string; label: string; actionId: string; input: Record<string, unknown> }> };

type StoredChat = {
  state: string;
  conversationId: number | null;
  endedReason: string | null;
  provider: string;
  providerConversationId: string | null;
  firstRepReplyAt: string | null;
  providerCloseOutcome: string | null;
  messages: Array<{ direction: string; status: string }>;
};

/** The webhook secret the seed stores on the source's credential. Fixture only. */
const WEBHOOK_SECRET = 'zd-webhook-fixture-not-real-e2e3';

/**
 * The vault key playwright.config.ts gives the server: the seed encrypts the
 * credential the server decrypts, so both must use it. Throwaway and public,
 * like the config's own copy.
 */
const VAULT_KEY = process.env.VOCION_CREDENTIAL_VAULT_KEY ?? 'ZTJlLW9ubHktdmF1bHQta2V5LW5vdC1hLXNlY3JldCE=';

const CALLER = { id: 'golfer-e2e-1', name: 'Robin Example', email: 'robin@example.com' };

let fixtures: SeedFixtures;

test.describe.configure({ mode: 'serial' });

test.beforeAll(() => {
  fixtures = JSON.parse(runSupportScript('e2e/third-party-live-chat/support/seed-third-party-live-chat-fixtures.ts')) as SeedFixtures;
});

/**
 * Run a support script outside the Next process and return its one stdout line.
 * @param script - The script's path.
 * @param args - Its arguments.
 */
function runSupportScript(script: string, ...args: string[]): string {
  try {
    const output = execFileSync('npx', ['dotenv', '-c', '--', 'npx', 'tsx', script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, VOCION_CREDENTIAL_VAULT_KEY: VAULT_KEY },
    });
    return output.trim().split('\n').at(-1) ?? '';
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    const reason = stderr.trim().split('\n').at(-1) || (error instanceof Error ? error.message : String(error));
    throw new Error(`${script} failed: ${reason}`);
  }
}

/**
 * The stored row of a chat.
 * @param chatId - Our chat id.
 */
function storedChat(chatId: number): StoredChat {
  return JSON.parse(runSupportScript('e2e/third-party-live-chat/support/read-third-party-live-chat.ts', String(chatId))) as StoredChat;
}

/** The Bearer header for the seeded token. */
function auth() {
  return { authorization: `Bearer ${fixtures.token}` };
}

/**
 * Start a chat as {@link CALLER}.
 * @param request - Playwright's request fixture.
 * @param idempotencyKey - The tap's key.
 * @param message - The first message.
 */
async function startChat(request: APIRequestContext, idempotencyKey: string, message: string) {
  const started = await request.post('/api/v1/third-party-live-chats', { headers: auth(), data: { caller: CALLER, idempotencyKey, message } });

  expect(started.status()).toBe(201);

  return (await started.json()).chat as { chatId: number; state: string; cursor: number | null };
}

/**
 * Deliver Zendesk webhook events for this workspace's source.
 * @param request - Playwright's request fixture.
 * @param secret - What to send as X-API-Key.
 * @param events - The events.
 */
async function deliver(request: APIRequestContext, secret: string, events: unknown[]) {
  return request.post(`/api/webhooks/live-chat/${fixtures.orgId}/zendesk`, {
    headers: { 'x-api-key': secret, 'content-type': 'application/json' },
    data: { app: { id: 'app_e2e0002' }, webhook: { id: 'wh_e2e', version: 'v2' }, events },
  });
}

/**
 * A rep's reply from Agent Workspace on a chat's conversation.
 * @param chatId - Our chat id, which names the scripted conversation.
 * @param id - Zendesk's message id.
 * @param text - What the rep wrote.
 */
function repReply(chatId: number, id: string, text: string) {
  return {
    id: `evt_${id}`,
    type: 'conversation:message',
    payload: {
      conversation: { id: `scripted-conversation-${chatId}` },
      message: { id, received: new Date().toISOString(), author: { type: 'business', displayName: 'Sam' }, source: { type: 'zd:agentWorkspace' }, content: { type: 'text', text } },
    },
  };
}

/**
 * One MCP `tools/call` over HTTP with the seeded token, its text content parsed as JSON.
 * @param request - Playwright's request fixture.
 * @param name - The MCP tool.
 * @param args - Its arguments.
 */
async function callTool<Answer = TapAnswer>(request: APIRequestContext, name: string, args: Record<string, unknown>): Promise<Answer> {
  const response = await request.post('/api/mcp', {
    // Streamable HTTP requires the client to accept both.
    headers: { ...auth(), accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });

  expect(response.status()).toBe(200);

  const body = await response.json();

  expect(body.result?.isError === true, body.result?.content?.[0]?.text ?? JSON.stringify(body.error)).toBe(false);

  return JSON.parse(body.result.content[0].text) as Answer;
}

/**
 * Read a chat as {@link CALLER}.
 * @param request - Playwright's request fixture.
 * @param chatId - Our chat id.
 */
async function poll(request: APIRequestContext, chatId: number) {
  const read = await request.get(`/api/v1/third-party-live-chats/${chatId}?callerId=${CALLER.id}`, { headers: auth() });

  expect(read.status()).toBe(200);

  return (await read.json()).chat as { state: string; endedReason: string | null; messages: Array<{ direction: string; body: string; status: string; authorName: string | null }> };
}

test('a chat starts, takes the rep\'s webhook reply on the next poll, sends a message, and ends closed on the desk', async ({ request }) => {
  const chat = await startChat(request, 'tap-1', 'My tee time did not save');

  expect(chat.state).toBe('waiting');

  const refused = await deliver(request, 'not-the-secret', [repReply(chat.chatId, 'zd_rep_forged', 'Forged')]);
  const accepted = await deliver(request, WEBHOOK_SECRET, [repReply(chat.chatId, 'zd_rep_1', 'Hi Robin, I can help')]);

  expect([refused.status(), accepted.status()]).toEqual([401, 200]);
  expect(await accepted.json()).toEqual({ ok: true, events: 1, applied: 1 });

  const polled = await poll(request, chat.chatId);

  expect(polled.state).toBe('connected');
  expect(polled.messages.map(m => [m.direction, m.body])).toEqual([['user', 'My tee time did not save'], ['rep', 'Hi Robin, I can help']]);

  const sent = await request.post(`/api/v1/third-party-live-chats/${chat.chatId}/messages`, { headers: auth(), data: { callerId: CALLER.id, text: 'Thanks!' } });

  expect(sent.status()).toBe(201);

  const ended = await request.post(`/api/v1/third-party-live-chats/${chat.chatId}/end`, { headers: auth(), data: { callerId: CALLER.id } });

  expect((await ended.json()).chat).toMatchObject({ state: 'ended', endedReason: 'user' });
  expect(storedChat(chat.chatId)).toMatchObject({
    state: 'ended',
    endedReason: 'user',
    provider: 'zendesk',
    providerConversationId: `scripted-conversation-${chat.chatId}`,
    firstRepReplyAt: expect.any(String),
    providerCloseOutcome: 'closed',
    messages: [{ direction: 'user', status: 'sent' }, { direction: 'rep', status: 'received' }, { direction: 'user', status: 'sent' }],
  });
});

test('a rep ending the session ends the chat, and the app sees it on its next poll; Vocion\'s own release coming back changes nothing', async ({ request }) => {
  const chat = await startChat(request, 'tap-2', 'Where is my order?');
  const conversation = { id: `scripted-conversation-${chat.chatId}` };

  const echo = await deliver(request, WEBHOOK_SECRET, [{ type: 'switchboard:releaseControl', payload: { conversation, metadata: { vocionChatId: String(chat.chatId) }, source: { type: 'api' } } }]);

  expect(await echo.json()).toEqual({ ok: true, events: 1, applied: 0 });
  expect((await poll(request, chat.chatId)).state).toBe('waiting');

  const closed = await deliver(request, WEBHOOK_SECRET, [{ type: 'switchboard:releaseControl', payload: { conversation, metadata: { '__zendesk.reason': 'AGENT_END_SESSION' }, source: { type: 'zd:agentWorkspace' } } }]);

  expect(await closed.json()).toEqual({ ok: true, events: 1, applied: 1 });
  expect(await poll(request, chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep' });
  expect(storedChat(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep', providerCloseOutcome: 'closed' });
});

test('a solved ticket reported to the desk-rules webhook ends the chat its tag names, only with the secret', async ({ request }) => {
  const chat = await startChat(request, 'tap-3', 'Can I move my lesson?');
  const solved = { ticketId: '1001', tags: `vocion_live_chat vocion_chat_${chat.chatId}` };
  const address = `/api/webhooks/live-chat/${fixtures.orgId}/zendesk/desk-rules`;

  const refused = await request.post(address, { headers: { 'x-api-key': 'not-the-secret' }, data: solved });
  const accepted = await request.post(address, { headers: { 'x-api-key': WEBHOOK_SECRET }, data: solved });

  expect([refused.status(), accepted.status()]).toEqual([401, 200]);
  expect(await accepted.json()).toEqual({ ok: true, events: 1, applied: 1 });
  expect(await poll(request, chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep' });
  // The close is left to the third-party live chat sweep (it may or may not have run yet), so it is not asserted here.
  expect(storedChat(chat.chatId)).toMatchObject({ state: 'ended', endedReason: 'rep', messages: [{ direction: 'user', status: 'sent' }] });
});

test('a start with no first message is refused and opens nothing', async ({ request }) => {
  const started = await request.post('/api/v1/third-party-live-chats', { headers: auth(), data: { caller: CALLER, idempotencyKey: 'tap-4' } });

  expect(started.status()).toBe(400);
  expect((await started.json()).error.code).toBe('VALIDATION_FAILED');
});

test('the agent puts up Chat with a rep, a tap opens the tapping person\'s chat with their latest message, and the rep\'s named reply reaches the app over the third-party live chat API', async ({ request }) => {
  const first = await callTool<AskAnswer>(request, 'ask_workspace', { agent_slug: 'support-lead', message: 'My booking for Saturday did not save', end_user_cards: true });
  const latestMessage = 'Can I talk to someone about it?';
  const asked = await callTool<AskAnswer>(request, 'ask_workspace', { conversation_id: first.conversationId, message: latestMessage, end_user_cards: true });

  // The card comes back to the app to show, with nothing for the agent to have written into it.
  expect(asked.cards?.map(c => [c.label, c.actionId, c.input])).toEqual([['Chat with a rep', 'third_party_live_chat.start', {}]]);

  const card = { conversationId: asked.conversationId, cardId: asked.cards![0]!.id, latestMessage };
  const tap = await callTool(request, 'run_workspace_card', { conversation_id: card.conversationId, card_id: card.cardId, caller: CALLER });

  expect(tap).toMatchObject({ actionId: 'third_party_live_chat.start', status: 'done', outcome: 'created' });
  expect(tap.result).toEqual({ chatId: expect.any(Number), state: 'waiting', created: true, receipt: { text: 'Live chat opened' } });

  const chatId = tap.result!.chatId as number;
  // An app that keeps no chat id finds it again by the person and the conversation they tapped in; anyone else finds nothing there.
  const found = await request.get(`/api/v1/third-party-live-chats?callerId=${CALLER.id}&conversationId=${card.conversationId}`, { headers: auth() });
  const stranger = await request.get(`/api/v1/third-party-live-chats?callerId=golfer-e2e-2&conversationId=${card.conversationId}`, { headers: auth() });

  expect(((await found.json()).chats as Array<{ chatId: number; state: string }>).map(c => [c.chatId, c.state])).toEqual([[chatId, 'waiting']]);
  expect((await stranger.json()).chats).toEqual([]);
  expect((await poll(request, chatId)).messages.map(m => [m.direction, m.body, m.status])).toEqual([['user', card.latestMessage, 'sent']]);

  // One card, one run: a second tap hands back the same run with no result, so the app keeps the chat id from the first.
  const again = await callTool(request, 'run_workspace_card', { conversation_id: card.conversationId, card_id: card.cardId, caller: CALLER });

  expect(again).toMatchObject({ status: 'done', outcome: 'already_decided', result: null });

  await deliver(request, WEBHOOK_SECRET, [repReply(chatId, 'zd_rep_card_1', 'Hi Robin, let me look at Saturday')]);
  const polled = await poll(request, chatId);

  expect(polled.state).toBe('connected');
  // The rep's name comes from the reply's author on the webhook (Zendesk's displayName); the person's own message has none.
  expect(polled.messages.map(m => [m.direction, m.body, m.authorName])).toEqual([['user', card.latestMessage, null], ['rep', 'Hi Robin, let me look at Saturday', 'Sam']]);

  const ended = await request.post(`/api/v1/third-party-live-chats/${chatId}/end`, { headers: auth(), data: { callerId: CALLER.id } });

  expect((await ended.json()).chat).toMatchObject({ state: 'ended', endedReason: 'user' });
  expect(storedChat(chatId)).toMatchObject({ state: 'ended', endedReason: 'user', providerCloseOutcome: 'closed', messages: [{ direction: 'user', status: 'sent' }, { direction: 'rep', status: 'received' }] });
});

test('a tap in a second conversation, while the first conversation\'s chat is still open, opens a second chat, and each conversation finds only its own', async ({ request }) => {
  const firstAsk = await callTool<AskAnswer>(request, 'ask_workspace', { agent_slug: 'support-lead', message: 'Can I talk to someone about my cart?', end_user_cards: true });
  const secondAsk = await callTool<AskAnswer>(request, 'ask_workspace', { agent_slug: 'support-lead', message: 'Can I talk to someone about a refund?', end_user_cards: true });

  expect(secondAsk.conversationId).not.toBe(firstAsk.conversationId);

  const firstTap = await callTool(request, 'run_workspace_card', { conversation_id: firstAsk.conversationId, card_id: firstAsk.cards![0]!.id, caller: CALLER });
  const secondTap = await callTool(request, 'run_workspace_card', { conversation_id: secondAsk.conversationId, card_id: secondAsk.cards![0]!.id, caller: CALLER });

  expect(firstTap.result).toMatchObject({ state: 'waiting', created: true });
  // The first chat is still waiting, and the second tap opens its own rather than handing that one back.
  expect(secondTap.result).toMatchObject({ state: 'waiting', created: true });

  const firstChatId = firstTap.result!.chatId as number;
  const secondChatId = secondTap.result!.chatId as number;

  expect(secondChatId).not.toBe(firstChatId);

  const inFirst = await request.get(`/api/v1/third-party-live-chats?callerId=${CALLER.id}&conversationId=${firstAsk.conversationId}`, { headers: auth() });
  const inSecond = await request.get(`/api/v1/third-party-live-chats?callerId=${CALLER.id}&conversationId=${secondAsk.conversationId}`, { headers: auth() });

  expect(((await inFirst.json()).chats as Array<{ chatId: number }>).map(c => c.chatId)).toEqual([firstChatId]);
  expect(((await inSecond.json()).chats as Array<{ chatId: number }>).map(c => c.chatId)).toEqual([secondChatId]);
  expect((await poll(request, firstChatId)).messages.map(m => m.body)).toEqual(['Can I talk to someone about my cart?']);
  expect((await poll(request, secondChatId)).messages.map(m => m.body)).toEqual(['Can I talk to someone about a refund?']);
  expect(storedChat(firstChatId)).toMatchObject({ state: 'waiting', conversationId: firstAsk.conversationId });
  expect(storedChat(secondChatId)).toMatchObject({ state: 'waiting', conversationId: secondAsk.conversationId });

  for (const chatId of [firstChatId, secondChatId]) {
    await request.post(`/api/v1/third-party-live-chats/${chatId}/end`, { headers: auth(), data: { callerId: CALLER.id } });
  }
});
