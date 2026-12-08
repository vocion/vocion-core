/**
 * Zendesk as a live chat provider: the Sunshine Conversations calls in
 * `libs/zendesk/conversations.ts` behind the interface in `./types.ts`.
 *
 * A start finds or makes the Conversations API user, opens a personal
 * conversation, and passes control to Agent Workspace before anything is
 * posted, so Zendesk's default responder (or a Zendesk AI agent) never answers:
 * only a human rep in Agent Workspace does. A rep reply is a business message
 * from Agent Workspace (`isRepReply`); the rep closing the chat arrives as
 * `switchboard:releaseControl`. Zendesk has no "rep assigned" event (the
 * switchboard guide says passing control only "makes a ticket eligible for
 * assignment"), so a chat counts as connected from the first rep reply.
 *
 * Zendesk has no bulk close: `releaseControl` takes one conversation per call,
 * so this provider leaves `closeMany` out and the sweep runs closes in
 * parallel. Five at a time per source is the default until the spike on a real
 * account measures where Zendesk starts answering 429.
 *
 * The credential is the workspace's one `zendesk` credential, which also holds
 * the Help Center token; live chat reads its four Conversations fields
 * (`conversationsAppId`, `conversationsKeyId`, `conversationsKeySecret`,
 * `conversationsWebhookSecret`, declared in `libs/platforms/registry.ts`).
 */
import type {
  LiveChatCloseFailure,
  LiveChatCloseRequest,
  LiveChatConnection,
  LiveChatFailure,
  LiveChatHttpDeps,
  LiveChatPerson,
  LiveChatProvider,
  LiveChatRetryPolicy,
  LiveChatStartProgress,
  LiveChatWebhookEvent,
} from './types';
import type { ConversationsCredentials, ConversationsDeps, RateLimitTally } from '@/libs/zendesk/conversations';
import {
  AGENT_WORKSPACE_SWITCHBOARD,
  conversationsCredentialsFrom,
  ConversationsError,
  createConversation,
  DEFAULT_CONVERSATIONS_RETRY,
  findOrCreateUser,
  isRepReply,
  messageFrom,
  passControl,
  postUserMessage,
  releaseControl,
  worstCaseCallMs,
} from '@/libs/zendesk/conversations';
import { MOST_PATIENT_LIVE_CHAT_RETRY } from './settings';
import { webhookSecretsMatch } from './webhookSecret';

/** The most Zendesk calls a start makes: create the user (and read it back on a 409), the conversation, then pass control. */
const START_CALLS = 4;
/** Closes at once per source until the spike measures Zendesk's limit (AG-3688). */
const ZENDESK_CLOSE_CONCURRENCY = 5;

/** One source's Zendesk calls, with its key, retry policy and network. */
class ZendeskLiveChatConnection implements LiveChatConnection {
  private readonly credentials: ConversationsCredentials;
  private readonly retry: LiveChatRetryPolicy;
  private readonly deps: ConversationsDeps;
  private readonly rateLimits: RateLimitTally = { answered: 0 };

  constructor(credentials: ConversationsCredentials, retry: LiveChatRetryPolicy, deps: LiveChatHttpDeps) {
    this.credentials = credentials;
    this.retry = retry;
    this.deps = { ...deps, rateLimits: this.rateLimits };
  }

  /** Every 429 Zendesk has answered this connection's calls with, retried ones included. */
  rateLimitedAnswers(): number {
    return this.rateLimits.answered;
  }

  /**
   * User, conversation, then control to Agent Workspace, reporting each id as
   * Zendesk gives it.
   * @param input - Our chat id and the end user.
   * @param input.chatId - Shown to the rep as conversation metadata.
   * @param input.person - The end user.
   * @param progress - Told each id as it is made.
   */
  async start(input: { chatId: string; person: LiveChatPerson }, progress: LiveChatStartProgress): Promise<void> {
    const user = await findOrCreateUser(this.credentials, { externalId: input.person.externalId, givenName: input.person.name, email: input.person.email }, this.deps, this.retry);
    await progress.userCreated(user.id);
    const metadata = { vocionChatId: input.chatId };
    const conversation = await createConversation(this.credentials, user.id, metadata, this.deps, this.retry);
    await progress.conversationCreated(conversation.id);
    await passControl(this.credentials, conversation.id, AGENT_WORKSPACE_SWITCHBOARD, metadata, this.deps, this.retry);
  }

  /**
   * Post the end user's message as them.
   * @param input - The conversation, the user and the text.
   * @param input.conversationId - The conversation.
   * @param input.userId - The Conversations API user, which every Zendesk chat has once started.
   * @param input.text - The message.
   */
  async sendUserMessage(input: { conversationId: string; userId: string | null; text: string }): Promise<{ id: string }> {
    if (!input.userId) {
      throw new ConversationsError('This chat has no Conversations API user, so a message cannot be posted as them.', null);
    }
    return postUserMessage(this.credentials, input.conversationId, input.userId, input.text, this.deps, this.retry);
  }

  /**
   * Take the conversation away from Agent Workspace.
   * @param request - The conversation and why our chat ended.
   */
  async close(request: LiveChatCloseRequest): Promise<void> {
    await releaseControl(this.credentials, request.conversationId, { vocionChatId: request.chatId, endedReason: request.reason }, this.deps, this.retry);
  }
}

/**
 * The connection for one source, or why its credential cannot carry a chat.
 * @param credential - The decrypted `zendesk` credential document.
 * @param retry - The source's retry policy.
 * @param deps - The network, injected in tests.
 */
function connectZendesk(credential: Record<string, unknown> | undefined, retry: LiveChatRetryPolicy, deps: LiveChatHttpDeps): { ok: true; connection: LiveChatConnection } | { ok: false; message: string } {
  const parsed = conversationsCredentialsFrom(credential);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, connection: new ZendeskLiveChatConnection(parsed.credentials, retry, deps) };
}

/**
 * Whether a delivery carries the webhook secret Zendesk shows when the webhook
 * is made, which it sends as `X-API-Key` (developer.zendesk.com/api-reference/conversations/, Webhooks).
 * @param credential - The decrypted `zendesk` credential document.
 * @param headers - The delivery's headers.
 */
function zendeskWebhookSecretMatches(credential: Record<string, unknown> | undefined, headers: Headers): boolean {
  return webhookSecretsMatch(credential?.conversationsWebhookSecret, headers.get('x-api-key'));
}

/**
 * The events in a Conversations API webhook delivery, `{ events: [...] }`,
 * that change a chat: a rep's reply and the conversation being let go.
 * Everything else, including the end user's own messages echoed back, is left
 * out. No maximum event count is documented, so every event is read.
 * @param body - The parsed delivery.
 */
function zendeskWebhookEvents(body: unknown): { events: LiveChatWebhookEvent[]; received: number } {
  const raw = (body as { events?: unknown } | null)?.events;
  const all = Array.isArray(raw) ? raw : [];
  const events: LiveChatWebhookEvent[] = [];
  for (const item of all) {
    const event = zendeskEventFrom(item);
    if (event) {
      events.push(event);
    }
  }
  return { events, received: all.length };
}

/**
 * One webhook event as a live chat event, or null when it changes no chat.
 * @param item - One entry of `events`.
 */
function zendeskEventFrom(item: unknown): LiveChatWebhookEvent | null {
  const { type, payload } = (item ?? {}) as { type?: unknown; payload?: Record<string, unknown> };
  const conversationId = (payload?.conversation as { id?: unknown } | undefined)?.id;
  if (typeof conversationId !== 'string') {
    return null;
  }
  if (type === 'conversation:message') {
    const message = messageFrom(payload?.message);
    if (!message || !isRepReply(message) || message.text === null) {
      return null;
    }
    return { type: 'rep_replied', conversationId, message: { id: message.id, text: message.text, receivedAt: message.received } };
  }
  if (type === 'switchboard:releaseControl') {
    return { type: 'rep_closed', conversationId };
  }
  return null;
}

/**
 * Sort what a Zendesk call threw. Only `ConversationsError` is Zendesk's;
 * anything else (a bug, a database error) is worth another try and is
 * described by the caller.
 * @param err - What was thrown.
 */
function zendeskFailureOf(err: unknown): LiveChatFailure {
  if (!(err instanceof ConversationsError)) {
    return { close: 'try_again', refused: false, mayHaveSent: false, logDetail: null };
  }
  const status = err.status;
  return {
    close: zendeskCloseFailure(status),
    // A 4xx Zendesk would repeat. A timeout (408), a rate limit and a 2xx whose body could not be read are worth another try.
    refused: status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429,
    mayHaveSent: err.mayHaveSent,
    logDetail: err.message,
  };
}

/**
 * What a failed `releaseControl` means. No answer, a refused key (401, 403), a
 * 429 or a 5xx would fail the same way for every chat on the source this run.
 * A 404 means the conversation is gone, and a 2xx whose body could not be read
 * means Zendesk did it. A 4xx Zendesk would repeat (any but 401, 403, 404, 408
 * and 429) is refused, rather than tried every ten minutes for seven days.
 * @param status - Zendesk's HTTP status, or null when no answer came back.
 */
function zendeskCloseFailure(status: number | null): LiveChatCloseFailure {
  if (status === null || status === 401 || status === 403 || status === 429 || status >= 500) {
    return 'source_failing';
  }
  if (status === 404) {
    return 'already_gone';
  }
  if (status >= 200 && status < 300) {
    return 'closed';
  }
  if (status >= 400 && status < 500 && status !== 408) {
    return 'refused';
  }
  return 'try_again';
}

export const zendeskLiveChatProvider: LiveChatProvider = {
  kind: 'zendesk',
  defaultConcurrency: ZENDESK_CLOSE_CONCURRENCY,
  defaultRetry: DEFAULT_CONVERSATIONS_RETRY,
  maxPerBulkClose: 1,
  longestStartMs: START_CALLS * worstCaseCallMs(MOST_PATIENT_LIVE_CHAT_RETRY),
  connect: connectZendesk,
  webhookSecretMatches: zendeskWebhookSecretMatches,
  webhookEvents: zendeskWebhookEvents,
  failureOf: zendeskFailureOf,
};
