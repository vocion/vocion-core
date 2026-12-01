/**
 * `app_store.set_rollout` — pause, resume, widen or complete a release's
 * rollout on the App Store or Google Play.
 *
 * The write an agent watching a release most needs: crashes jump after 1.4
 * reached 20% of users, so the rollout stops now, not after the next meeting.
 * On the App Store it is the version's seven-day phased release (pause,
 * resume, complete); on Google Play it is the release on its track (halt,
 * resume, a larger share, complete). Every change is a person's to approve,
 * because it decides what users install. Pause and resume are undone by the
 * other; a larger share and a completed rollout cannot be taken back, and the
 * card says so before approving.
 */

import type { Action, ReviewCard } from './types';
import type { AppRelease, RolloutChange } from '@/libs/appStores/releases';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { z } from 'zod';
import { appHandle } from '@/libs/appStores/apps';
import { FAMILY_KINDS } from '@/libs/connectors/families';

export const APP_STORE_SET_ROLLOUT_ACTION_ID = 'app_store.set_rollout';

const rolloutInput = z.object({
  release: z.string().trim().min(1).max(200).describe('The release\'s id, from app_releases.'),
  change: z.enum(['pause', 'resume', 'complete', 'share']).describe('pause (Google Play: halt), resume, complete (everyone, now; cannot be taken back), or share (Google Play only: a larger share of users).'),
  fraction: z.number().gt(0).lt(1).optional().describe('For share: the new share of users, 0 to 1 (0.5 for half). Play cannot go back to a smaller one.'),
  reason: z.string().max(400).optional().describe('Why, in a sentence a person reads on the card: "crash-free users fell from 99.6% to 97.1% since 1.4 reached 20%".'),
  source: z.string().optional().describe('The app, by its bundle ID or package name (prefixed app-store: or google-play: when both stores use it), when the workspace has more than one app.'),
});

type Input = z.infer<typeof rolloutInput>;

async function providerFor(orgId: string, input: Pick<Input, 'source'>): Promise<AppStoreProvider> {
  const { appStoreProviderFor } = await import('@/services/appStores/provider');
  return appStoreProviderFor(orgId, { sourceSlug: input.source ?? null });
}

async function releaseFor(provider: AppStoreProvider, id: string): Promise<AppRelease> {
  const { releaseById } = await import('@/services/appStores/provider');
  return releaseById(provider, id);
}

function changeOf(input: Input): RolloutChange {
  return { to: input.change, ...(input.fraction !== undefined ? { fraction: input.fraction } : {}) };
}

/**
 * Where a rollout stands, as a person reads it.
 * @param release - The release.
 */
function standing(release: AppRelease): string {
  const r = release.rollout;
  if (!r) {
    return release.storeState;
  }
  const how = r.fraction !== null ? ` at ${Math.round(r.fraction * 100)}% of users` : r.day !== null ? ` on day ${r.day} of 7` : '';
  return `${r.state}${how}`;
}

/**
 * What the change does, as a person reads it.
 * @param provider - The store.
 * @param input - The proposal.
 */
function after(provider: AppStoreProvider, input: Input): string {
  switch (input.change) {
    case 'pause':
      return provider.store === 'google-play' ? 'Halted: no new users get it' : 'Paused: no new users get it automatically';
    case 'resume':
      return 'Rolling out again';
    case 'complete':
      return 'Every user, now';
    case 'share':
      return `${Math.round((input.fraction ?? 0) * 100)}% of users`;
  }
}

export const appStoreSetRolloutAction: Action<typeof rolloutInput> = {
  id: APP_STORE_SET_ROLLOUT_ACTION_ID,
  name: 'Change an app release\'s rollout',
  description: 'Pause (Google Play: halt), resume, widen (Google Play: a larger share) or complete a release\'s rollout on the App Store or Google Play. The release id comes from app_releases. A person approves every one. Pause and resume undo each other; a larger share and a completed rollout cannot be taken back.',
  inputSchema: rolloutInput,
  grant: 'manage_app_release',
  external: true,
  sourceKinds: FAMILY_KINDS.apps,
  // What users install is a person's call every time; their own tap is that call.
  approvalRequired: true,
  dedupKeyFor: input => `${APP_STORE_SET_ROLLOUT_ACTION_ID}:${input.source ?? ''}:${input.release.trim()}:${input.change}`,
  async precheck(ctx, input) {
    try {
      const provider = await providerFor(ctx.orgId, input);
      const release = await releaseFor(provider, input.release);
      return provider.rolloutRefusal(release, changeOf(input)) ?? undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, input): Promise<ReviewCard> {
    let provider: AppStoreProvider | null = null;
    let release: AppRelease | null = null;
    try {
      provider = await providerFor(ctx.orgId, input);
      release = await releaseFor(provider, input.release);
    } catch {
      // The card still reads with the id alone.
    }
    const vendor = provider?.vendor ?? 'App store';
    const name = release ? `${release.version ?? release.builds.join(', ')}${release.track ? ` on ${release.track}` : ''}` : input.release;
    const verb = { pause: provider?.store === 'google-play' ? 'Halt' : 'Pause', resume: 'Resume', complete: 'Complete', share: 'Widen' }[input.change];
    const final = input.change === 'complete' || input.change === 'share';
    return {
      title: `${verb} the rollout of ${name}`,
      system: vendor,
      headline: `${verb} the rollout of ${provider?.app.name ?? 'the app'} ${name} on ${vendor} now.${final ? ' This cannot be taken back.' : ' Undo reverses it.'}`,
      badges: [{ label: vendor }, final ? { label: 'Cannot be taken back', tone: 'warn' as const } : { label: 'Undo reverses it' }],
      fields: [
        ...(provider ? [{ label: 'App', value: provider.app.name ?? provider.app.identifier }] : []),
        { label: 'Release', value: name },
        ...(release ? [{ label: 'Now', value: standing(release) }] : []),
        { label: 'After', value: provider ? after(provider, input) : input.change },
        ...(input.reason ? [{ label: 'Because', value: input.reason }] : []),
      ],
      nextAction: `Approving changes the rollout on ${vendor} now.`,
      verbs: { approve: verb, reject: 'Leave it' },
    };
  },
  async execute(ctx, input) {
    const provider = await providerFor(ctx.orgId, input);
    const before = await releaseFor(provider, input.release);
    const refusal = provider.rolloutRefusal(before, changeOf(input));
    if (refusal) {
      throw new Error(refusal);
    }
    const now = await provider.setRollout(before, changeOf(input));
    return {
      changed: true,
      store: provider.store,
      source: appHandle(provider.store, provider.app.identifier),
      release: input.release,
      change: input.change,
      from: before.rollout ? { state: before.rollout.state, fraction: before.rollout.fraction } : null,
      to: now.rollout ? { state: now.rollout.state, fraction: now.rollout.fraction, day: now.rollout.day } : { state: now.state },
      line: `${provider.vendor}: ${before.version ?? before.builds.join(', ')} ${standing(before)} → ${standing(now)}${input.reason ? `, because ${input.reason}` : ''}.`,
    };
  },
  async undo(ctx, input, result) {
    if (input.change === 'complete' || input.change === 'share') {
      return { restored: false, note: input.change === 'complete' ? 'A completed rollout cannot be taken back. To stop what users get, release a fixed version.' : 'Google Play cannot roll a release back to a smaller share. Halt it instead.' };
    }
    const provider = await providerFor(ctx.orgId, { source: typeof result?.source === 'string' ? result.source : input.source });
    const release = await releaseFor(provider, input.release);
    const back: RolloutChange = { to: input.change === 'pause' ? 'resume' : 'pause' };
    const refusal = provider.rolloutRefusal(release, back);
    if (refusal) {
      return { restored: false, note: refusal };
    }
    const now = await provider.setRollout(release, back);
    return { restored: true, release: input.release, line: `${provider.vendor}: ${release.version ?? release.builds.join(', ')} ${standing(now)} again.` };
  },
};
