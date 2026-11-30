/**
 * `app_store.set_rollout` and the rules under it: a change a store would
 * refuse is refused with a sentence before anything is queued, every change
 * waits for a person, the run records where the rollout stood, and Undo
 * reverses a pause or a resume but says plainly that a larger share or a
 * completed rollout cannot be taken back.
 */
import type { AppRelease, RolloutChange } from '@/libs/appStores/releases';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { describe, expect, it, vi } from 'vitest';
import { rolloutRefusal } from '@/libs/appStores/releases';

const state = vi.hoisted(() => ({ provider: null as AppStoreProvider | null }));
vi.mock('@/services/appStores/provider', () => ({
  appStoreProviderFor: async () => state.provider,
  releaseById: async (provider: AppStoreProvider, id: string) => {
    const found = (await provider.releases()).find(r => r.id === id);
    if (!found) {
      throw new Error(`${provider.vendor} has no release ${id} for ${provider.app.identifier}. Read app_releases for the ids.`);
    }
    return found;
  },
}));

const { appStoreSetRolloutAction } = await import('./app-store-set-rollout');

const ctx = { orgId: 'org_northwind' };

function release(store: 'app-store' | 'google-play', rollout: AppRelease['rollout']): AppRelease {
  return store === 'app-store'
    ? { id: 'v-14', version: '1.4.0', builds: ['52'], state: 'rolling_out', storeState: 'READY_FOR_DISTRIBUTION', track: null, rollout, releaseNotes: [], createdAt: null }
    : { id: 'production:1.4.0', version: '1.4.0', builds: ['52'], state: 'rolling_out', storeState: 'inProgress', track: 'production', rollout, releaseNotes: [], createdAt: null };
}

describe('what a rollout change may do', () => {
  const appleActive = release('app-store', { state: 'active', fraction: null, day: 3, handle: 'pr-14' });
  const playAt20 = release('google-play', { state: 'active', fraction: 0.2, day: null, handle: 'production' });

  it.each<[string, 'app-store' | 'google-play', AppRelease, RolloutChange, string | null]>([
    ['pauses a running phased release', 'app-store', appleActive, { to: 'pause' }, null],
    ['has no share on the App Store', 'app-store', appleActive, { to: 'share', fraction: 0.5 }, 'The App Store rolls a phased release out by day over seven days; there is no share to set. Pause, resume or complete it.'],
    ['widens a Play rollout', 'google-play', playAt20, { to: 'share', fraction: 0.5 }, null],
    ['will not narrow a Play rollout', 'google-play', playAt20, { to: 'share', fraction: 0.1 }, 'Google Play cannot roll a release back to a smaller share (1.4.0 is at 20%). Halt it instead.'],
    ['needs a share between 0 and 1', 'google-play', playAt20, { to: 'share', fraction: 1 }, 'A share is a fraction between 0 and 1 (0.2 for 20% of users); to roll out to everyone, complete it.'],
    ['will not resume what is running', 'google-play', playAt20, { to: 'resume' }, '1.4.0\'s rollout is already running.'],
    ['will not touch a finished release', 'google-play', release('google-play', null), { to: 'pause' }, '1.4.0 is not rolling out (inProgress), so it has no rollout to change.'],
    ['waits for a scheduled phased release to start', 'app-store', release('app-store', { state: 'scheduled', fraction: null, day: null, handle: 'pr-14' }), { to: 'pause' }, '1.4.0 has not been released yet, so its phased release has not started.'],
  ])('%s', (_name, store, r, change, expected) => {
    expect(rolloutRefusal(store, r, change)).toBe(expected);
  });
});

function fakeStore(store: 'app-store' | 'google-play', start: AppRelease['rollout']) {
  let current = release(store, start);
  const changes: RolloutChange[] = [];
  const provider = {
    store,
    vendor: store === 'app-store' ? 'App Store' : 'Google Play',
    source: { id: 1, slug: store === 'app-store' ? 'northwind-ios' : 'northwind-android' },
    app: { store, appId: '1', identifier: 'com.northwind.field', name: 'Northwind Field' },
    releases: async () => [current],
    rolloutRefusal: (r: AppRelease, change: RolloutChange) => rolloutRefusal(store, r, change),
    setRollout: async (_r: AppRelease, change: RolloutChange) => {
      changes.push(change);
      const r = current.rollout!;
      current = { ...current, rollout: { ...r, state: change.to === 'pause' ? (store === 'app-store' ? 'paused' : 'halted') : change.to === 'complete' ? 'complete' : 'active', fraction: change.fraction ?? r.fraction } };
      return current;
    },
  } as unknown as AppStoreProvider;
  return { provider, changes };
}

describe('app_store.set_rollout', () => {
  it('always waits for a person, and only for agents holding an app store', () => {
    expect(appStoreSetRolloutAction.approvalRequired).toBe(true);
    expect(appStoreSetRolloutAction.sourceKinds).toEqual(['app-store-connect', 'google-play']);
  });

  it('refuses before queuing a change the store would refuse', async () => {
    state.provider = fakeStore('google-play', { state: 'active', fraction: 0.2, day: null, handle: 'production' }).provider;

    await expect(appStoreSetRolloutAction.precheck!(ctx, { release: 'production:1.4.0', change: 'share', fraction: 0.1 })).resolves.toMatch(/cannot roll a release back to a smaller share/);
    await expect(appStoreSetRolloutAction.precheck!(ctx, { release: 'production:9.9.9', change: 'pause' })).resolves.toMatch(/no release production:9\.9\.9/);
  });

  it('says on the card where the rollout stands, where it goes, and that completing is final', async () => {
    state.provider = fakeStore('google-play', { state: 'active', fraction: 0.2, day: null, handle: 'production' }).provider;
    const card = await appStoreSetRolloutAction.reviewCard!(ctx, { release: 'production:1.4.0', change: 'complete', reason: 'crash-free users steady at 99.6% for 3 days' });

    expect(card.title).toBe('Complete the rollout of 1.4.0 on production');
    expect(card.badges).toContainEqual({ label: 'Cannot be taken back', tone: 'warn' });
    expect(card.fields).toEqual([
      { label: 'App', value: 'Northwind Field' },
      { label: 'Release', value: '1.4.0 on production' },
      { label: 'Now', value: 'active at 20% of users' },
      { label: 'After', value: 'Every user, now' },
      { label: 'Because', value: 'crash-free users steady at 99.6% for 3 days' },
    ]);
  });

  it('halts a Play rollout and resumes it on Undo', async () => {
    const store = fakeStore('google-play', { state: 'active', fraction: 0.2, day: null, handle: 'production' });
    state.provider = store.provider;
    const input = { release: 'production:1.4.0', change: 'pause' as const };
    const result = await appStoreSetRolloutAction.execute(ctx, input) as Record<string, unknown>;

    expect(result).toMatchObject({ from: { state: 'active', fraction: 0.2 }, to: { state: 'halted', fraction: 0.2 }, line: 'Google Play: 1.4.0 active at 20% of users → halted at 20% of users.' });
    await expect(appStoreSetRolloutAction.undo!(ctx, input, result)).resolves.toMatchObject({ restored: true });
    expect(store.changes.map(c => c.to)).toEqual(['pause', 'resume']);
  });

  it('says that a completed rollout cannot be undone, and changes nothing', async () => {
    const store = fakeStore('app-store', { state: 'active', fraction: null, day: 3, handle: 'pr-14' });
    state.provider = store.provider;
    const input = { release: 'v-14', change: 'complete' as const };
    const result = await appStoreSetRolloutAction.execute(ctx, input) as Record<string, unknown>;

    await expect(appStoreSetRolloutAction.undo!(ctx, input, result)).resolves.toEqual({ restored: false, note: 'A completed rollout cannot be taken back. To stop what users get, release a fixed version.' });
    expect(store.changes.map(c => c.to)).toEqual(['complete']);
  });
});
