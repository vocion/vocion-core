/**
 * The optional `liveChat` settings on a `zendesk` source: whether the workspace
 * offers live chat with a human rep through Zendesk (`services/liveChat/`), how
 * long a quiet chat stays open, and how hard a Conversations API call is
 * retried.
 *
 *   # the workspace's source file for the zendesk source
 *   name: Zendesk
 *   slug: zendesk
 *   kind: zendesk
 *   config:
 *     liveChat:
 *       enabled: true
 *       idleMinutes: 20          # optional, default 15
 *       retry:                   # optional, each field defaults in code
 *         maxAttempts: 3
 *         baseDelayMs: 500
 *         maxDelayMs: 4000
 *
 * Off, or absent, means a start is refused. Chats already open when it is
 * turned off still end and are let go on the Zendesk side, because ending one
 * must never depend on the switch that opened it.
 *
 * The bounds are there so a typo cannot hurt anyone: an idle window under five
 * minutes would end chats while a rep is still typing, and an unbounded retry
 * would keep a person staring at a spinner.
 */

import type { ConversationsRetryPolicy } from './conversations';
import { z } from 'zod';
import { DEFAULT_CONVERSATIONS_RETRY } from './conversations';

/** How long a chat with no message either way stays open, when the source does not say. */
export const DEFAULT_LIVE_CHAT_IDLE_MINUTES = 15;

export const zendeskLiveChatSettingsSchema = z.object({
  enabled: z.boolean(),
  idleMinutes: z.number().int().min(5).max(24 * 60).optional(),
  retry: z.object({
    maxAttempts: z.number().int().min(1).max(5).optional(),
    baseDelayMs: z.number().int().min(50).max(10_000).optional(),
    maxDelayMs: z.number().int().min(100).max(30_000).optional(),
  }).strict().optional(),
}).strict();

export type ZendeskLiveChatSettings = z.infer<typeof zendeskLiveChatSettingsSchema>;

/** The settings a chat runs with, every default filled in. */
export type ResolvedLiveChatSettings = {
  enabled: boolean;
  idleMinutes: number;
  retry: ConversationsRetryPolicy;
};

/**
 * The source's `liveChat` settings with defaults filled in. A source with no
 * block, or one that does not parse, reads as off: a broken setting must not
 * open chats nobody configured.
 * @param config - The source's config.
 */
export function liveChatSettingsFrom(config: unknown): ResolvedLiveChatSettings {
  const raw = (config as { liveChat?: unknown } | null)?.liveChat;
  const parsed = zendeskLiveChatSettingsSchema.safeParse(raw);
  const settings = parsed.success ? parsed.data : null;
  return {
    enabled: settings?.enabled === true,
    idleMinutes: settings?.idleMinutes ?? DEFAULT_LIVE_CHAT_IDLE_MINUTES,
    retry: {
      maxAttempts: settings?.retry?.maxAttempts ?? DEFAULT_CONVERSATIONS_RETRY.maxAttempts,
      baseDelayMs: settings?.retry?.baseDelayMs ?? DEFAULT_CONVERSATIONS_RETRY.baseDelayMs,
      maxDelayMs: settings?.retry?.maxDelayMs ?? DEFAULT_CONVERSATIONS_RETRY.maxDelayMs,
    },
  };
}
