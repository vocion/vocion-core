/**
 * The scripted third-party live chat providers: a support desk that plays a written part.
 *
 * Proving third-party live chat end to end against a real desk opens real tickets real reps
 * can see, and the Zendesk client has no base URL to point at a fake. This is
 * the stand-in, the same idea as the scripted connect providers
 * (`libs/connect/scripted.ts`): the SCRIPT says how each provider's start,
 * send and close answer, and everything on our side is real: the API routes,
 * the chat rows, the credential vault, the webhook route and its secret check,
 * the sweep.
 *
 * A scripted provider keeps the real one's kind, settings defaults, webhook
 * secret check and webhook parsing, so a test drives the webhook with the
 * provider's own payload shape. Only its calls out are scripted. The
 * conversation it opens for chat 12 is `scripted-conversation-12`, so a test
 * can name it in a webhook delivery from the chat id alone.
 *
 * On by `VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT=<path to a JSON file>`; refused in production
 * unless `VOCION_ALLOW_SCRIPTED_THIRD_PARTY_LIVE_CHAT=1`, for running a production build
 * (`next start`) locally against a script. No CI job sets either variable.
 * A provider the script does not name refuses every call, so a test can never
 * reach a real desk by forgetting to script one.
 *
 * Script shape (each call defaults to `ok`; the others are `refuse`, as a desk
 * that says no, and `unavailable`, as one that does not answer):
 *   { "providers": { "zendesk": { "start": "ok", "send": "ok", "close": "unavailable" } } }
 * A start's first message answers as `start` does, and a note to the rep as
 * `close` does. A scripted desk always still holds its conversations, so the
 * check before each message passes.
 */
import type {
  ThirdPartyLiveChatCloseRequest,
  ThirdPartyLiveChatConnection,
  ThirdPartyLiveChatFailure,
  ThirdPartyLiveChatPerson,
  ThirdPartyLiveChatProvider,
  ThirdPartyLiveChatRetryPolicy,
  ThirdPartyLiveChatStartProgress,
  ThirdPartyLiveChatWebhookEvent,
} from './types';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { z } from 'zod';

const OutcomeSchema = z.enum(['ok', 'refuse', 'unavailable']).default('ok');
const PartSchema = z.object({ start: OutcomeSchema, send: OutcomeSchema, close: OutcomeSchema }).strict();
const ThirdPartyLiveChatScriptSchema = z.object({ providers: z.record(z.string(), PartSchema) }).strict();

type ScriptedPart = z.infer<typeof PartSchema>;
type ScriptedOutcome = ScriptedPart['start'];

/** A refusal for a provider the script does not name. */
const NOT_SCRIPTED: ScriptedPart = { start: 'refuse', send: 'refuse', close: 'refuse' };

/** What a scripted call throws when its part says it fails. */
export class ScriptedThirdPartyLiveChatError extends Error {
  readonly outcome: Exclude<ScriptedOutcome, 'ok'>;
  constructor(call: string, outcome: Exclude<ScriptedOutcome, 'ok'>) {
    super(`The scripted third-party live chat provider answered ${call} with "${outcome}".`);
    this.name = 'ScriptedThirdPartyLiveChatError';
    this.outcome = outcome;
  }
}

/** One source's scripted calls. */
class ScriptedThirdPartyLiveChatConnection implements ThirdPartyLiveChatConnection {
  private readonly part: ScriptedPart;

  constructor(part: ScriptedPart) {
    this.part = part;
  }

  /**
   * Report a user, a conversation named after the chat and its first message, or fail as scripted.
   * @param input - Our chat id, the end user and the first message.
   * @param input.chatId - Names the conversation.
   * @param input.person - Names the user.
   * @param input.firstMessage - The text, unused.
   * @param input.environmentTag - Unused.
   * @param progress - Told each id.
   */
  async start(input: { chatId: string; person: ThirdPartyLiveChatPerson; firstMessage: string; environmentTag: string | null }, progress: ThirdPartyLiveChatStartProgress): Promise<void> {
    playPart('start', this.part.start);
    await progress.userCreated(`scripted-user-${input.person.externalId}`);
    await progress.conversationCreated(`scripted-conversation-${input.chatId}`);
    await progress.firstMessagePosted(`scripted-message-scripted-conversation-${input.chatId}-first`);
  }

  /**
   * Always true: a scripted desk keeps its conversations with the reps.
   * @param _input - The conversation, unused.
   * @param _input.conversationId - Its id.
   */
  async stillWithReps(_input: { conversationId: string }): Promise<boolean> {
    return true;
  }

  /**
   * Nothing, or a failure as the script's `close` says.
   * @param _input - The conversation and the note, unused.
   * @param _input.conversationId - The conversation.
   * @param _input.text - The note.
   */
  async tellRep(_input: { conversationId: string; text: string }): Promise<void> {
    playPart('tell', this.part.close);
  }

  /**
   * A message id, or a failure as scripted.
   * @param input - The message.
   * @param input.conversationId - The conversation.
   * @param input.userId - The user, unused.
   * @param input.text - The text, unused.
   */
  async sendUserMessage(input: { conversationId: string; userId: string | null; text: string }): Promise<{ id: string }> {
    playPart('send', this.part.send);
    return { id: `scripted-message-${input.conversationId}-${Date.now()}` };
  }

  /**
   * Nothing, or a failure as scripted.
   * @param _request - The conversation, unused.
   */
  async close(_request: ThirdPartyLiveChatCloseRequest): Promise<void> {
    playPart('close', this.part.close);
  }

  /** Always 0: a script has no rate-limited answer. */
  rateLimitedAnswers(): number {
    return 0;
  }
}

/**
 * Throw when the script says this call fails.
 * @param call - The call's name, for the message.
 * @param outcome - What the script says.
 */
function playPart(call: string, outcome: ScriptedOutcome): void {
  if (outcome !== 'ok') {
    throw new ScriptedThirdPartyLiveChatError(call, outcome);
  }
}

/** A real provider with its calls out scripted; everything else is the real provider's. */
class ScriptedThirdPartyLiveChatProvider implements ThirdPartyLiveChatProvider {
  readonly kind: string;
  readonly defaultConcurrency: number;
  readonly defaultRetry: ThirdPartyLiveChatRetryPolicy;
  readonly maxPerBulkClose: number;
  readonly longestStartMs: number;
  readonly longestSendMs: number;
  private readonly real: ThirdPartyLiveChatProvider;
  private readonly part: ScriptedPart;

  constructor(real: ThirdPartyLiveChatProvider, part: ScriptedPart) {
    this.real = real;
    this.part = part;
    this.kind = real.kind;
    this.defaultConcurrency = real.defaultConcurrency;
    this.defaultRetry = real.defaultRetry;
    this.maxPerBulkClose = real.maxPerBulkClose;
    this.longestStartMs = real.longestStartMs;
    this.longestSendMs = real.longestSendMs;
  }

  /** A scripted connection, whatever the credential holds. */
  connect(): { ok: true; connection: ThirdPartyLiveChatConnection } {
    return { ok: true, connection: new ScriptedThirdPartyLiveChatConnection(this.part) };
  }

  /**
   * The real provider's check, so the e2e proves the secret is enforced.
   * @param credential - The decrypted credential document.
   * @param headers - The delivery's headers.
   */
  webhookSecretMatches(credential: Record<string, unknown> | undefined, headers: Headers): boolean {
    return this.real.webhookSecretMatches(credential, headers);
  }

  /**
   * The real provider's parsing, so a test sends the provider's own payload shape.
   * @param body - The parsed delivery.
   */
  webhookEvents(body: unknown): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
    return this.real.webhookEvents(body);
  }

  /**
   * The real provider's desk-rules parsing, or nothing when it has none.
   * @param body - The parsed delivery.
   */
  deskRuleEvents(body: unknown): { events: ThirdPartyLiveChatWebhookEvent[]; received: number } {
    return this.real.deskRuleEvents ? this.real.deskRuleEvents(body) : { events: [], received: 0 };
  }

  /**
   * How a scripted failure reads: a refusal is one the desk would repeat, and
   * no answer stops calls to the source for the rest of a sweep.
   * @param err - What a call threw.
   */
  failureOf(err: unknown): ThirdPartyLiveChatFailure {
    if (!(err instanceof ScriptedThirdPartyLiveChatError)) {
      return this.real.failureOf(err);
    }
    const refused = err.outcome === 'refuse';
    return { close: refused ? 'refused' : 'source_failing', refused, mayHaveSent: false, logDetail: err.message };
  }
}

/**
 * The scripted stand-ins for these providers, or null when no script is set.
 * Throws in production without the allow flag, and when the script is
 * unreadable: a silent fallback here would let a test reach a real desk.
 * @param providers - The real providers.
 */
export function scriptedThirdPartyLiveChatProvidersFromEnv(providers: readonly ThirdPartyLiveChatProvider[]): ThirdPartyLiveChatProvider[] | null {
  const file = process.env.VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT;
  if (!file) {
    return null;
  }
  if (process.env.NODE_ENV === 'production' && process.env.VOCION_ALLOW_SCRIPTED_THIRD_PARTY_LIVE_CHAT !== '1') {
    throw new Error('VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT is refused in production unless VOCION_ALLOW_SCRIPTED_THIRD_PARTY_LIVE_CHAT=1');
  }
  const script = ThirdPartyLiveChatScriptSchema.parse(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  const scripted: ThirdPartyLiveChatProvider[] = [];
  for (const provider of providers) {
    scripted.push(new ScriptedThirdPartyLiveChatProvider(provider, script.providers[provider.kind] ?? NOT_SCRIPTED));
  }
  return scripted;
}
