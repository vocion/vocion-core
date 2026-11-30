/**
 * The release, review, notes and TestFlight writes: each refuses what its
 * store would refuse before anything is queued, says on the card what
 * approving does and whether it can be taken back, and Undo does what the
 * store allows, or says why it cannot.
 */
import type { AppRelease } from '@/libs/appStores/releases';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { describe, expect, it, vi } from 'vitest';
import { releaseRefusal, submitRefusal } from '@/libs/appStores/releases';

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

const { appStoreReleaseAction, appStoreSubmitForReviewAction } = await import('./app-store-release');
const { appStoreSetReleaseNotesAction } = await import('./app-store-release-notes');
const { testflightAddBuildAction, testflightInviteAction } = await import('./app-store-testflight');

const ctx = { orgId: 'org_northwind' };

function version(storeState: string, notes: AppRelease['releaseNotes'] = []): AppRelease {
  return { id: 'v-15', version: '1.5.0', builds: ['60'], state: 'other', storeState, track: null, rollout: null, releaseNotes: notes, createdAt: null };
}

function appleStore(release: AppRelease) {
  const calls: string[] = [];
  let notes = release.releaseNotes[0]?.text ?? null;
  const provider = {
    store: 'app-store',
    vendor: 'App Store',
    source: { id: 1, slug: 'northwind-ios' },
    app: { store: 'app-store', appId: '1000000002', identifier: 'com.northwind.field', name: 'Northwind Field' },
    notesMaxLength: 4000,
    releases: async () => [release],
    builds: async () => [{ id: 'b-60', version: '1.5.0', build: '60', uploadedAt: null, state: 'VALID', expired: false, testflight: null, tracks: [] }],
    testGroups: async () => [{ id: 'g-2', name: 'Field pilots', internal: false, publicLink: null }],
    releaseRefusal: (r: AppRelease, target: object) => releaseRefusal('app-store', r, target),
    release: async (r: AppRelease) => {
      calls.push(`release:${r.id}`);
      return { ...r, state: 'live', storeState: 'READY_FOR_DISTRIBUTION' };
    },
    setReleaseNotes: async (_r: AppRelease, language: string, text: string) => {
      calls.push(`notes:${language}:${text}`);
      const before = notes;
      notes = text;
      return before;
    },
    appReview: {
      refusal: submitRefusal,
      submit: async (r: AppRelease) => {
        calls.push(`submit:${r.id}`);
        return 'rs-1';
      },
      cancel: async (id: string) => {
        calls.push(`cancel:${id}`);
      },
    },
    testflight: {
      groupBuild: async (group: string, build: string, add: boolean) => {
        calls.push(`${add ? 'add' : 'remove'}:${build}:${group}`);
      },
      invite: async (group: string, person: { email: string }) => {
        calls.push(`invite:${person.email}:${group}`);
        return { testerId: 't-9', existing: false };
      },
      removeTester: async (group: string, tester: string) => {
        calls.push(`removeTester:${tester}:${group}`);
      },
    },
  } as unknown as AppStoreProvider;
  return { provider, calls };
}

describe('what may be released or submitted', () => {
  it('releases only a version Apple is holding for the developer', () => {
    expect(releaseRefusal('app-store', version('PENDING_DEVELOPER_RELEASE'), {})).toBeNull();
    expect(releaseRefusal('app-store', version('IN_REVIEW'), {})).toBe('1.5.0 is IN_REVIEW: only a version Apple approved and is holding for you (PENDING_DEVELOPER_RELEASE) can be released now.');
    expect(releaseRefusal('app-store', version('PENDING_DEVELOPER_RELEASE'), { toTrack: 'production' })).toMatch(/The App Store has no tracks/);
  });

  it('puts a Play release on another named track', () => {
    const beta: AppRelease = { ...version('completed'), id: 'beta:1.5.0', track: 'beta' };

    expect(releaseRefusal('google-play', beta, { toTrack: 'production', fraction: 0.1 })).toBeNull();
    expect(releaseRefusal('google-play', beta, {})).toBe('Name the track to put 1.5.0 on (to_track), like production.');
    expect(releaseRefusal('google-play', beta, { toTrack: 'beta' })).toMatch(/already on beta/);
  });

  it('submits only a version being prepared or sent back', () => {
    expect(submitRefusal(version('PREPARE_FOR_SUBMISSION'))).toBeNull();
    expect(submitRefusal(version('METADATA_REJECTED'))).toBeNull();
    expect(submitRefusal(version('WAITING_FOR_REVIEW'))).toBe('1.5.0 is WAITING_FOR_REVIEW; only a version being prepared, or one sent back, can be submitted for review.');
  });
});

describe('app_store.release', () => {
  it('waits for a person, refuses what Apple would, and cannot be undone', async () => {
    state.provider = appleStore(version('IN_REVIEW')).provider;

    expect(appStoreReleaseAction.approvalRequired).toBe(true);
    await expect(appStoreReleaseAction.precheck!(ctx, { release: 'v-15' })).resolves.toMatch(/only a version Apple approved/);
    await expect(appStoreReleaseAction.undo!(ctx, { release: 'v-15' }, {})).resolves.toMatchObject({ restored: false });
  });

  it('releases a held version and says where it now stands', async () => {
    const store = appleStore(version('PENDING_DEVELOPER_RELEASE'));
    state.provider = store.provider;
    const card = await appStoreReleaseAction.reviewCard!(ctx, { release: 'v-15' });
    const result = await appStoreReleaseAction.execute(ctx, { release: 'v-15' });

    expect(card.badges).toContainEqual({ label: 'Cannot be taken back', tone: 'warn' });
    expect(store.calls).toEqual(['release:v-15']);
    expect(result).toMatchObject({ released: true, line: 'App Store: released 1.5.0; it is now live.' });
  });
});

describe('app_store.submit_for_review', () => {
  it('is App Store only, submits, and Undo takes the submission back', async () => {
    const store = appleStore(version('PREPARE_FOR_SUBMISSION'));
    state.provider = store.provider;

    expect(appStoreSubmitForReviewAction.sourceKinds).toEqual(['app-store-connect']);

    const result = await appStoreSubmitForReviewAction.execute(ctx, { release: 'v-15' }) as Record<string, unknown>;
    const undone = await appStoreSubmitForReviewAction.undo!(ctx, { release: 'v-15' }, result);

    expect(store.calls).toEqual(['submit:v-15', 'cancel:rs-1']);
    expect(undone).toMatchObject({ restored: true });
  });
});

describe('app_store.set_release_notes', () => {
  it('shows the text it replaces, takes the reviewer\'s edit, and Undo puts the earlier text back', async () => {
    const store = appleStore(version('PREPARE_FOR_SUBMISSION', [{ language: 'en-US', text: 'Bug fixes.' }]));
    state.provider = store.provider;
    const input = { release: 'v-15', language: 'en-US', text: 'Uploads resume on cellular.' };
    const card = await appStoreSetReleaseNotesAction.reviewCard!(ctx, input);

    expect(card.content?.map(c => [c.id, 'body' in c ? c.body : null])).toEqual([['current', 'Bug fixes.'], ['message', 'Uploads resume on cellular.']]);
    expect(appStoreSetReleaseNotesAction.applyContentEdits!(input, [{ id: 'message', body: 'Edited.' }])).toEqual({ ...input, text: 'Edited.' });

    const result = await appStoreSetReleaseNotesAction.execute(ctx, input) as Record<string, unknown>;
    await appStoreSetReleaseNotesAction.undo!(ctx, input, result);

    expect(result.previous).toBe('Bug fixes.');
    expect(store.calls).toEqual(['notes:en-US:Uploads resume on cellular.', 'notes:en-US:Bug fixes.']);
  });

  it('refuses notes longer than the store takes', async () => {
    state.provider = { ...appleStore(version('PREPARE_FOR_SUBMISSION')).provider, vendor: 'Google Play', notesMaxLength: 500 } as AppStoreProvider;

    await expect(appStoreSetReleaseNotesAction.precheck!(ctx, { release: 'v-15', language: 'en-US', text: 'x'.repeat(501) })).resolves.toBe('Google Play takes release notes of at most 500 characters, and these are 501. Shorten them.');
  });
});

describe('TestFlight', () => {
  it('finds a group by its name, adds the build, and Undo takes it out', async () => {
    const store = appleStore(version('READY_FOR_DISTRIBUTION'));
    state.provider = store.provider;
    const input = { build: 'b-60', group: 'field pilots' };

    await expect(testflightAddBuildAction.precheck!(ctx, input)).resolves.toBeUndefined();

    const result = await testflightAddBuildAction.execute(ctx, input) as Record<string, unknown>;
    await testflightAddBuildAction.undo!(ctx, input, result);

    expect(store.calls).toEqual(['add:b-60:g-2', 'remove:b-60:g-2']);
  });

  it('names the groups there are when the one asked for is not one', async () => {
    state.provider = appleStore(version('READY_FOR_DISTRIBUTION')).provider;

    await expect(testflightAddBuildAction.precheck!(ctx, { build: 'b-60', group: 'Staff' })).resolves.toBe('No TestFlight group Staff for com.northwind.field. Groups: Field pilots.');
  });

  it('refuses on a store with no TestFlight', async () => {
    state.provider = { ...appleStore(version('READY_FOR_DISTRIBUTION')).provider, vendor: 'Google Play', testflight: undefined } as AppStoreProvider;

    await expect(testflightInviteAction.precheck!(ctx, { email: 'pilot@northwind.example', group: 'Field pilots' })).resolves.toMatch(/Google Play has no TestFlight/);
  });

  it('invites a tester, and Undo takes them out of the group', async () => {
    const store = appleStore(version('READY_FOR_DISTRIBUTION'));
    state.provider = store.provider;
    const input = { email: 'pilot@northwind.example', first_name: 'Ada', group: 'g-2' };
    const result = await testflightInviteAction.execute(ctx, input) as Record<string, unknown>;
    const undone = await testflightInviteAction.undo!(ctx, input, result);

    expect(store.calls).toEqual(['invite:pilot@northwind.example:g-2', 'removeTester:t-9:g-2']);
    expect(undone).toMatchObject({ restored: true });
  });
});
