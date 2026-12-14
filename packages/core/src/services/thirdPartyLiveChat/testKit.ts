/**
 * What the third-party live chat PGlite tests share: workspaces with a third-party live chat source and
 * its credential, a fake Zendesk that opens chats cleanly, chat rows written
 * straight to the table, and Zendesk-shaped webhook deliveries. Each test file
 * mocks `@/libs/DB` and points `getCredentialsForSource` at
 * {@link credentialFor}. Fixtures are fictional.
 */
import type { ThirdPartyLiveChatDeps } from './chats';
import type { Answer } from '@/libs/zendesk/fakeZendesk';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { FakeZendesk } from '@/libs/zendesk/fakeZendesk';
import { knowledgeSourceSchema, thirdPartyLiveChatMessageSchema, thirdPartyLiveChatSchema } from '@/models/Schema';

export const APP = '/sc/v2/apps/app_0001';
export const USERS = `${APP}/users`;
export const CONVERSATIONS = `${APP}/conversations`;
export const PASS = `${APP}/conversations/conv_1/passControl`;
export const RELEASE = `${APP}/conversations/conv_1/releaseControl`;
export const MESSAGES = `${APP}/conversations/conv_1/messages`;
/** Reading the conversation (`GET`), which the check before each message does. */
export const CONVERSATION = `${APP}/conversations/conv_1`;
export const CALLER = { id: 'golfer-7', name: 'Pat Example', email: 'pat@example.com' };
/** The first message every start in these tests opens with, unless it says otherwise. */
export const FIRST_MESSAGE = 'My cart will not charge';
export const KEY_BAG = {
  subdomain: 'acme',
  clientId: 'oauth-client',
  clientSecret: 'fixture-secret-0009',
  conversationsAppId: 'app_0001',
  conversationsKeyId: 'key_0001',
  conversationsKeySecret: 'fixture-key-secret-0009',
  conversationsWebhookSecret: 'fixture-webhook-secret-0009',
};
export const START = Date.parse('2026-12-07T15:00:00Z');
export const MINUTE = 60_000;

const credentialBags = new Map<string, Record<string, unknown> | undefined>();
let orgCount = 0;

/**
 * The stand-in for `getCredentialsForSource`.
 * @param orgId - The workspace.
 * @param slug - The source.
 */
export async function credentialFor(orgId: string, slug: string): Promise<Record<string, unknown> | undefined> {
  return credentialBags.get(`${orgId}/${slug}`);
}

/**
 * A workspace no other test has used, with one source and its credential.
 * @param options - The source.
 * @param options.kind - Its connector kind; `zendesk` by default.
 * @param options.slug - Its slug; the kind by default.
 * @param options.config - Its config; third-party live chat on by default.
 * @param options.credential - Its credential; Zendesk's key by default, undefined for none.
 */
export async function workspace(options: { kind?: string; slug?: string; config?: Record<string, unknown>; credential?: Record<string, unknown> | undefined } = {}): Promise<string> {
  orgCount += 1;
  const orgId = `org_third_party_live_chat_${orgCount}`;
  await addSource(orgId, options);
  return orgId;
}

/**
 * Another source in a workspace.
 * @param orgId - The workspace.
 * @param options - As {@link workspace}.
 * @param options.kind - Its connector kind.
 * @param options.slug - Its slug.
 * @param options.config - Its config.
 * @param options.credential - Its credential.
 */
export async function addSource(orgId: string, options: { kind?: string; slug?: string; config?: Record<string, unknown>; credential?: Record<string, unknown> | undefined } = {}): Promise<void> {
  const kind = options.kind ?? 'zendesk';
  const slug = options.slug ?? kind;
  await db.insert(knowledgeSourceSchema).values({ orgId, slug, kind, configJson: options.config ?? { thirdPartyLiveChat: { enabled: true } } });
  credentialBags.set(`${orgId}/${slug}`, 'credential' in options ? options.credential : KEY_BAG);
}

/**
 * Change a source's config, as a YAML apply would.
 * @param orgId - The workspace.
 * @param slug - The source.
 * @param config - The new config.
 */
export async function setSourceConfig(orgId: string, slug: string, config: Record<string, unknown>): Promise<void> {
  await db.update(knowledgeSourceSchema).set({ configJson: config }).where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, slug)));
}

/**
 * A fake Zendesk that opens a chat cleanly, with Agent Workspace holding it,
 * with these answers merged over.
 * @param overrides - Answers by path.
 */
export function zendesk(overrides: Record<string, Answer[]> = {}): FakeZendesk {
  return new FakeZendesk({
    [USERS]: [{ status: 201, body: { user: { id: 'user_1', externalId: 'x' } } }],
    [CONVERSATIONS]: [{ status: 201, body: { conversation: { id: 'conv_1' } } }],
    [PASS]: [{ status: 200, body: {} }],
    [MESSAGES]: [{ status: 201, body: { messages: [{ id: 'zd_msg_1' }] } }],
    [CONVERSATION]: [heldBy('zd-agentWorkspace')],
    [RELEASE]: [{ status: 200, body: {} }],
    ...overrides,
  });
}

/**
 * Zendesk's answer to reading conv_1, held by this switchboard integration (null for none).
 * @param integrationName - Like `zd-agentWorkspace`.
 */
export function heldBy(integrationName: string | null): Answer {
  const active = integrationName === null ? null : { id: 'sbi_1', name: integrationName, integrationId: 'int_1', integrationType: integrationName === 'zd-agentWorkspace' ? 'zd:agentWorkspace' : 'zd:answerBot' };
  return { status: 200, body: { conversation: { id: 'conv_1', type: 'personal', activeSwitchboardIntegration: active } } };
}

/**
 * Deps on a fake Zendesk, with a clock the test moves.
 * @param fake - The fake Zendesk.
 * @param clock - The time.
 * @param clock.at - Epoch ms.
 */
export function deps(fake: FakeZendesk, clock: { at: number } = { at: START }): ThirdPartyLiveChatDeps {
  return { http: { fetch: (url, init) => fake.send(url, init), sleep: ms => fake.wait(ms), random: () => 0 }, now: () => new Date(clock.at) };
}

/**
 * The calls a fake Zendesk was sent, as `METHOD /path`, in order.
 * @param fake - The fake Zendesk.
 */
export function order(fake: FakeZendesk): string[] {
  return fake.calls.map(call => `${call.init.method} ${new URL(call.url).pathname}`);
}

/**
 * The release path for a conversation.
 * @param conversationId - The conversation.
 */
export function releasePath(conversationId: string): string {
  return `${APP}/conversations/${conversationId}/releaseControl`;
}

/**
 * A Conversations API webhook delivery.
 * @param events - The events.
 */
export function delivery(...events: unknown[]) {
  return { app: { id: 'app_0001' }, webhook: { id: 'wh_1', version: 'v2' }, events };
}

/**
 * A rep's reply event from Agent Workspace.
 * @param id - Zendesk's message id.
 * @param text - What the rep wrote.
 * @param conversationId - The conversation.
 * @param received - When Zendesk says it got the reply.
 */
export function repReply(id: string, text: string, conversationId = 'conv_1', received = '2026-12-07T15:01:00Z') {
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
 * Agent Workspace letting a conversation go because the rep clicked End
 * session, in the shape the AG-3688 spike captured.
 * @param conversationId - The conversation.
 */
export function releaseEvent(conversationId = 'conv_1') {
  return {
    type: 'switchboard:releaseControl',
    payload: {
      conversation: { id: conversationId },
      metadata: { '__zendesk.reason': 'AGENT_END_SESSION', '__zendesk.concluded_by': 'zen:agent:1001', '__zendesk.ticket_id': '1001' },
      previousActiveSwitchboardIntegration: { name: 'zd-agentWorkspace', integrationType: 'zd:agentWorkspace' },
      source: { type: 'zd:agentWorkspace' },
    },
  };
}

/**
 * Vocion's own `releaseControl` coming back on the webhook, which no rep did.
 * @param conversationId - The conversation.
 */
export function ownReleaseEcho(conversationId = 'conv_1') {
  return { type: 'switchboard:releaseControl', payload: { conversation: { id: conversationId }, metadata: { vocionChatId: '1', endedReason: 'user' }, source: { type: 'api' } } };
}

/**
 * The body a Zendesk Support trigger sends the desk-rules webhook when a
 * ticket is solved.
 * @param tags - The ticket's tags, space-separated as `{{ticket.tags}}` renders them.
 */
export function solvedTicket(tags: string) {
  return { ticketId: '1001', tags };
}

/** The columns a chat row written straight to the table may set. */
type ChatValues = Partial<typeof thirdPartyLiveChatSchema.$inferInsert> & { orgId: string; callerId: string };

/**
 * The values for a chat row: opened on Zendesk an hour before {@link START}, connected, 15 and 60 minute windows, with these over them.
 * @param values - What this chat differs in; `orgId` and `callerId` at least.
 */
export function chatValues(values: ChatValues): typeof thirdPartyLiveChatSchema.$inferInsert {
  return {
    idempotencyKey: 'k1',
    provider: 'zendesk',
    sourceSlug: 'zendesk',
    state: 'connected',
    providerUserId: 'user_1',
    providerConversationId: `conv_${values.callerId}`,
    providerOpenedAt: new Date(START - 60 * MINUTE),
    firstRepReplyAt: values.state === 'waiting' ? null : new Date(START - 59 * MINUTE),
    idleMinutes: 15,
    waitingMinutes: 60,
    createdAt: new Date(START - 60 * MINUTE),
    updatedAt: new Date(START - 60 * MINUTE),
    lastActivityAt: new Date(START - 60 * MINUTE),
    ...values,
  };
}

/**
 * Write chats straight to the table.
 * @param values - One row's values each, as {@link chatValues} fills them.
 */
export async function insertChats(...values: ChatValues[]) {
  return db.insert(thirdPartyLiveChatSchema).values(values.map(chatValues)).returning();
}

/**
 * The stored chat row.
 * @param chatId - Our id.
 */
export async function row(chatId: number) {
  const [chat] = await db.select().from(thirdPartyLiveChatSchema).where(eq(thirdPartyLiveChatSchema.id, chatId));
  return chat!;
}

/**
 * The stored messages of a chat, in id order.
 * @param chatId - Our id.
 */
export async function messagesOf(chatId: number) {
  return db.select().from(thirdPartyLiveChatMessageSchema).where(eq(thirdPartyLiveChatMessageSchema.chatId, chatId)).orderBy(thirdPartyLiveChatMessageSchema.id);
}

/**
 * Leave no chat open, owed a close, or pending, so a sweep in the next test
 * sees only that test's chats. The sweep reads every workspace.
 */
export async function settleEveryChat(): Promise<void> {
  await db.update(thirdPartyLiveChatSchema).set({ state: 'ended', providerClosedAt: new Date(START), providerCloseOutcome: 'closed' }).where(inArray(thirdPartyLiveChatSchema.state, ['waiting', 'connected']));
  await db.update(thirdPartyLiveChatSchema).set({ providerClosedAt: new Date(START), providerCloseOutcome: 'closed' }).where(isNull(thirdPartyLiveChatSchema.providerClosedAt));
  await db.update(thirdPartyLiveChatMessageSchema).set({ status: 'failed' }).where(eq(thirdPartyLiveChatMessageSchema.status, 'pending'));
}
