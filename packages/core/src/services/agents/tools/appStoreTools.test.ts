/**
 * The app store reads are present only for an agent holding an app store
 * source, answer for each app it holds, and keep one app's failure to its own
 * entry so the other still answers.
 */
import type { RuntimeContext } from '../types';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { describe, expect, it, vi } from 'vitest';
import { fakeAppStoreProvider } from '@/services/appStores/fakeProvider';

const state = vi.hoisted(() => ({ reached: [] as Array<{ slug: string; provider: AppStoreProvider } | { slug: string; error: string }>, asked: null as unknown }));
vi.mock('@/services/appStores/provider', () => ({
  appStoreProvidersFor: async (_orgId: string, opts: unknown) => {
    state.asked = opts;
    return state.reached;
  },
}));

const { appStoreTools } = await import('./appStoreTools');

function ctx(sources: Record<string, string>): RuntimeContext {
  return { orgId: 'org_northwind', connectorSources: Object.keys(sources), sourceKinds: sources, harnessConfig: {} } as unknown as RuntimeContext;
}

function provider(slug: string, store: 'app-store' | 'google-play', releases: () => Promise<unknown[]>): AppStoreProvider {
  return fakeAppStoreProvider(store, { source: { id: 1, slug }, app: { store, appId: '1', identifier: 'com.northwind.field', name: 'Northwind Field' }, releases: releases as AppStoreProvider['releases'] });
}

describe('the app store tools', () => {
  it('are absent for an agent with no app store source', () => {
    expect(appStoreTools(ctx({ hubspot: 'hubspot' }))).toEqual([]);
  });

  it('are app_releases and app_builds for an agent with one', () => {
    expect(appStoreTools(ctx({ 'northwind-ios': 'app-store-connect' })).map(t => t.name)).toEqual(['app_releases', 'app_builds', 'app_stability', 'app_sales']);
  });

  it('answer for each app the agent holds, and keep one app\'s failure to its own entry', async () => {
    state.reached = [
      { slug: 'northwind-ios', provider: provider('northwind-ios', 'app-store', async () => [{ id: 'v-14', state: 'in_review' }]) },
      { slug: 'northwind-android', provider: provider('northwind-android', 'google-play', async () => {
        throw new Error('Google Play would not let this credential read the app\'s tracks (403).');
      }) },
      { slug: 'northwind-old', error: 'The northwind-old source has no App Store Connect credential stored.' },
    ];
    const [releases] = appStoreTools(ctx({ 'northwind-ios': 'app-store-connect', 'northwind-android': 'google-play', 'northwind-old': 'app-store-connect' }));
    const out = JSON.parse(await releases!.invoke({}) as string);

    expect(state.asked).toEqual({ sourceSlug: null, slugs: ['northwind-ios', 'northwind-android', 'northwind-old'] });
    expect(out.ok).toBe(true);
    expect(out.apps).toEqual([
      { source: 'northwind-ios', ok: true, store: 'App Store', app: 'Northwind Field', identifier: 'com.northwind.field', releases: [{ id: 'v-14', state: 'in_review' }] },
      { source: 'northwind-android', ok: false, store: 'Google Play', app: 'Northwind Field', error: 'Google Play would not let this credential read the app\'s tracks (403).' },
      { source: 'northwind-old', ok: false, error: 'The northwind-old source has no App Store Connect credential stored.' },
    ]);
  });
});
