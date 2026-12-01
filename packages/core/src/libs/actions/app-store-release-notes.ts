/**
 * `app_store.set_release_notes` — a release's "What's New" in one language,
 * on the App Store or Google Play.
 *
 * Customers read it on the store, so the text is on the card as an editable
 * message, and the ladder decides who approves it. The App Store takes it
 * while a version can still be edited (before submission, or after it was
 * sent back); Google Play takes it on any release. The run records the text
 * it replaced, and Undo puts that back.
 */

import type { Action, ReviewCard } from './types';
import type { AppRelease } from '@/libs/appStores/releases';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { z } from 'zod';
import { APP_STORE_NOTES_MAX } from '@/libs/appStoreConnect/client';
import { appHandle } from '@/libs/appStores/apps';
import { FAMILY_KINDS } from '@/libs/connectors/families';

export const APP_STORE_RELEASE_NOTES_ACTION_ID = 'app_store.set_release_notes';

const notesInput = z.object({
  release: z.string().trim().min(1).max(200).describe('The release\'s id, from app_releases.'),
  language: z.string().trim().min(2).max(20).describe('The language, as the store names it: en-US, pt-BR.'),
  text: z.string().max(APP_STORE_NOTES_MAX).describe('The "What\'s New", plain text. Google Play takes at most 500 characters, the App Store 4,000. Say what changed for the user, not how it was built.'),
  source: z.string().optional().describe('The app, by its bundle ID or package name (prefixed app-store: or google-play: when both stores use it), when the workspace has more than one app.'),
});

type Input = z.infer<typeof notesInput>;

async function lookup(orgId: string, input: Pick<Input, 'source' | 'release'>): Promise<{ provider: AppStoreProvider; release: AppRelease }> {
  const { appStoreProviderFor, releaseById } = await import('@/services/appStores/provider');
  const provider = await appStoreProviderFor(orgId, { sourceSlug: input.source ?? null });
  return { provider, release: await releaseById(provider, input.release) };
}

function tooLong(provider: AppStoreProvider, text: string): string | null {
  return text.length > provider.notesMaxLength
    ? `${provider.vendor} takes release notes of at most ${provider.notesMaxLength.toLocaleString('en-US')} characters, and these are ${text.length.toLocaleString('en-US')}. Shorten them.`
    : null;
}

export const appStoreSetReleaseNotesAction: Action<typeof notesInput> = {
  id: APP_STORE_RELEASE_NOTES_ACTION_ID,
  name: 'Set an app release\'s What\'s New',
  description: 'Set a release\'s "What\'s New" in one language on the App Store or Google Play, replacing what is there. The App Store takes it while the version can still be edited; Google Play on any release. Undo puts the earlier text back.',
  inputSchema: notesInput,
  grant: 'manage_app_release',
  external: true,
  sourceKinds: FAMILY_KINDS.apps,
  // One pending text per release and language; the words are the card's to edit.
  dedupKeyFor: input => `${APP_STORE_RELEASE_NOTES_ACTION_ID}:${input.source ?? ''}:${input.release.trim()}:${input.language.trim().toLowerCase()}`,
  ownsDedupKey: true,
  async precheck(ctx, input) {
    try {
      const { provider } = await lookup(ctx.orgId, input);
      return tooLong(provider, input.text) ?? undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, raw): Promise<ReviewCard> {
    const input = raw as Input;
    let found: { provider: AppStoreProvider; release: AppRelease } | null = null;
    try {
      found = await lookup(ctx.orgId, input);
    } catch {
      // The card still reads with the text alone.
    }
    const vendor = found?.provider.vendor ?? 'App store';
    const name = found ? `${found.release.version ?? found.release.builds.join(', ')}${found.release.track ? ` (${found.release.track})` : ''}` : input.release;
    const current = found?.release.releaseNotes.find(n => n.language.toLowerCase() === input.language.toLowerCase())?.text ?? null;
    return {
      title: `What's New for ${name} (${input.language})`,
      system: vendor,
      headline: `Approving sets the ${input.language} What's New of ${name} on ${vendor}, where customers read it. Undo puts the earlier text back.`,
      badges: [{ label: vendor }, { label: 'Undo puts the earlier text back' }],
      contentHeading: { label: 'What\'s New' },
      content: [
        ...(current ? [{ kind: 'text' as const, id: 'current', label: 'There now (replaced)', body: current }] : []),
        { kind: 'message' as const, id: 'message', label: 'What\'s New', body: input.text },
      ],
      fields: [
        ...(found ? [{ label: 'App', value: found.provider.app.name ?? found.provider.app.identifier }] : []),
        { label: 'Release', value: name },
        { label: 'Language', value: input.language },
      ],
      nextAction: `Approving sets the text on ${vendor} now.`,
      verbs: { approve: 'Approve & set', reject: 'Decline' },
    };
  },
  applyContentEdits(input, edits) {
    const edit = edits.find(e => e.id === 'message');
    return edit?.body === undefined ? input : { ...input, text: edit.body };
  },
  async execute(ctx, input) {
    const { provider, release } = await lookup(ctx.orgId, input);
    const length = tooLong(provider, input.text);
    if (length) {
      throw new Error(length);
    }
    const previous = await provider.setReleaseNotes(release, input.language, input.text);
    return { set: true, source: appHandle(provider.store, provider.app.identifier), release: input.release, language: input.language, previous, line: `Set the ${input.language} What's New of ${release.version ?? release.builds.join(', ')} on ${provider.vendor}.` };
  },
  async undo(ctx, input, result) {
    const previous = typeof result?.previous === 'string' ? result.previous : '';
    const { provider, release } = await lookup(ctx.orgId, { release: input.release, source: typeof result?.source === 'string' ? result.source : input.source });
    await provider.setReleaseNotes(release, input.language, previous);
    return { restored: true, line: previous ? `Put the earlier ${input.language} What's New back.` : `Cleared the ${input.language} What's New, as it was.` };
  },
};
