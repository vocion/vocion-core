/**
 * The optional `liveChat` settings any live chat provider's source carries:
 * whether the workspace offers live chat with a human rep through it
 * (`services/liveChat/`), how long a chat may stay quiet or unanswered, how
 * many closes run at once, and how hard a call is retried.
 *
 *   # the workspace's source file for the zendesk source
 *   name: Zendesk
 *   slug: zendesk
 *   kind: zendesk
 *   config:
 *     liveChat:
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
 * (`live_chat.idle_minutes`, `live_chat.waiting_minutes`), so a change applies
 * to chats opened after it, never to ones already open.
 *
 * The bounds are there so a typo cannot hurt anyone: a window under five
 * minutes would end chats while a rep is still typing, an unbounded retry would
 * keep a person staring at a spinner, and more than 25 closes at once per source
 * would be more than the sweep runs across all sources together
 * (`MAX_CLOSES_AT_ONCE` in `services/liveChat/sweep.ts`).
 */

import type { LiveChatProvider, LiveChatRetryPolicy } from './types';
import { z } from 'zod';

/** How long a connected chat with no message either way stays open, when the source does not say. */
export const DEFAULT_LIVE_CHAT_IDLE_MINUTES = 15;
/** How long a chat no rep has answered stays open, when the source does not say. */
export const DEFAULT_LIVE_CHAT_WAITING_MINUTES = 60;
/** The shortest `idleMinutes` or `waitingMinutes` a source may set. The sweep's queries lean on it as a lower bound. */
export const MIN_LIVE_CHAT_MINUTES = 5;
/** The longest `idleMinutes` or `waitingMinutes` a source may set: a day. */
export const MAX_LIVE_CHAT_MINUTES = 24 * 60;
/** The most closes a source may run at once. */
export const MAX_LIVE_CHAT_CONCURRENCY = 25;
/** What an `environmentTag` may hold: one desk tag, kept short enough to read in a trigger's conditions. */
export const LIVE_CHAT_ENVIRONMENT_TAG_PATTERN = /^[a-z0-9_-]{1,50}$/;

/** The most patient retry policy the YAML allows. A provider's longest start is measured under it. */
export const MOST_PATIENT_LIVE_CHAT_RETRY: LiveChatRetryPolicy = { maxAttempts: 5, baseDelayMs: 10_000, maxDelayMs: 30_000 };

export const liveChatSettingsSchema = z.object({
  enabled: z.boolean(),
  idleMinutes: z.number().int().min(MIN_LIVE_CHAT_MINUTES).max(MAX_LIVE_CHAT_MINUTES).optional(),
  waitingMinutes: z.number().int().min(MIN_LIVE_CHAT_MINUTES).max(MAX_LIVE_CHAT_MINUTES).optional(),
  concurrency: z.number().int().min(1).max(MAX_LIVE_CHAT_CONCURRENCY).optional(),
  environmentTag: z.string().regex(LIVE_CHAT_ENVIRONMENT_TAG_PATTERN).optional(),
  retry: z.object({
    maxAttempts: z.number().int().min(1).max(MOST_PATIENT_LIVE_CHAT_RETRY.maxAttempts).optional(),
    baseDelayMs: z.number().int().min(50).max(MOST_PATIENT_LIVE_CHAT_RETRY.baseDelayMs).optional(),
    maxDelayMs: z.number().int().min(100).max(MOST_PATIENT_LIVE_CHAT_RETRY.maxDelayMs).optional(),
  }).strict().optional(),
}).strict();

export type LiveChatSettings = z.infer<typeof liveChatSettingsSchema>;

/** The settings a chat runs with, every default filled in. */
export type ResolvedLiveChatSettings = {
  enabled: boolean;
  idleMinutes: number;
  waitingMinutes: number;
  concurrency: number;
  /** The tag naming this install on every chat's ticket, or null when the source sets none. */
  environmentTag: string | null;
  retry: LiveChatRetryPolicy;
};

/**
 * The source's `liveChat` settings with defaults filled in, the provider's
 * where the provider has its own. A source with no block, or one that does not
 * parse, reads as off: a broken setting must not open chats nobody configured.
 * @param config - The source's config.
 * @param provider - The provider the source runs on.
 */
export function liveChatSettingsFrom(config: unknown, provider: Pick<LiveChatProvider, 'defaultConcurrency' | 'defaultRetry'>): ResolvedLiveChatSettings {
  const raw = (config as { liveChat?: unknown } | null)?.liveChat;
  const parsed = liveChatSettingsSchema.safeParse(raw);
  const settings = parsed.success ? parsed.data : null;
  return {
    enabled: settings?.enabled === true,
    idleMinutes: settings?.idleMinutes ?? DEFAULT_LIVE_CHAT_IDLE_MINUTES,
    waitingMinutes: settings?.waitingMinutes ?? DEFAULT_LIVE_CHAT_WAITING_MINUTES,
    concurrency: settings?.concurrency ?? provider.defaultConcurrency,
    environmentTag: settings?.environmentTag ?? null,
    retry: {
      maxAttempts: settings?.retry?.maxAttempts ?? provider.defaultRetry.maxAttempts,
      baseDelayMs: settings?.retry?.baseDelayMs ?? provider.defaultRetry.baseDelayMs,
      maxDelayMs: settings?.retry?.maxDelayMs ?? provider.defaultRetry.maxDelayMs,
    },
  };
}
