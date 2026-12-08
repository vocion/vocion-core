/**
 * Registry of live chat providers, keyed by the connector kind of the source a
 * chat runs through (`connectorKindOf` in `libs/connectors/families.ts`). The
 * same shape as the source connector registry (`libs/sources/registry.ts`): a
 * built-in registers here at load, and a plugin or a test may register more.
 *
 * A source whose kind has no provider here cannot carry a live chat: a start
 * skips it and its webhook address refuses every delivery.
 */
import type { LiveChatProvider } from './types';
import { scriptedLiveChatProvidersFromEnv } from './scripted';
import { zendeskLiveChatProvider } from './zendesk';

const registry = new Map<string, LiveChatProvider>();

/**
 * Add a provider, or replace the one registered for its kind.
 * @param provider - The provider.
 */
export function registerLiveChatProvider(provider: LiveChatProvider): void {
  registry.set(provider.kind, provider);
}

/**
 * Remove a provider. Tests use it to take away one they registered.
 * @param kind - The connector kind.
 */
export function unregisterLiveChatProvider(kind: string): void {
  registry.delete(kind);
}

/**
 * The provider for a connector kind, or undefined when that kind has no live chat.
 * @param kind - The connector kind, like `zendesk`.
 */
export function liveChatProviderFor(kind: string): LiveChatProvider | undefined {
  return registry.get(kind);
}

/** Every registered provider. */
export function listLiveChatProviders(): LiveChatProvider[] {
  return Array.from(registry.values());
}

registerLiveChatProvider(zendeskLiveChatProvider);

// End-to-end runs swap every provider's calls out for a scripted stand-in, so
// no test reaches a real desk (`./scripted.ts`). Unset in every real deployment.
for (const scripted of scriptedLiveChatProvidersFromEnv(listLiveChatProviders()) ?? []) {
  registerLiveChatProvider(scripted);
}
