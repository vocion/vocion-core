/**
 * Zendesk as a third-party live chat provider: the Sunshine Conversations calls in
 * `libs/zendesk/conversations.ts` behind the interface in `./types.ts`.
 *
 * What the AG-3688 spike on a real account (9 and 10 Dec 2026) settled, and
 * what breaks if it is "simplified" back:
 *
 * - A START POSTS THE FIRST MESSAGE, THEN PASSES CONTROL. Agent Workspace lets
 *   go of an empty conversation the moment it gets it (`__zendesk.reason:
 *   empty_history_on_passcontrol`, 237 ms later), and Vocion would read that
 *   as the rep closing the chat. The pass also tags the ticket Agent Workspace
 *   opens (`vocion_live_chat vocion_chat_<chat id>`, plus the source's
 *   `thirdPartyLiveChat.environmentTag` when set), which is how a ticket
 *   solved by a rep finds its chat ({@link zendeskDeskRuleEvents}).
 * - ONLY A RELEASE FROM AGENT WORKSPACE IS A REP CLOSE. A rep's End session is
 *   a `switchboard:releaseControl` with `source.type: zd:agentWorkspace` and
 *   `__zendesk.reason: AGENT_END_SESSION`. Vocion's own `releaseControl` comes
 *   back with `source.type: api` and is ignored ({@link isRepRelease}).
 * - SOLVE IS NOT END SESSION. A solved ticket leaves Agent Workspace holding
 *   the conversation and sends no release, so the chat would stay open. A
 *   Zendesk Support trigger on Solved posts to the desk-rules webhook instead.
 * - A RELEASED CONVERSATION OPENS A NEW TICKET ON THE NEXT CUSTOMER MESSAGE,
 *   which the end user never sees answered. So every message is sent only
 *   after Agent Workspace is read as still holding the conversation
 *   ({@link ZendeskThirdPartyLiveChatConnection.stillWithReps}).
 *
 * A rep reply is a business message from Agent Workspace (`isRepReply`).
 * Zendesk has no "rep assigned" event (the switchboard guide says passing
 * control only "makes a ticket eligible for assignment"), so a chat counts as
 * connected from the first rep reply. The rep's composer only offers a reply
 * that reaches the conversation when their Chat entitlement is on
 * (`docs/guides/zendesk.md`, "Third-party live chat with a rep").
 *
 * Zendesk has no bulk close: `releaseControl` takes one conversation per call,
 * so this provider leaves `closeMany` out and the sweep runs closes in
 * parallel ({@link ZENDESK_CLOSE_CONCURRENCY}).
 *
 * The credential is the workspace's one `zendesk` credential, which also holds
 * the Help Center token; third-party live chat reads its four Conversations fields
 * (`conversationsAppId`, `conversationsKeyId`, `conversationsKeySecret`,
 * `conversationsWebhookSecret`, declared in `libs/platforms/registry.ts`).
 */
import type {
  ThirdPartyLiveChatCloseFailure,
  ThirdPartyLiveChatCloseRequest,
  ThirdPartyLiveChatConnection,
  ThirdPartyLiveChatFailure,
  ThirdPartyLiveChatHttpDeps,
  ThirdPartyLiveChatPerson,
  ThirdPartyLiveChatProvider,
  ThirdPartyLiveChatRetryPolicy,
  ThirdPartyLiveChatStartProgress,
  ThirdPartyLiveChatWebhookEvent,
} from './types';
import type { ConversationsCredentials, ConversationsDeps, RateLimitTally } from '@/libs/zendesk/conversations';
import {
  activeSwitchboardIntegrationName,
  AGENT_WORKSPACE_INTEGRATION_NAME,
  AGENT_WORKSPACE_SWITCHBOARD,
  conversationsCredentialsFrom,
  ConversationsError,
  createConversation,
  DEFAULT_CONVERSATIONS_RETRY,
  findOrCreateUser,
  isRepReply,
  messageFrom,
  passControl,
  postBusinessMessage,
  postUserMessage,
  releaseControl,
  sleepFor,
  SWITCHBOARD_TOO_MANY_ACTIONS,
  TICKET_TAGS_METADATA_KEY,
  worstCaseCallMs,
} from '@/libs/zendesk/conversations';
import { MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY } from './settings';
import { webhookSecretsMatch } from './webhookSecret';

/** The most Zendesk calls a start makes: create the user (and read it back on a 409), the conversation, the first message, then pass control. */
const START_CALLS = 5;

/** The most Zendesk calls one message makes: read who holds the conversation (twice when the first says no rep does), then post. */
const SEND_CALLS = 3;

/**
 * Closes at once per source (a source's YAML may set `thirdPartyLiveChat.concurrency`).
 *
 * Measured in the AG-3688 spike (10 Dec 2026, `releaseControl` from a laptop):
 * runs of 1, 5, 10 and 25 at once across different conversations, 165 calls in
 * all, got no 429, p95 under 300 ms at every level. Zendesk's limit that did show is per conversation: "A
 * maximum of 10 switchboard actions in the span of 60 seconds is allowed per
 * conversation" (429 `switchboard_too_many_actions`, no `Retry-After`). Vocion
 * makes 2 switchboard actions per chat, a `passControl` at start and a
 * `releaseControl` at close (6 at most with the default 3 tries, 10 with the
 * YAML's most patient 5, if every one were sent again after a dropped connection;
 * a `switchboard_too_many_actions` 429 without `Retry-After` is not sent again),
 * and every chat opens its own new conversation, so it cannot pass that limit.
 * That is why there is no per-conversation limiter here; a feature that hands
 * the same conversation off again (reconnecting to a rep, a transfer between
 * teams) would need one. A 429 `switchboard_too_many_actions` is not retried inside the
 * call (it has no `Retry-After` and the window is 60 seconds, so a retry a second
 * later cannot succeed): it is reported at once, and only that chat's close waits
 * for the sweep's next try ({@link zendeskCloseFailure}).
 *
 * In the same spike Zendesk did not retry a webhook delivery Vocion answered
 * with a 500 (none in about 16 minutes), so a lost delivery stays lost: a rep
 * reply it carried is missed, and a lost release ends the chat at the person's
 * next message ({@link ZendeskThirdPartyLiveChatConnection.stillWithReps}) or its timeout.
 */
const ZENDESK_CLOSE_CONCURRENCY = 5;

/**
 * How long {@link ZendeskThirdPartyLiveChatConnection.stillWithReps} waits before reading
 * a conversation a second time when the first read said no rep holds it. A
 * "no" ends the chat, so one read alone is not trusted with it: the second
 * guards against a read taken while a switchboard change is still landing.
 * Whether Zendesk ever answers that way was not checked in the AG-3688 spike.
 * The closest case is a message just after a start (one is refused until the
 * start, and so `passControl`, has answered): the spike's one timed start saw
 * `zd-agentWorkspace` active at +709 ms, before the start answered at +823 ms.
 * One run proves no more than that, so a read right after a start that says
 * "no" for over a second would still end the chat as `rep`
 * (`docs/design/third-party-live-chat.md`, "Not verified yet").
 * Costs a second only on that path.
 */
const RELEASE_RECHECK_MS = 1_000;

/** The tag on every ticket a third-party live chat opens, which the Solved trigger matches. */
export const THIRD_PARTY_LIVE_CHAT_TICKET_TAG = 'vocion_live_chat';
/** The tag that names one chat on its ticket: this, then the chat id. */
export const CHAT_TICKET_TAG_PREFIX = 'vocion_chat_';
/** Agent Workspace's reason for letting go of a conversation with no messages, which no rep did. */
const EMPTY_HISTORY_RELEASE = 'empty_history_on_passcontrol';

/** One source's Zendesk calls, with its key, retry policy and network. */
class ZendeskThirdPartyLiveChatConnection implements ThirdPartyLiveChatConnection {
  private readonly credentials: ConversationsCredentials;
  private readonly retry: ThirdPartyLiveChatRetryPolicy;
  private readonly deps: ConversationsDeps;
  private readonly rateLimits: RateLimitTally = { answered: 0 };

  constructor(credentials: ConversationsCredentials, retry: ThirdPartyLiveChatRetryPolicy, deps: ThirdPartyLiveChatHttpDeps) {
    this.credentials = credentials;
    this.retry = retry;
    this.deps = { ...deps, rateLimits: this.rateLimits };
  }

  /** Every 429 Zendesk has answered this connection's calls with, retried ones included. */
  rateLimitedAnswers(): number {
    return this.rateLimits.answered;
  }

  /**
   * User, conversation, the end user's first message, then control to Agent
   * Workspace with the ticket's tags, reporting each id as Zendesk gives it.
   * The message goes first because Agent Workspace lets go of an empty
   * conversation at once. Until the pass, Zendesk's default responder holds
   * the conversation; anything it writes is not a rep reply (`isRepReply`), so
   * it never reaches the end user.
   * @param input - Our chat id, the end user and their first message.
   * @param input.chatId - Shown to the rep as conversation metadata, and tagged on the ticket.
   * @param input.person - The end user.
   * @param input.firstMessage - Posted as them before the pass.
   * @param input.environmentTag - Tagged on the ticket too, when the source sets one.
   * @param progress - Told each id as it is made.
   */
  async start(input: { chatId: string; person: ThirdPartyLiveChatPerson; firstMessage: string; environmentTag: string | null }, progress: ThirdPartyLiveChatStartProgress): Promise<void> {
    const user = await findOrCreateUser(this.credentials, { externalId: input.person.externalId, givenName: input.person.name, email: input.person.email }, this.deps, this.retry);
    await progress.userCreated(user.id);
    const metadata = { vocionChatId: input.chatId };
    const conversation = await createConversation(this.credentials, user.id, metadata, this.deps, this.retry);
    await progress.conversationCreated(conversation.id);
    const posted = await postUserMessage(this.credentials, conversation.id, user.id, input.firstMessage, this.deps, this.retry);
    await progress.firstMessagePosted(posted.id);
    const handoff = { ...metadata, [TICKET_TAGS_METADATA_KEY]: ticketTagsFor(input.chatId, input.environmentTag) };
    await passControl(this.credentials, conversation.id, AGENT_WORKSPACE_SWITCHBOARD, handoff, this.deps, this.retry);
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
   * Whether Agent Workspace still holds the conversation, read from Zendesk.
   * A rep's End session hands it back, and the next customer message would
   * then open a new ticket (AG-3688 spike, ticket opened 3 s after a message
   * posted just after End session). A conversation Zendesk no longer has (a
   * 404) is not with the reps. Any other "not held" is read once more,
   * {@link RELEASE_RECHECK_MS} later, before it counts, because it ends the
   * chat.
   * @param input - The conversation.
   * @param input.conversationId - The conversation.
   */
  async stillWithReps(input: { conversationId: string }): Promise<boolean> {
    const first = await this.holder(input.conversationId);
    if (first === 'agent_workspace' || first === 'gone') {
      return first === 'agent_workspace';
    }
    await (this.deps.sleep ?? sleepFor)(RELEASE_RECHECK_MS);
    return (await this.holder(input.conversationId)) === 'agent_workspace';
  }

  /**
   * Who holds the conversation, as {@link stillWithReps} needs it.
   * @param conversationId - The conversation.
   */
  private async holder(conversationId: string): Promise<'agent_workspace' | 'someone_else' | 'gone'> {
    try {
      const name = await activeSwitchboardIntegrationName(this.credentials, conversationId, this.deps, this.retry);
      return name === AGENT_WORKSPACE_INTEGRATION_NAME ? 'agent_workspace' : 'someone_else';
    } catch (err) {
      if (err instanceof ConversationsError && err.status === 404) {
        return 'gone';
      }
      throw err;
    }
  }

  /**
   * A note to the rep in the conversation, signed "Vocion".
   * @param input - The conversation and the note.
   * @param input.conversationId - The conversation.
   * @param input.text - The note.
   */
  async tellRep(input: { conversationId: string; text: string }): Promise<void> {
    await postBusinessMessage(this.credentials, input.conversationId, input.text, this.deps, this.retry);
  }

  /**
   * Take the conversation away from Agent Workspace.
   * @param request - The conversation and why our chat ended.
   */
  async close(request: ThirdPartyLiveChatCloseRequest): Promise<void> {
    await releaseControl(this.credentials, request.conversationId, { vocionChatId: request.chatId, endedReason: request.reason }, this.deps, this.retry);
  }
}

/**
 * The tags the ticket for a chat carries: one every third-party live chat ticket has, for
 * the Solved trigger's condition, one naming the chat, which the trigger sends
 * back, and the install's environment tag when the source sets one, which
 * that install's trigger also requires (chat numbers repeat across installs
 * sharing one Zendesk account). Space-separated, the way Zendesk's tags field
 * takes them.
 * @param chatId - Our chat id.
 * @param environmentTag - The source's `thirdPartyLiveChat.environmentTag`, or null.
 */
export function ticketTagsFor(chatId: string, environmentTag: string | null): string {
  const tags = [THIRD_PARTY_LIVE_CHAT_TICKET_TAG, `${CHAT_TICKET_TAG_PREFIX}${chatId}`];
  if (environmentTag) {
    tags.push(environmentTag);
  }
  return tags.join(' ');
}

/**
 * The connection for one source, or why its credential cannot carry a chat.
 * @param credential - The decrypted `zendesk` credential document.
 * @param retry - The source's retry policy.
 * @param deps - The network, injected in tests.
 */
function connectZendesk(credential: Record<string, unknown> | undefined, retry: ThirdPartyLiveChatRetryPolicy, deps: ThirdPartyLiveChatHttpDeps): { ok: true; connection: ThirdPartyLiveChatConnection } | { ok: false; message: string } {
  const parsed = conversationsCredentialsFrom(credential);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, connection: new ZendeskThirdPartyLiveChatConnection(parsed.credentials, retry, deps) };
}

/**
 * Whether a delivery carries the webhook secret Zendesk shows when the
 * Conversations webhook is made, which it sends as `X-API-Key`
 * (developer.zendesk.com/api-reference/conversations/, Webhooks). The Support
 * webhook a Solved trigger calls carries the same secret: an admin sets its
 * authentication to API key, header name `X-API-Key`, and pastes the secret as
 * its value (Zendesk's Webhooks API, `authentication` type `api_key` with
 * `data: { name, value }` and `add_position: header`,
 * developer.zendesk.com/api-reference/webhooks/webhooks-api/webhooks/).
 * @param credential - The decrypted `zendesk` credential document.
 * @param headers - The delivery's headers.
 */
function zendeskWebhookSecretMatches(credential: Record<string, unknown> | undefined, headers: Headers): boolean {
  return webhookSecretsMatch(credential?.conversationsWebhookSecret, headers.get('x-api-key'));
}

/**
 * The events in a Conversations API webhook delivery, `{ events: [...] }`,
 * that change a chat: a rep's reply and the rep letting the conversation go.
 * Everything else, including the end user's own messages echoed back, is left
 * out. No maximum event count is documented, so every event is read.
 * @param body - The parsed delivery.
 */
function zendeskWebhookEvents(body: unknown): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
  const raw = (body as { events?: unknown } | null)?.events;
  const all = Array.isArray(raw) ? raw : [];
  const events: ThirdPartyLiveChatWebhookEvent[] = [];
  for (const item of all) {
    const event = zendeskEventFrom(item);
    if (event) {
      events.push(event);
    }
  }
  return { events, received: all.length };
}

/**
 * One webhook event as a third-party live chat event, or null when it changes no chat.
 * @param item - One entry of `events`.
 */
function zendeskEventFrom(item: unknown): ThirdPartyLiveChatWebhookEvent | null {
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
    return { type: 'rep_replied', conversationId, message: { id: message.id, text: message.text, receivedAt: message.received, authorName: message.authorName } };
  }
  if (type === 'switchboard:releaseControl') {
    return isRepRelease(payload) ? { type: 'rep_closed', conversationId } : null;
  }
  return null;
}

/**
 * Whether a `switchboard:releaseControl` is the rep's side letting the
 * conversation go: sent by Agent Workspace (`payload.source.type`, where the
 * Switchboard guide's example puts it), and not Agent Workspace refusing a
 * conversation with no messages, which no rep did. Vocion's own
 * `releaseControl` echoes back with `source.type: api` and is left out, and so
 * is a release that does not say where it came from. Seen from a rep so far:
 * `__zendesk.reason: AGENT_END_SESSION` (End session). The metadata keys are
 * flat, dots included.
 * @param payload - The event's payload.
 */
function isRepRelease(payload: Record<string, unknown> | undefined): boolean {
  const source = payload?.source as { type?: unknown } | undefined;
  if (source?.type !== AGENT_WORKSPACE_SWITCHBOARD) {
    return false;
  }
  const metadata = payload?.metadata as Record<string, unknown> | undefined;
  return metadata?.['__zendesk.reason'] !== EMPTY_HISTORY_RELEASE;
}

/**
 * The chats named in a Zendesk Support trigger's webhook body. The trigger
 * (ticket status changed to Solved, tag `vocion_live_chat`) sends
 * `{ "ticketId": "{{ticket.id}}", "tags": "{{ticket.tags}}" }`. Zendesk's
 * placeholder reference says only that `{{ticket.tags}}` is every tag on the
 * ticket, not how they are joined, so the text is split on spaces and commas
 * (a tag holds neither), and a list is read too; each `vocion_chat_<id>` tag
 * among them names a chat the rep resolved. Anything else in the body is ignored, and a body with
 * no such tag changes nothing. `received` counts the delivery as one event: it
 * is one ticket.
 *
 * The ticket reply trigger (ticket updated, a public comment by an agent; see
 * `docs/guides/zendesk.md`) sends `{ "event": "ticket_replied", "ticketId": "{{ticket.id}}" }`,
 * which reads as one `ticket_replied` event. Its `event` names it, so the
 * Solved trigger's `ticketId` never reads as a reply.
 * @param body - The parsed delivery.
 */
function zendeskDeskRuleEvents(body: unknown): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
  const events: ThirdPartyLiveChatWebhookEvent[] = [];
  const repliedTicketId = repliedTicketIdOf(body);
  if (repliedTicketId !== null) {
    events.push({ type: 'ticket_replied', ticketId: repliedTicketId });
  }
  const tags = (body as { tags?: unknown } | null)?.tags;
  const words = typeof tags === 'string' ? tags.split(/[\s,]+/) : Array.isArray(tags) ? tags.filter(isText) : [];
  const seen = new Set<number>();
  for (const word of words) {
    const chatId = chatIdOfTag(word);
    if (chatId !== null && !seen.has(chatId)) {
      seen.add(chatId);
      events.push({ type: 'rep_resolved', chatId });
    }
  }
  return { events, received: body && typeof body === 'object' ? 1 : 0 };
}

/**
 * The ticket id a ticket reply delivery names, or null when the body is not
 * one (no `event: "ticket_replied"`, or a `ticketId` that is not a positive
 * whole number). Zendesk fills `{{ticket.id}}` in as text, so digits as text
 * are read as well as a number. Fifteen digits at most keeps the number exact.
 * @param body - The parsed delivery.
 */
function repliedTicketIdOf(body: unknown): number | null {
  const delivery = body as { event?: unknown; ticketId?: unknown } | null;
  if (delivery?.event !== 'ticket_replied') {
    return null;
  }
  const raw = typeof delivery.ticketId === 'number' ? String(delivery.ticketId) : delivery.ticketId;
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw.trim())) {
    return null;
  }
  const ticketId = Number(raw.trim());
  return ticketId > 0 ? ticketId : null;
}

/**
 * The chat id a `vocion_chat_<id>` tag names, or null for any other tag. Ten
 * digits at most, which holds every chat id and keeps the number exact.
 * @param tag - One ticket tag.
 */
function chatIdOfTag(tag: string): number | null {
  const word = tag.trim().toLowerCase();
  if (!word.startsWith(CHAT_TICKET_TAG_PREFIX)) {
    return null;
  }
  const digits = word.slice(CHAT_TICKET_TAG_PREFIX.length);
  return /^\d{1,10}$/.test(digits) ? Number(digits) : null;
}

/**
 * Whether a value is a string.
 * @param value - The value.
 */
function isText(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Sort what a Zendesk call threw. Only `ConversationsError` is Zendesk's;
 * anything else (a bug, a database error) is worth another try and is
 * described by the caller.
 * @param err - What was thrown.
 */
function zendeskFailureOf(err: unknown): ThirdPartyLiveChatFailure {
  if (!(err instanceof ConversationsError)) {
    return { close: 'try_again', refused: false, mayHaveSent: false, logDetail: null };
  }
  const status = err.status;
  return {
    close: zendeskCloseFailure(status, err.code),
    // A 4xx Zendesk would repeat. A timeout (408), a rate limit and a 2xx whose body could not be read are worth another try.
    refused: status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429,
    mayHaveSent: err.mayHaveSent,
    logDetail: err.message,
  };
}

/**
 * What a failed `releaseControl` means. No answer, a refused key (401, 403), a
 * 429 for the account or a 5xx would fail the same way for every chat on the
 * source this run. A 429 `switchboard_too_many_actions` is about one
 * conversation (see {@link ZENDESK_CLOSE_CONCURRENCY}), so only that chat
 * waits for a later sweep. A 404 means the conversation is gone, and a 2xx
 * whose body could not be read means Zendesk did it. A 4xx Zendesk would
 * repeat (any but 401, 403, 404, 408 and 429) is refused, rather than tried
 * every ten minutes for seven days.
 * @param status - Zendesk's HTTP status, or null when no answer came back.
 * @param code - Zendesk's error code, when it gave one.
 */
function zendeskCloseFailure(status: number | null, code: string | null): ThirdPartyLiveChatCloseFailure {
  if (status === 429 && code === SWITCHBOARD_TOO_MANY_ACTIONS) {
    return 'try_again';
  }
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

export const zendeskThirdPartyLiveChatProvider: ThirdPartyLiveChatProvider = {
  kind: 'zendesk',
  defaultConcurrency: ZENDESK_CLOSE_CONCURRENCY,
  defaultRetry: DEFAULT_CONVERSATIONS_RETRY,
  maxPerBulkClose: 1,
  longestStartMs: START_CALLS * worstCaseCallMs(MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY),
  longestSendMs: SEND_CALLS * worstCaseCallMs(MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY) + RELEASE_RECHECK_MS,
  connect: connectZendesk,
  webhookSecretMatches: zendeskWebhookSecretMatches,
  webhookEvents: zendeskWebhookEvents,
  deskRuleEvents: zendeskDeskRuleEvents,
  failureOf: zendeskFailureOf,
};
