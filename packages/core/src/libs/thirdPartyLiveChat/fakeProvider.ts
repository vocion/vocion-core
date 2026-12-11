/**
 * A second third-party live chat provider for tests, so a test can prove nothing in
 * `services/thirdPartyLiveChat/` is wired to Zendesk: the sweep closes this provider's
 * chats and the webhook applies its events through the same interface. It has
 * its own payload shape, its own header and its own failure statuses, and it
 * records every call, how many closes were in flight at once per account and
 * overall, and each close's time on a clock the test reads. Nothing reaches
 * the network.
 *
 * The credential document names the account (`accountId`) and the webhook
 * secret (`signingSecret`). A delivery is `{ items: [{ kind: 'agent_message' |
 * 'agent_closed', thread, messageId?, text?, at?, author? }] }` with the secret in
 * `x-fake-desk-signature`; a desk-rules delivery is `{ resolvedChats: [12] }`.
 * A conversation counts as with the reps until a test puts it in
 * {@link FakeThirdPartyLiveChatProvider.notWithReps}.
 */
import type {
  ThirdPartyLiveChatBulkCloseResult,
  ThirdPartyLiveChatCloseRequest,
  ThirdPartyLiveChatConnection,
  ThirdPartyLiveChatFailure,
  ThirdPartyLiveChatPerson,
  ThirdPartyLiveChatProvider,
  ThirdPartyLiveChatRetryPolicy,
  ThirdPartyLiveChatStartProgress,
  ThirdPartyLiveChatWebhookEvent,
} from './types';
import { webhookSecretsMatch } from './webhookSecret';

/** A failure the fake desk answers with: an HTTP-like status, or null for no answer. */
export class FakeDeskError extends Error {
  readonly status: number | null;
  constructor(status: number | null) {
    super(status === null ? 'The fake desk did not answer.' : `The fake desk answered ${status}.`);
    this.name = 'FakeDeskError';
    this.status = status;
  }
}

/** What the fake does when asked to close one conversation: succeed, or fail with a status (null for no answer). */
export type FakeCloseAnswer = 'ok' | { status: number | null };

/** The fake desk's state, shared by every connection it makes. */
export class FakeThirdPartyLiveChatProvider implements ThirdPartyLiveChatProvider {
  readonly kind: string;
  readonly defaultConcurrency = 5;
  readonly defaultRetry: ThirdPartyLiveChatRetryPolicy = { maxAttempts: 1, baseDelayMs: 50, maxDelayMs: 100 };
  readonly maxPerBulkClose: number;
  readonly longestStartMs = 60_000;
  readonly longestSendMs = 60_000;
  /** Whether connections offer `closeMany`. */
  readonly bulk: boolean;
  /** Every call, in order: `start <chatId>`, `check <conversation>`, `send <conversation>`, `tell <conversation>`, `close <conversation>`, `closeMany <conversation,...>`. */
  readonly calls: string[] = [];
  /** Each start's first message and each note to the rep, in order, as `<conversation>: <text>`. */
  readonly texts: string[] = [];
  /** Conversations the reps no longer hold: `stillWithReps` answers false for them. */
  readonly notWithReps = new Set<string>();
  /** How each conversation's close answers; `ok` when not set. */
  readonly closeAnswers = new Map<string, FakeCloseAnswer>();
  /** How long each close takes on {@link clockMs}. */
  closeDurationMs = 0;
  /** A clock closes move forward, read by the sweep as its wall clock. */
  clockMs = 0;
  /** Real milliseconds each close waits, so calls overlap and concurrency can be measured. */
  closeWaitMs = 0;
  /** Closes in flight now, per account and overall. */
  readonly inFlight = new Map<string, number>();
  inFlightOverall = 0;
  /** The most closes ever in flight at once, per account and overall. */
  readonly mostInFlight = new Map<string, number>();
  mostInFlightOverall = 0;

  constructor(options: { kind?: string; bulk?: boolean; maxPerBulkClose?: number } = {}) {
    this.kind = options.kind ?? 'fake-desk';
    this.bulk = options.bulk ?? false;
    this.maxPerBulkClose = options.maxPerBulkClose ?? 1;
  }

  /**
   * A connection for one account, or why the credential cannot make one.
   * @param credential - `{ accountId, signingSecret }`.
   */
  connect(credential: Record<string, unknown> | undefined): { ok: true; connection: ThirdPartyLiveChatConnection } | { ok: false; message: string } {
    const accountId = credential?.accountId;
    if (typeof accountId !== 'string' || accountId === '') {
      return { ok: false, message: 'The fake desk credential has no account id.' };
    }
    return { ok: true, connection: this.bulk ? new FakeBulkConnection(this, accountId) : new FakeConnection(this, accountId) };
  }

  /**
   * The signing secret, as `x-fake-desk-signature`.
   * @param credential - The credential.
   * @param headers - The delivery's headers.
   */
  webhookSecretMatches(credential: Record<string, unknown> | undefined, headers: Headers): boolean {
    return webhookSecretsMatch(credential?.signingSecret, headers.get('x-fake-desk-signature'));
  }

  /**
   * The fake's own delivery shape, read into third-party live chat events.
   * @param body - `{ items: [...] }`.
   */
  webhookEvents(body: unknown): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
    const raw = (body as { items?: unknown } | null)?.items;
    const items = Array.isArray(raw) ? raw as Array<Record<string, unknown>> : [];
    const events: ThirdPartyLiveChatWebhookEvent[] = [];
    for (const item of items) {
      if (typeof item.thread !== 'string') {
        continue;
      }
      if (item.kind === 'agent_message' && typeof item.messageId === 'string' && typeof item.text === 'string') {
        events.push({ type: 'rep_replied', conversationId: item.thread, message: { id: item.messageId, text: item.text, receivedAt: typeof item.at === 'string' ? item.at : null, authorName: typeof item.author === 'string' ? item.author : null } });
      } else if (item.kind === 'agent_closed') {
        events.push({ type: 'rep_closed', conversationId: item.thread });
      }
    }
    return { events, received: items.length };
  }

  /**
   * The fake's desk-rules shape: `{ resolvedChats: [chat ids] }`.
   * @param body - The parsed delivery.
   */
  deskRuleEvents(body: unknown): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
    const raw = (body as { resolvedChats?: unknown } | null)?.resolvedChats;
    const chatIds = Array.isArray(raw) ? raw : [];
    const events: ThirdPartyLiveChatWebhookEvent[] = [];
    for (const chatId of chatIds) {
      if (Number.isSafeInteger(chatId)) {
        events.push({ type: 'rep_resolved', chatId: chatId as number });
      }
    }
    return { events, received: chatIds.length };
  }

  /**
   * The fake's statuses read the way the sweep needs them: 404 gone, 410 refused for good, 401 and 429 and 5xx and no answer stop the source, anything else is worth another try.
   * @param err - What a call threw.
   */
  failureOf(err: unknown): ThirdPartyLiveChatFailure {
    if (!(err instanceof FakeDeskError)) {
      return { close: 'try_again', refused: false, mayHaveSent: false, logDetail: null };
    }
    const status = err.status;
    let close: ThirdPartyLiveChatFailure['close'] = 'try_again';
    if (status === null || status === 401 || status === 429 || status >= 500) {
      close = 'source_failing';
    } else if (status === 404) {
      close = 'already_gone';
    } else if (status === 410) {
      close = 'refused';
    }
    return { close, refused: status === 410, mayHaveSent: false, logDetail: err.message };
  }

  /**
   * Count a close in, for the in-flight peaks.
   * @param accountId - The account.
   */
  enter(accountId: string): void {
    const now = (this.inFlight.get(accountId) ?? 0) + 1;
    this.inFlight.set(accountId, now);
    this.mostInFlight.set(accountId, Math.max(this.mostInFlight.get(accountId) ?? 0, now));
    this.inFlightOverall += 1;
    this.mostInFlightOverall = Math.max(this.mostInFlightOverall, this.inFlightOverall);
  }

  /**
   * Count a close out.
   * @param accountId - The account.
   */
  leave(accountId: string): void {
    this.inFlight.set(accountId, (this.inFlight.get(accountId) ?? 1) - 1);
    this.inFlightOverall -= 1;
  }

  /** Wait the real time a close takes, and move the fake clock by its duration. */
  async takeCloseTime(): Promise<void> {
    if (this.closeWaitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.closeWaitMs));
    }
    this.clockMs += this.closeDurationMs;
  }

  /**
   * How a conversation's close answers.
   * @param conversationId - The conversation.
   */
  answerFor(conversationId: string): FakeCloseAnswer {
    return this.closeAnswers.get(conversationId) ?? 'ok';
  }
}

/** One account's calls on the fake desk, one close per call. */
class FakeConnection implements ThirdPartyLiveChatConnection {
  protected readonly desk: FakeThirdPartyLiveChatProvider;
  protected readonly accountId: string;
  /** Closes this connection was answered 429 for. */
  protected rateLimited = 0;

  constructor(desk: FakeThirdPartyLiveChatProvider, accountId: string) {
    this.desk = desk;
    this.accountId = accountId;
  }

  /** How many of this connection's closes were answered 429. */
  rateLimitedAnswers(): number {
    return this.rateLimited;
  }

  /**
   * Count a close's answer when it is a 429.
   * @param answer - The answer the desk gave.
   */
  protected countAnswer(answer: FakeCloseAnswer): void {
    if (answer !== 'ok' && answer.status === 429) {
      this.rateLimited += 1;
    }
  }

  /**
   * A user and a conversation named after the chat, with the first message in it.
   * @param input - The chat, the person and the first message.
   * @param input.chatId - Our chat id.
   * @param input.person - The end user.
   * @param input.firstMessage - Kept in {@link FakeThirdPartyLiveChatProvider.texts}.
   * @param input.environmentTag - Unused.
   * @param progress - Told each id.
   */
  async start(input: { chatId: string; person: ThirdPartyLiveChatPerson; firstMessage: string; environmentTag: string | null }, progress: ThirdPartyLiveChatStartProgress): Promise<void> {
    this.desk.calls.push(`start ${input.chatId}`);
    await progress.userCreated(`fake-user-${input.person.externalId}`);
    const conversationId = `fake-thread-${input.chatId}`;
    await progress.conversationCreated(conversationId);
    this.desk.texts.push(`${conversationId}: ${input.firstMessage}`);
    await progress.firstMessagePosted(`fake-first-message-${input.chatId}`);
  }

  /**
   * Whether the test has not taken the conversation from the reps.
   * @param input - The conversation.
   * @param input.conversationId - The conversation.
   */
  async stillWithReps(input: { conversationId: string }): Promise<boolean> {
    this.desk.calls.push(`check ${input.conversationId}`);
    return !this.desk.notWithReps.has(input.conversationId);
  }

  /**
   * Keep the note.
   * @param input - The conversation and the note.
   * @param input.conversationId - The conversation.
   * @param input.text - The note.
   */
  async tellRep(input: { conversationId: string; text: string }): Promise<void> {
    this.desk.calls.push(`tell ${input.conversationId}`);
    this.desk.texts.push(`${input.conversationId}: ${input.text}`);
  }

  /**
   * A message id.
   * @param input - The message.
   * @param input.conversationId - The conversation.
   * @param input.userId - Unused.
   * @param input.text - Unused.
   */
  async sendUserMessage(input: { conversationId: string; userId: string | null; text: string }): Promise<{ id: string }> {
    this.desk.calls.push(`send ${input.conversationId}`);
    return { id: `fake-message-${this.desk.calls.length}` };
  }

  /**
   * Close one conversation, as its answer says.
   * @param request - The conversation.
   */
  async close(request: ThirdPartyLiveChatCloseRequest): Promise<void> {
    this.desk.calls.push(`close ${request.conversationId}`);
    this.desk.enter(this.accountId);
    try {
      await this.desk.takeCloseTime();
      const answer = this.desk.answerFor(request.conversationId);
      this.countAnswer(answer);
      if (answer !== 'ok') {
        throw new FakeDeskError(answer.status);
      }
    } finally {
      this.desk.leave(this.accountId);
    }
  }
}

/** One account's calls on a fake desk that has a bulk close. */
class FakeBulkConnection extends FakeConnection {
  /**
   * Close several conversations in one call, each answering as set.
   * @param requests - The conversations.
   */
  async closeMany(requests: ThirdPartyLiveChatCloseRequest[]): Promise<ThirdPartyLiveChatBulkCloseResult[]> {
    this.desk.calls.push(`closeMany ${requests.map(conversationOf).join(',')}`);
    this.desk.enter(this.accountId);
    try {
      await this.desk.takeCloseTime();
      const results: ThirdPartyLiveChatBulkCloseResult[] = [];
      for (const request of requests) {
        const answer = this.desk.answerFor(request.conversationId);
        this.countAnswer(answer);
        results.push(answer === 'ok' ? { conversationId: request.conversationId, ok: true } : { conversationId: request.conversationId, ok: false, error: new FakeDeskError(answer.status) });
      }
      return results;
    } finally {
      this.desk.leave(this.accountId);
    }
  }
}

/**
 * A close request's conversation.
 * @param request - The request.
 */
function conversationOf(request: ThirdPartyLiveChatCloseRequest): string {
  return request.conversationId;
}
