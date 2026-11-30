/**
 * An app store provider for tests: every method answers with nothing, so a
 * test overrides only what it is about, and a method added to
 * `AppStoreProvider` later needs one line here, not one in every test.
 */

import type { AppStoreProvider } from './provider';

/**
 * A provider for a fictional app, with `overrides` laid over quiet defaults.
 * @param store - The store it stands for.
 * @param overrides - The methods and fields the test is about.
 */
export function fakeAppStoreProvider(store: 'app-store' | 'google-play', overrides: Partial<AppStoreProvider> = {}): AppStoreProvider {
  const apple = store === 'app-store';
  return {
    kind: apple ? 'app-store-connect' : 'google-play',
    store,
    vendor: apple ? 'App Store' : 'Google Play',
    source: { id: 1, slug: apple ? 'northwind-ios' : 'northwind-android' },
    app: { store, appId: apple ? '1000000002' : 'com.northwind.field', identifier: 'com.northwind.field', name: 'Northwind Field' },
    replyMaxLength: apple ? 5970 : 350,
    review: async () => null,
    reply: async () => ({ id: null, body: '', updatedAt: null, state: null }),
    releases: async () => [],
    builds: async () => [],
    rolloutRefusal: () => null,
    setRollout: async release => release,
    releaseRefusal: () => null,
    release: async release => release,
    notesMaxLength: apple ? 4000 : 500,
    setReleaseNotes: async () => null,
    stability: async () => ({ issues: [], unread: [], note: null }),
    sales: async () => ({ from: '', to: '', days: [], proceeds: [], inAppUnits: null, ratings: null, unread: [], note: null }),
    ...overrides,
  };
}
