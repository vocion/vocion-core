/**
 * Putting a release in front of users, on the App Store or Google Play.
 *
 *   app_store.release            App Store: release a version Apple approved
 *                                and is holding for you. Google Play: put a
 *                                release on another track (beta to production),
 *                                to everyone there or to a share of its users.
 *   app_store.submit_for_review  App Store only: submit a version for App
 *                                Review. Undo takes it back while it waits.
 *
 * A person approves every one, because each decides what users can install.
 * A release cannot be taken back once users have it; the card says so. A
 * staged Play release can still be halted with `app_store.set_rollout`.
 */

import type { Action, ReviewCard } from './types';
import type { AppRelease } from '@/libs/appStores/releases';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { z } from 'zod';
import { appHandle } from '@/libs/appStores/apps';
import { FAMILY_KINDS } from '@/libs/connectors/families';

export const APP_STORE_RELEASE_ACTION_ID = 'app_store.release';
export const APP_STORE_SUBMIT_ACTION_ID = 'app_store.submit_for_review';

const sourceArg = z.string().optional().describe('The app, by its bundle ID or package name (prefixed app-store: or google-play: when both stores use it), when the workspace has more than one app.');

async function lookup(orgId: string, source: string | undefined, releaseId: string): Promise<{ provider: AppStoreProvider; release: AppRelease }> {
  const { appStoreProviderFor, releaseById } = await import('@/services/appStores/provider');
  const provider = await appStoreProviderFor(orgId, { sourceSlug: source ?? null });
  return { provider, release: await releaseById(provider, releaseId) };
}

function nameOf(release: AppRelease): string {
  return `${release.version ?? release.builds.join(', ')}${release.track ? ` (${release.track})` : ''}`;
}

const releaseInput = z.object({
  release: z.string().trim().min(1).max(200).describe('The release\'s id, from app_releases.'),
  to_track: z.string().trim().min(1).max(100).optional().describe('Google Play only: the track to put it on, like production or beta.'),
  fraction: z.number().gt(0).lt(1).optional().describe('Google Play only: start with this share of the track\'s users, 0 to 1; leave out for everyone.'),
  reason: z.string().max(400).optional().describe('Why now, in a sentence a person reads on the card.'),
  source: sourceArg,
});

type ReleaseInput = z.infer<typeof releaseInput>;

const targetOf = (input: ReleaseInput) => ({ ...(input.to_track ? { toTrack: input.to_track } : {}), ...(input.fraction !== undefined ? { fraction: input.fraction } : {}) });

export const appStoreReleaseAction: Action<typeof releaseInput> = {
  id: APP_STORE_RELEASE_ACTION_ID,
  name: 'Release an app version',
  description: 'Put a release in front of users. App Store: release a version Apple approved and is holding for you (state pending_release, storeState PENDING_DEVELOPER_RELEASE); it goes on sale, or starts its phased release. Google Play: put a release on another track (to_track, like production), to everyone there or a share of its users (fraction). A person approves every one. It cannot be taken back once users have it; a staged Play release can be halted with app_store.set_rollout.',
  inputSchema: releaseInput,
  grant: 'manage_app_release',
  external: true,
  sourceKinds: FAMILY_KINDS.apps,
  approvalRequired: true,
  dedupKeyFor: input => `${APP_STORE_RELEASE_ACTION_ID}:${input.source ?? ''}:${input.release.trim()}:${input.to_track ?? ''}`,
  async precheck(ctx, input) {
    try {
      const { provider, release } = await lookup(ctx.orgId, input.source, input.release);
      return provider.releaseRefusal(release, targetOf(input)) ?? undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, input): Promise<ReviewCard> {
    let found: { provider: AppStoreProvider; release: AppRelease } | null = null;
    try {
      found = await lookup(ctx.orgId, input.source, input.release);
    } catch {
      // The card still reads with the id alone.
    }
    const vendor = found?.provider.vendor ?? 'App store';
    const name = found ? nameOf(found.release) : input.release;
    const where = input.to_track ? ` on ${input.to_track}${input.fraction !== undefined ? ` to ${Math.round(input.fraction * 100)}% of users` : ''}` : '';
    return {
      title: `Release ${name}${where}`,
      system: vendor,
      headline: `Approving releases ${found?.provider.app.name ?? 'the app'} ${name}${where} on ${vendor} now. Users who get it keep it.`,
      badges: [{ label: vendor }, { label: 'Cannot be taken back', tone: 'warn' as const }],
      fields: [
        ...(found ? [{ label: 'App', value: found.provider.app.name ?? found.provider.app.identifier }, { label: 'Now', value: `${found.release.state} (${found.release.storeState})` }] : []),
        { label: 'Release', value: name },
        ...(input.to_track ? [{ label: 'To', value: `${input.to_track}${input.fraction !== undefined ? `, ${Math.round(input.fraction * 100)}% of users` : ', everyone'}` }] : []),
        ...(found?.release.releaseNotes[0] ? [{ label: 'What\'s New', value: found.release.releaseNotes[0].text }] : []),
        ...(input.reason ? [{ label: 'Because', value: input.reason }] : []),
      ],
      nextAction: `Approving releases it on ${vendor} now.`,
      verbs: { approve: 'Release', reject: 'Not yet' },
    };
  },
  async execute(ctx, input) {
    const { provider, release } = await lookup(ctx.orgId, input.source, input.release);
    const refusal = provider.releaseRefusal(release, targetOf(input));
    if (refusal) {
      throw new Error(refusal);
    }
    const after = await provider.release(release, targetOf(input));
    return {
      released: true,
      store: provider.store,
      source: appHandle(provider.store, provider.app.identifier),
      release: input.release,
      now: { id: after.id, state: after.state, storeState: after.storeState, track: after.track, rollout: after.rollout },
      line: `${provider.vendor}: released ${nameOf(release)}${input.to_track ? ` to ${input.to_track}` : ''}; it is now ${after.state}${after.track ? ` on ${after.track}` : ''}.`,
    };
  },
  async undo() {
    return { restored: false, note: 'A release cannot be taken back once users have it. A staged Google Play release can be halted with app_store.set_rollout; otherwise release a fixed version.' };
  },
};

const submitInput = z.object({
  release: z.string().trim().min(1).max(200).describe('The version\'s id, from app_releases (an App Store version being prepared, or one sent back).'),
  reason: z.string().max(400).optional().describe('What it changes, in a sentence a person reads on the card.'),
  source: sourceArg,
});

export const appStoreSubmitForReviewAction: Action<typeof submitInput> = {
  id: APP_STORE_SUBMIT_ACTION_ID,
  name: 'Submit an app version for App Review',
  description: 'App Store only: submit a version (state preparing, or rejected) for App Review. A person approves every one. Undo takes the submission back while it is still waiting for review.',
  inputSchema: submitInput,
  grant: 'manage_app_release',
  external: true,
  sourceKinds: ['app-store-connect'],
  approvalRequired: true,
  dedupKeyFor: input => `${APP_STORE_SUBMIT_ACTION_ID}:${input.source ?? ''}:${input.release.trim()}`,
  async precheck(ctx, input) {
    try {
      const { provider, release } = await lookup(ctx.orgId, input.source, input.release);
      if (!provider.appReview) {
        return `${provider.vendor} has no review to submit to; a release goes to a track with app_store.release.`;
      }
      return provider.appReview.refusal(release) ?? undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, input): Promise<ReviewCard> {
    let found: { provider: AppStoreProvider; release: AppRelease } | null = null;
    try {
      found = await lookup(ctx.orgId, input.source, input.release);
    } catch {
      // The card still reads with the id alone.
    }
    const name = found ? nameOf(found.release) : input.release;
    return {
      title: `Submit ${name} for App Review`,
      system: 'App Store',
      headline: `Approving submits ${found?.provider.app.name ?? 'the app'} ${name} to Apple's App Review now. Undo takes it back while it waits.`,
      badges: [{ label: 'App Store' }, { label: 'Undo takes it back while it waits' }],
      fields: [
        ...(found ? [{ label: 'App', value: found.provider.app.name ?? found.provider.app.identifier }, { label: 'Now', value: found.release.storeState }, { label: 'Builds', value: found.release.builds.join(', ') || 'none attached' }] : []),
        { label: 'Version', value: name },
        ...(found?.release.releaseNotes[0] ? [{ label: 'What\'s New', value: found.release.releaseNotes[0].text }] : []),
        ...(input.reason ? [{ label: 'Because', value: input.reason }] : []),
      ],
      nextAction: 'Approving submits it to App Review now.',
      verbs: { approve: 'Submit', reject: 'Not yet' },
    };
  },
  async execute(ctx, input) {
    const { provider, release } = await lookup(ctx.orgId, input.source, input.release);
    if (!provider.appReview) {
      throw new Error(`${provider.vendor} has no review to submit to.`);
    }
    const refusal = provider.appReview.refusal(release);
    if (refusal) {
      throw new Error(refusal);
    }
    const submissionId = await provider.appReview.submit(release);
    return { submitted: true, source: appHandle(provider.store, provider.app.identifier), release: input.release, submissionId, line: `Submitted ${nameOf(release)} for App Review.` };
  },
  async undo(ctx, input, result) {
    const submissionId = typeof result?.submissionId === 'string' ? result.submissionId : null;
    if (!submissionId) {
      return { restored: false, note: 'This run recorded no submission to take back.' };
    }
    const { appStoreProviderFor } = await import('@/services/appStores/provider');
    const provider = await appStoreProviderFor(ctx.orgId, { sourceSlug: typeof result?.source === 'string' ? result.source : (input.source ?? null) });
    if (!provider.appReview) {
      return { restored: false, note: `${provider.vendor} has no review to take back.` };
    }
    await provider.appReview.cancel(submissionId);
    return { restored: true, submissionId, line: 'Took the version back out of App Review.' };
  },
};
