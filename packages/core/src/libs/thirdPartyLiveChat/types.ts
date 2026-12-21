/**
 * The contract a third-party live chat provider fills, so Vocion can carry a chat between
 * an app's end user and a human rep on any support desk. Zendesk is the first
 * provider (`./zendesk.ts`); the registry (`./registry.ts`) finds one by the
 * connector kind of the source the chat runs through, the same key the source
 * connectors use (`libs/sources/registry.ts`).
 *
 * The split of work, decided for AG-3688 (`docs/design/third-party-live-chat.md`):
 *
 * - Vocion owns the chat: its row, its state, its messages, both timeouts, and
 *   the retries. A provider owns only the calls to its desk and the reading of
 *   its webhook. Nothing in `services/thirdPartyLiveChat/` names a provider.
 * - The sweep never asks a provider about an open chat. Rep replies and a rep
 *   closing the chat arrive by webhook; idle and waiting timeouts are measured
 *   from our own rows. The one outbound call the sweep makes is closing the
 *   conversation, once per ended chat, after a note to the rep when the chat
 *   ended on Vocion's side. The only read of a conversation is the check
 *   before each end-user message (`stillWithReps`).
 * - A provider sorts its own failures (`failureOf`), because only it knows what
 *   its statuses mean. Vocion acts on the sorted answer and never inspects a
 *   provider's error type.
 */

/** How many times to try a call, and how long to wait between tries. */
export type ThirdPartyLiveChatRetryPolicy = {
  /** Tries in all, the first included. 1 means never retry. */
  maxAttempts: number;
  /** The first backoff's ceiling, doubled for each try after it. */
  baseDelayMs: number;
  /** No single wait is longer than this. */
  maxDelayMs: number;
};

/** The network, the wait and the dice a provider's HTTP calls use, injected in tests. */
export type ThirdPartyLiveChatHttpDeps = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  /** A number in [0, 1), for jitter. */
  random?: () => number;
};

/**
 * What a failed close on the provider means for its chat.
 *
 * - `closed`: the provider did it after all (for example a 2xx whose body could not be read).
 * - `already_gone`: the provider no longer has the conversation (a 404), so there is nothing to close.
 * - `refused`: the provider refused in a way it would repeat, so trying again every ten minutes for a week would change nothing.
 * - `try_again`: worth another try on a later sweep. A limit on this one conversation (Zendesk's 429 `switchboard_too_many_actions`) is this: other chats of the source are not held up.
 * - `source_failing`: like `try_again`, and every other call to this source would fail the same way this run (no answer, a 401, 403, a 429 for the account, or a 5xx), so the sweep stops calling it until the next run.
 */
export type ThirdPartyLiveChatCloseFailure = 'closed' | 'already_gone' | 'refused' | 'try_again' | 'source_failing';

/** A provider's reading of anything one of its calls threw. */
export type ThirdPartyLiveChatFailure = {
  /** What it means when the call was a close. */
  close: ThirdPartyLiveChatCloseFailure;
  /** The provider answered and said no, so retrying the same call will not help. A start uses it to pick the sentence it stores. */
  refused: boolean;
  /** The request may have reached the provider and done its work although no answer came back. A message send uses it so a person is never told a message that arrived was not sent. */
  mayHaveSent: boolean;
  /**
   * What a log line may say about it: the provider's own words with secrets
   * blanked out, or null when the error is not the provider's (a database error
   * can carry a person's message in its parameters, so those are described by
   * the caller from their name and code only).
   */
  logDetail: string | null;
};

/** The end user a chat is opened for. */
export type ThirdPartyLiveChatPerson = {
  /** Stable per workspace and person, so a second chat finds the same user on the provider. */
  externalId: string;
  name?: string;
  email?: string;
};

/**
 * Told about each id as soon as the provider hands it out during a start, so
 * a start cut off half way (a crash, a deploy) still leaves the conversation
 * findable, and the sweep can close it.
 */
export type ThirdPartyLiveChatStartProgress = {
  userCreated: (providerUserId: string) => Promise<void>;
  conversationCreated: (providerConversationId: string) => Promise<void>;
  /** The end user's first message is in the conversation, under this provider id. */
  firstMessagePosted: (providerMessageId: string) => Promise<void>;
};

/** One conversation to close, with what the provider may show the rep about why. */
export type ThirdPartyLiveChatCloseRequest = {
  conversationId: string;
  /** Our chat id, as text, for the provider's metadata. */
  chatId: string;
  /** Our `ended_reason`, or the chat's state when it failed before ending. */
  reason: string;
};

/** One request's answer from a bulk close. */
export type ThirdPartyLiveChatBulkCloseResult = { conversationId: string; ok: true } | { conversationId: string; ok: false; error: unknown };

/**
 * A provider's calls, bound to one source's credential and retry policy. Made by
 * {@link ThirdPartyLiveChatProvider.connect} for each use and never cached across
 * workspaces, so one workspace's key is never used for another's chat.
 */
export type ThirdPartyLiveChatConnection = {
  /**
   * Open a chat for reps with the end user's first message in it: whatever the
   * provider needs (a user, a conversation, the message, handing it to its
   * human agents), reporting each id through `progress` as it is made. A chat
   * always opens with a message, because a desk may refuse to hold an empty
   * one (Zendesk's Agent Workspace lets it go at once). The first message is
   * never posted twice, as {@link sendUserMessage}. Resolves only once a
   * message sent next would reach a rep. `environmentTag` (the source's
   * `thirdPartyLiveChat.environmentTag`, or null) names this install on the provider's
   * case, so a desk shared by two installs can tell their chats apart.
   */
  start: (input: { chatId: string; person: ThirdPartyLiveChatPerson; firstMessage: string; environmentTag: string | null }, progress: ThirdPartyLiveChatStartProgress) => Promise<void>;
  /** Post the end user's message. Never retried once it may have left: a rep would read it twice. Resolves with the provider's id for it. */
  sendUserMessage: (input: { conversationId: string; userId: string | null; text: string }) => Promise<{ id: string }>;
  /**
   * Whether the conversation is still with the provider's reps, read just
   * before each end-user message. A message posted after the rep's side let
   * the conversation go can open a new case the end user never sees answered
   * (on Zendesk, a new ticket), so when this is false the message is refused
   * and the chat ends as `rep`. A conversation the provider no longer has is
   * not with the reps. Throws when it cannot tell.
   */
  stillWithReps: (input: { conversationId: string }) => Promise<boolean>;
  /**
   * Post a note the rep reads in the conversation, from the business rather
   * than the end user: why the chat ended on Vocion's side. Sent just before
   * {@link close}, while the rep can still see the conversation. Not retried
   * once it may have left: a rep would read it twice.
   */
  tellRep: (input: { conversationId: string; text: string }) => Promise<void>;
  /** Close one conversation on the provider. Safe to call twice. */
  close: (request: ThirdPartyLiveChatCloseRequest) => Promise<void>;
  /**
   * Close several conversations in one call, when the provider has a bulk
   * endpoint, resolving with one result per request. Leave it out when the
   * provider has none (Zendesk does not): the sweep then calls `close` in
   * parallel, within the concurrency caps.
   */
  closeMany?: (requests: ThirdPartyLiveChatCloseRequest[]) => Promise<ThirdPartyLiveChatBulkCloseResult[]>;
  /**
   * How many times the provider has answered this connection's calls with a
   * 429 (rate limited), the ones retried inside a call included. The sweep
   * adds it up across a run's sources and logs it, so the concurrency caps can
   * be set from real numbers.
   */
  rateLimitedAnswers: () => number;
};

/** A typed event read from a provider's webhook delivery. */
export type ThirdPartyLiveChatWebhookEvent
  /** A human rep wrote in the conversation. Messages from the end user, bots and our own integration are never this. */
  /** `authorName` is the rep's name as the desk shows it, or null when the desk sent none. */
  = | { type: 'rep_replied'; conversationId: string; message: { id: string; text: string; receivedAt: string | null; authorName: string | null } }
  /** The rep's side closed the conversation. Vocion's own close echoing back is never this. */
    | { type: 'rep_closed'; conversationId: string }
  /**
   * The rep resolved the desk's case that carries this chat (a Zendesk ticket
   * set to Solved) while the conversation itself stays open on the desk. The
   * chat ends as `rep`, and Vocion still closes the conversation. Named by our
   * chat id, which the case carries (a Zendesk ticket tag), because the desk's
   * case has no conversation id to read.
   */
    | { type: 'rep_resolved'; chatId: number }
  /**
   * A support person wrote a public reply on a help desk ticket. Not a live
   * chat event: the ticket is one a hand-off opened (`zendesk.create_ticket`),
   * and its replies go into the conversation that opened it
   * (`services/handoff/ticketReplies.ts`). Named by the desk's ticket id only;
   * the reply itself is read from the desk, never from the delivery.
   */
    | { type: 'ticket_replied'; ticketId: number };

/** A third-party live chat provider. Register one in `./registry.ts`. */
export type ThirdPartyLiveChatProvider = {
  /** The connector kind of the sources it runs through, like `zendesk`. */
  kind: string;
  /** Parallel closes per source when the source's YAML does not set `thirdPartyLiveChat.concurrency`. */
  defaultConcurrency: number;
  /** The retry policy when the source's YAML does not set `thirdPartyLiveChat.retry`. */
  defaultRetry: ThirdPartyLiveChatRetryPolicy;
  /** The most requests one `closeMany` call takes; unused when the connection has no `closeMany`. */
  maxPerBulkClose: number;
  /**
   * The longest a start can take under the most patient retry policy the YAML
   * allows. A chat still not opened this long after it was made was cut off
   * mid-start, and the sweep fails it; the value is the same for every source
   * of the provider, so that check stays one statement.
   */
  longestStartMs: number;
  /**
   * The longest sending one message can take under the most patient retry
   * policy the YAML allows, the check before it (`stillWithReps`) included. A
   * message still `pending` this long after it was stored, or after the start
   * that posts a first message, was cut off mid-send, and the sweep fails it.
   */
  longestSendMs: number;
  /**
   * The connection for one source, from its decrypted credential document, or
   * the sentence a workspace admin reads when the credential lacks what live
   * chat needs.
   */
  connect: (credential: Record<string, unknown> | undefined, retry: ThirdPartyLiveChatRetryPolicy, deps: ThirdPartyLiveChatHttpDeps) => { ok: true; connection: ThirdPartyLiveChatConnection } | { ok: false; message: string };
  /** Whether a webhook delivery carries the secret stored on the credential, compared in constant time. A credential with no secret accepts nothing. */
  webhookSecretMatches: (credential: Record<string, unknown> | undefined, headers: Headers) => boolean;
  /** The events in a delivery that change a chat, in order, and how many events it carried in all. */
  webhookEvents: (body: unknown) => { events: ThirdPartyLiveChatWebhookEvent[]; received: number };
  /**
   * The events in a delivery from one of the desk's own business rules (for
   * Zendesk, a Support trigger's webhook when a ticket is solved), posted to
   * `/api/webhooks/live-chat/<workspace>/<source>/desk-rules` with the same
   * secret as {@link webhookEvents}. For a desk whose rep can finish a chat in
   * a way its conversation webhook never reports. Leave it out when that
   * webhook says everything: a delivery to that address then changes nothing.
   */
  deskRuleEvents?: (body: unknown) => { events: ThirdPartyLiveChatWebhookEvent[]; received: number };
  /** Sort anything a call threw. */
  failureOf: (err: unknown) => ThirdPartyLiveChatFailure;
};
