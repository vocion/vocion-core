/**
 * Which source and provider a third-party live chat runs through, its settings, and the
 * connection made from its credential. A source carries third-party live chat when its
 * connector kind has a provider (`libs/thirdPartyLiveChat/registry.ts`) and its config
 * has a `thirdPartyLiveChat` block (`libs/thirdPartyLiveChat/settings.ts`).
 */
import type { ThirdPartyLiveChatDeps } from './chats';
import type { ResolvedThirdPartyLiveChatSettings } from '@/libs/thirdPartyLiveChat/settings';
import type { ThirdPartyLiveChatConnection, ThirdPartyLiveChatProvider } from '@/libs/thirdPartyLiveChat/types';
import { and, asc, eq, sql } from 'drizzle-orm';
import { connectorKindOf } from '@/libs/connectors/families';
import { db } from '@/libs/DB';
import { thirdPartyLiveChatProviderFor } from '@/libs/thirdPartyLiveChat/registry';
import { thirdPartyLiveChatSettingsFrom } from '@/libs/thirdPartyLiveChat/settings';
import { knowledgeSourceSchema } from '@/models/Schema';
import { ConnectorCredentialError, getCredentialsForSource } from '@/services/SourceCredentialService';

/** A source third-party live chat can run through, with its provider and settings. */
export type ThirdPartyLiveChatSource = {
  orgId: string;
  slug: string;
  provider: ThirdPartyLiveChatProvider;
  settings: ResolvedThirdPartyLiveChatSettings;
};

/** A source with the connection its credential makes, or why it makes none. */
export type ConnectedThirdPartyLiveChatSource = ThirdPartyLiveChatSource & (
  | { connection: ThirdPartyLiveChatConnection; problem: null }
  | { connection: null; problem: string }
);

/**
 * The workspace's source with third-party live chat on: the oldest, when several are, the
 * rule the Help Center tools use too.
 * @param orgId - The workspace.
 */
export async function enabledThirdPartyLiveChatSource(orgId: string): Promise<ThirdPartyLiveChatSource | null> {
  const rows = await db
    .select({ slug: knowledgeSourceSchema.slug, kind: knowledgeSourceSchema.kind, config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), sql`${knowledgeSourceSchema.configJson} ? 'thirdPartyLiveChat'`))
    .orderBy(asc(knowledgeSourceSchema.id));
  for (const row of rows) {
    const provider = thirdPartyLiveChatProviderFor(connectorKindOf(row.kind, row.config));
    if (!provider) {
      continue;
    }
    const settings = thirdPartyLiveChatSettingsFrom(row.config, provider);
    if (settings.enabled) {
      return { orgId, slug: row.slug, provider, settings };
    }
  }
  return null;
}

/**
 * One source by slug, when its kind has a third-party live chat provider. Its settings
 * are read even when third-party live chat is off, because an open chat must still end.
 * @param orgId - The workspace.
 * @param slug - The source.
 */
export async function thirdPartyLiveChatSourceBySlug(orgId: string, slug: string): Promise<ThirdPartyLiveChatSource | null> {
  const [row] = await db
    .select({ kind: knowledgeSourceSchema.kind, config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, slug)))
    .limit(1);
  if (!row) {
    return null;
  }
  const provider = thirdPartyLiveChatProviderFor(connectorKindOf(row.kind, row.config));
  return provider ? { orgId, slug, provider, settings: thirdPartyLiveChatSettingsFrom(row.config, provider) } : null;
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
export async function thirdPartyLiveChatSourceOfChat(chat: { orgId: string; sourceSlug: string; provider: string }): Promise<ThirdPartyLiveChatSource | null> {
  const provider = thirdPartyLiveChatProviderFor(chat.provider);
  if (!provider) {
    return null;
  }
  const [row] = await db
    .select({ config: knowledgeSourceSchema.configJson })
    .from(knowledgeSourceSchema)
    .where(and(eq(knowledgeSourceSchema.orgId, chat.orgId), eq(knowledgeSourceSchema.slug, chat.sourceSlug)))
    .limit(1);
  return { orgId: chat.orgId, slug: chat.sourceSlug, provider, settings: thirdPartyLiveChatSettingsFrom(row?.config ?? {}, provider) };
}

/**
 * The source with its connection, made fresh from its credential: a
 * connection is never kept between uses, so a rotated key is used at once and
 * one workspace's key never serves another.
 * @param source - The source.
 * @param deps - Injected for tests.
 */
export async function connectThirdPartyLiveChatSource(source: ThirdPartyLiveChatSource, deps: ThirdPartyLiveChatDeps): Promise<ConnectedThirdPartyLiveChatSource> {
  const connected = source.provider.connect(await thirdPartyLiveChatCredentialFor(source.orgId, source.slug), source.settings.retry, deps.http ?? {});
  return connected.ok
    ? { ...source, connection: connected.connection, problem: null }
    : { ...source, connection: null, problem: connected.message };
}

/**
 * The source's decrypted credential document, or undefined when it has none usable.
 * @param orgId - The workspace.
 * @param slug - The source.
 */
export async function thirdPartyLiveChatCredentialFor(orgId: string, slug: string): Promise<Record<string, unknown> | undefined> {
  try {
    return await getCredentialsForSource(orgId, slug, 'any') as Record<string, unknown> | undefined;
  } catch (err) {
    if (err instanceof ConnectorCredentialError) {
      return undefined;
    }
    throw err;
  }
}
