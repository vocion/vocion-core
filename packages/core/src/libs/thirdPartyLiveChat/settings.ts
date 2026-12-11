/**
 * The optional `thirdPartyLiveChat` settings any third-party live chat provider's source carries:
 * whether the workspace offers third-party live chat with a human rep through it
 * (`services/thirdPartyLiveChat/`), how long a chat may stay quiet or unanswered, how
 * many closes run at once, and how hard a call is retried.
 *
 *   # the workspace's source file for the zendesk source
 *   name: Zendesk
 *   slug: zendesk
 *   kind: zendesk
 *   config:
 *     thirdPartyLiveChat:
 *       enabled: true
 *       idleMinutes: 20          # optional, default 15
 *       waitingMinutes: 45       # optional, default 60
 *       concurrency: 5           # optional, the provider's default (5 for Zendesk)
 *       environmentTag: vocion_env_dev   # optional, put on every chat's ticket
 *       retry:                   # optional, each field defaults in the provider
 *         maxAttempts: 3
 *         baseDelayMs: 500
 *         maxDelayMs: 4000
 *
 * Off, or absent, means a start is refused. Chats already open when it is
 * turned off still end and are closed on the provider, because ending one must
 * never depend on the switch that opened it.
 *
 * `environmentTag` tells installs apart when two of them (dev and production,
 * say) share one desk account. Each install numbers its chats on its own, so
 * both have a chat 6, and the desk's Solved trigger names a chat only by that
 * number (`vocion_chat_6`). The provider puts this tag on every chat's ticket
 * beside the others, and each install's trigger also requires its own tag, so
 * solving production's chat 6 never ends dev's. Lowercase letters, digits,
 * `_` and `-` only, since the trigger's tag list is split on spaces and commas.
 * Read when a chat starts, so a change applies to chats opened after it.
 *
 * `idleMinutes` and `waitingMinutes` are copied onto each chat when it starts
 * (`third_party_live_chat.idle_minutes`, `third_party_live_chat.waiting_minutes`), so a change applies
 * to chats opened after it, never to ones already open.
 *
 * The bounds are there so a typo cannot hurt anyone: a window under five
 * minutes would end chats while a rep is still typing, an unbounded retry would
 * keep a person staring at a spinner, and more than 25 closes at once per source
 * would be more than the sweep runs across all sources together
 * (`MAX_CLOSES_AT_ONCE` in `services/thirdPartyLiveChat/sweep.ts`).
 */

import type { ThirdPartyLiveChatProvider, ThirdPartyLiveChatRetryPolicy } from './types';
import { z } from 'zod';

/** How long a connected chat with no message either way stays open, when the source does not say. */
export const DEFAULT_THIRD_PARTY_LIVE_CHAT_IDLE_MINUTES = 15;
/** How long a chat no rep has answered stays open, when the source does not say. */
export const DEFAULT_THIRD_PARTY_LIVE_CHAT_WAITING_MINUTES = 60;
/** The shortest `idleMinutes` or `waitingMinutes` a source may set. The sweep's queries lean on it as a lower bound. */
export const MIN_THIRD_PARTY_LIVE_CHAT_MINUTES = 5;
/** The longest `idleMinutes` or `waitingMinutes` a source may set: a day. */
export const MAX_THIRD_PARTY_LIVE_CHAT_MINUTES = 24 * 60;
/** The most closes a source may run at once. */
export const MAX_THIRD_PARTY_LIVE_CHAT_CONCURRENCY = 25;
/** What an `environmentTag` may hold: one desk tag, kept short enough to read in a trigger's conditions. */
export const THIRD_PARTY_LIVE_CHAT_ENVIRONMENT_TAG_PATTERN = /^[a-z0-9_-]{1,50}$/;

/** The most patient retry policy the YAML allows. A provider's longest start is measured under it. */
export const MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY: ThirdPartyLiveChatRetryPolicy = { maxAttempts: 5, baseDelayMs: 10_000, maxDelayMs: 30_000 };

export const thirdPartyLiveChatSettingsSchema = z.object({
  enabled: z.boolean(),
  idleMinutes: z.number().int().min(MIN_THIRD_PARTY_LIVE_CHAT_MINUTES).max(MAX_THIRD_PARTY_LIVE_CHAT_MINUTES).optional(),
  waitingMinutes: z.number().int().min(MIN_THIRD_PARTY_LIVE_CHAT_MINUTES).max(MAX_THIRD_PARTY_LIVE_CHAT_MINUTES).optional(),
  concurrency: z.number().int().min(1).max(MAX_THIRD_PARTY_LIVE_CHAT_CONCURRENCY).optional(),
  environmentTag: z.string().regex(THIRD_PARTY_LIVE_CHAT_ENVIRONMENT_TAG_PATTERN).optional(),
  retry: z.object({
    maxAttempts: z.number().int().min(1).max(MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY.maxAttempts).optional(),
    baseDelayMs: z.number().int().min(50).max(MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY.baseDelayMs).optional(),
    maxDelayMs: z.number().int().min(100).max(MOST_PATIENT_THIRD_PARTY_LIVE_CHAT_RETRY.maxDelayMs).optional(),
  }).strict().optional(),
}).strict();

export type ThirdPartyLiveChatSettings = z.infer<typeof thirdPartyLiveChatSettingsSchema>;

/** The settings a chat runs with, every default filled in. */
export type ResolvedThirdPartyLiveChatSettings = {
  enabled: boolean;
  idleMinutes: number;
  waitingMinutes: number;
  concurrency: number;
  /** The tag naming this install on every chat's ticket, or null when the source sets none. */
  environmentTag: string | null;
  retry: ThirdPartyLiveChatRetryPolicy;
};

/**
 * The source's `thirdPartyLiveChat` settings with defaults filled in, the provider's
 * where the provider has its own. A source with no block, or one that does not
 * parse, reads as off: a broken setting must not open chats nobody configured.
 * @param config - The source's config.
 * @param provider - The provider the source runs on.
 */
export function thirdPartyLiveChatSettingsFrom(config: unknown, provider: Pick<ThirdPartyLiveChatProvider, 'defaultConcurrency' | 'defaultRetry'>): ResolvedThirdPartyLiveChatSettings {
  const raw = (config as { thirdPartyLiveChat?: unknown } | null)?.thirdPartyLiveChat;
  const parsed = thirdPartyLiveChatSettingsSchema.safeParse(raw);
  const settings = parsed.success ? parsed.data : null;
  return {
    enabled: settings?.enabled === true,
    idleMinutes: settings?.idleMinutes ?? DEFAULT_THIRD_PARTY_LIVE_CHAT_IDLE_MINUTES,
    waitingMinutes: settings?.waitingMinutes ?? DEFAULT_THIRD_PARTY_LIVE_CHAT_WAITING_MINUTES,
    concurrency: settings?.concurrency ?? provider.defaultConcurrency,
    environmentTag: settings?.environmentTag ?? null,
    retry: {
      maxAttempts: settings?.retry?.maxAttempts ?? provider.defaultRetry.maxAttempts,
      baseDelayMs: settings?.retry?.baseDelayMs ?? provider.defaultRetry.baseDelayMs,
      maxDelayMs: settings?.retry?.maxDelayMs ?? provider.defaultRetry.maxDelayMs,
    },
  };
}
