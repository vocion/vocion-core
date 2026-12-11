/**
 * Registry of third-party live chat providers, keyed by the connector kind of the source a
 * chat runs through (`connectorKindOf` in `libs/connectors/families.ts`). The
 * same shape as the source connector registry (`libs/sources/registry.ts`): a
 * built-in registers here at load, and a plugin or a test may register more.
 *
 * A source whose kind has no provider here cannot carry a third-party live chat: a start
 * skips it and its webhook address refuses every delivery.
 */
import type { ThirdPartyLiveChatProvider } from './types';
import { scriptedThirdPartyLiveChatProvidersFromEnv } from './scripted';
import { zendeskThirdPartyLiveChatProvider } from './zendesk';

const registry = new Map<string, ThirdPartyLiveChatProvider>();

/**
 * Add a provider, or replace the one registered for its kind.
 * @param provider - The provider.
 */
export function registerThirdPartyLiveChatProvider(provider: ThirdPartyLiveChatProvider): void {
  registry.set(provider.kind, provider);
}

/**
 * Remove a provider. Tests use it to take away one they registered.
 * @param kind - The connector kind.
 */
export function unregisterThirdPartyLiveChatProvider(kind: string): void {
  registry.delete(kind);
}

/**
 * The provider for a connector kind, or undefined when that kind has no third-party live chat.
 * @param kind - The connector kind, like `zendesk`.
 */
export function thirdPartyLiveChatProviderFor(kind: string): ThirdPartyLiveChatProvider | undefined {
  return registry.get(kind);
}

/** Every registered provider. */
export function listThirdPartyLiveChatProviders(): ThirdPartyLiveChatProvider[] {
  return Array.from(registry.values());
}

registerThirdPartyLiveChatProvider(zendeskThirdPartyLiveChatProvider);

// End-to-end runs swap every provider's calls out for a scripted stand-in, so
// no test reaches a real desk (`./scripted.ts`). Unset in every real deployment.
for (const scripted of scriptedThirdPartyLiveChatProvidersFromEnv(listThirdPartyLiveChatProviders()) ?? []) {
  registerThirdPartyLiveChatProvider(scripted);
}
