/**
 * Which source and provider a live chat runs through, its settings, and the
 * connection made from its credential. A source carries live chat when its
 * connector kind has a provider (`libs/liveChat/registry.ts`) and its config
 * has a `liveChat` block (`libs/liveChat/settings.ts`).
 */
import type { LiveChatDeps } from './chats';
import type { ResolvedLiveChatSettings } from '@/libs/liveChat/settings';
import type { LiveChatConnection, LiveChatProvider } from '@/libs/liveChat/types';
import { and, asc, eq, sql } from 'drizzle-orm';
import { connectorKindOf } from '@/libs/connectors/families';
import { db } from '@/libs/DB';
import { liveChatProviderFor } from '@/libs/liveChat/registry';
import { liveChatSettingsFrom } from '@/libs/liveChat/settings';
import { knowledgeSourceSchema } from '@/models/Schema';
import { ConnectorCredentialError, getCredentialsForSource } from '@/services/SourceCredentialService';

/** A source live chat can run through, with its provider and settings. */
export type LiveChatSource = {
  orgId: string;
  slug: string;
  provider: LiveChatProvider;
  settings: ResolvedLiveChatSettings;
};

/** A source with the connection its credential makes, or why it makes none. */
export type ConnectedLiveChatSource = LiveChatSource & (
  | { connection: LiveChatConnection; problem: null }
  | { connection: null; problem: string }
);

/**
 * The workspace's source with live chat on: the oldest, when several are, the
 * rule the Help Center tools use too.
 * @param orgId - The workspace.
 */
export async function enabledLiveChatSource(orgId: string): Promise<LiveChatSource | null> {
  const rows = await db
    .select({ slug: knowledgeSourceSchema.slug, kind: knowledgeSourceSchema.kind, config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), sql`${knowledgeSourceSchema.configJson} ? 'liveChat'`))
    .orderBy(asc(knowledgeSourceSchema.id));
  for (const row of rows) {
    const provider = liveChatProviderFor(connectorKindOf(row.kind, row.config));
    if (!provider) {
      continue;
    }
    const settings = liveChatSettingsFrom(row.config, provider);
    if (settings.enabled) {
      return { orgId, slug: row.slug, provider, settings };
    }
  }
  return null;
}

/**
 * One source by slug, when its kind has a live chat provider. Its settings
 * are read even when live chat is off, because an open chat must still end.
 * @param orgId - The workspace.
 * @param slug - The source.
 */
export async function liveChatSourceBySlug(orgId: string, slug: string): Promise<LiveChatSource | null> {
  const [row] = await db
    .select({ kind: knowledgeSourceSchema.kind, config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, slug)))
    .limit(1);
  if (!row) {
    return null;
  }
  const provider = liveChatProviderFor(connectorKindOf(row.kind, row.config));
  return provider ? { orgId, slug, provider, settings: liveChatSettingsFrom(row.config, provider) } : null;
}

/**
 * The source a chat was opened through, read with the provider the chat was
 * opened on. A source deleted since, or one whose kind changed, still reads,
 * with default settings and no credential, so its chats can be ended and
 * their closes logged rather than lost.
 * @param chat - The chat.
 * @param chat.orgId - Its workspace.
 * @param chat.sourceSlug - Its source.
 * @param chat.provider - The provider it was opened on.
 */
export async function liveChatSourceOfChat(chat: { orgId: string; sourceSlug: string; provider: string }): Promise<LiveChatSource | null> {
  const provider = liveChatProviderFor(chat.provider);
  if (!provider) {
    return null;
  }
  const [row] = await db
    .select({ config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, chat.orgId), eq(knowledgeSourceSchema.slug, chat.sourceSlug)))
    .limit(1);
  return { orgId: chat.orgId, slug: chat.sourceSlug, provider, settings: liveChatSettingsFrom(row?.config ?? {}, provider) };
}

/**
 * The source with its connection, made fresh from its credential: a
 * connection is never kept between uses, so a rotated key is used at once and
 * one workspace's key never serves another.
 * @param source - The source.
 * @param deps - Injected for tests.
 */
export async function connectLiveChatSource(source: LiveChatSource, deps: LiveChatDeps): Promise<ConnectedLiveChatSource> {
  const connected = source.provider.connect(await liveChatCredentialFor(source.orgId, source.slug), source.settings.retry, deps.http ?? {});
  return connected.ok
    ? { ...source, connection: connected.connection, problem: null }
    : { ...source, connection: null, problem: connected.message };
}

/**
 * The source's decrypted credential document, or undefined when it has none usable.
 * @param orgId - The workspace.
 * @param slug - The source.
 */
export async function liveChatCredentialFor(orgId: string, slug: string): Promise<Record<string, unknown> | undefined> {
  try {
    return await getCredentialsForSource(orgId, slug, 'any') as Record<string, unknown> | undefined;
  } catch (err) {
    if (err instanceof ConnectorCredentialError) {
      return undefined;
    }
    throw err;
  }
}
