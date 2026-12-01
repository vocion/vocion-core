/**
 * `app_store.reply_review`: the reply is checked against the store's length
 * limit before anything is queued, the card shows the review and the reply
 * it replaces, the run records that earlier reply, and Undo puts it back, or
 * deletes the new reply where the store allows and says so where it does not.
 */
import type { AppReview } from '@/libs/appStores/reviews';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { describe, expect, it, vi } from 'vitest';
import { fakeAppStoreProvider } from '@/services/appStores/fakeProvider';

const state = vi.hoisted(() => ({ provider: null as AppStoreProvider | null, filed: [] as AppReview[] }));
vi.mock('@/services/appStores/provider', () => ({
  appStoreProviderFor: async () => state.provider,
  fileReview: async (_orgId: string, _provider: AppStoreProvider, review: AppReview) => {
    state.filed.push(review);
  },
}));

const { appStoreReplyReviewAction } = await import('./app-store-reply-review');

const ctx = { orgId: 'org_northwind' };

function fakeStore(store: 'app-store' | 'google-play', existingReply: string | null) {
  const current: { reply: AppReview['reply'] } = { reply: existingReply ? { id: store === 'app-store' ? 'resp-1' : null, body: existingReply, updatedAt: null, state: null } : null };
  const calls: string[] = [];
  const review = (): AppReview => ({ store, id: 'r-1', rating: 2, title: 'Upload stalls', body: 'Stops at 90% on cellular.', author: 'fieldtech', territory: store === 'app-store' ? 'USA' : null, language: store === 'google-play' ? 'en' : null, appVersion: null, device: null, writtenAt: new Date('2026-11-20T18:00:00Z'), reply: current.reply });
  const provider: AppStoreProvider = fakeAppStoreProvider(store, {
    source: { id: 7, slug: store === 'app-store' ? 'northwind-ios' : 'northwind-android' },
    review: async () => review(),
    reply: async (_id, text) => {
      calls.push(`reply:${text}`);
      current.reply = { id: store === 'app-store' ? 'resp-2' : null, body: text, updatedAt: null, state: store === 'app-store' ? 'PENDING_PUBLISH' : null };
      return current.reply;
    },
    ...(store === 'app-store'
      ? {
          deleteReply: async (id: string) => {
            calls.push(`delete:${id}`);
            current.reply = null;
          },
        }
      : {}),
  });
  return { provider, calls, current };
}

const input = { reviewId: 'r-1', reply: 'Thanks for the report. 1.4.1 fixes uploads on cellular; please update and tell us if it still stalls.' };

describe('app_store.reply_review', () => {
  it('is offered only to agents holding an app store source', () => {
    expect(appStoreReplyReviewAction.sourceKinds).toEqual(['app-store-connect', 'google-play']);
  });

  it('refuses a reply longer than the store takes, before anything is queued', async () => {
    state.provider = fakeStore('google-play', null).provider;

    await expect(appStoreReplyReviewAction.precheck!(ctx, { ...input, reply: 'x'.repeat(351) })).resolves.toBe('Google Play takes replies of at most 350 characters, and this one is 351. Shorten it.');
    await expect(appStoreReplyReviewAction.precheck!(ctx, input)).resolves.toBeUndefined();
  });

  it('shows the review, the reply it replaces and the editable reply on the card', async () => {
    state.provider = fakeStore('app-store', 'Thanks!').provider;
    const card = await appStoreReplyReviewAction.reviewCard!(ctx, input);

    expect(card.title).toBe('Reply to a 2-star review of Northwind Field');
    expect(card.headline).toContain('replacing the reply there now');
    expect(card.content?.map(c => [c.kind, c.id])).toEqual([['text', 'review'], ['text', 'current'], ['message', 'message']]);
    expect(card.badges?.map(b => b.label)).toContain('Undo puts the earlier reply back');
    expect(card.fields).toContainEqual({ label: 'App', value: 'Northwind Field', href: 'https://apps.apple.com/app/id1000000002' });
  });

  it('warns on the card that Undo cannot delete a new reply on Google Play', async () => {
    state.provider = fakeStore('google-play', null).provider;
    const card = await appStoreReplyReviewAction.reviewCard!(ctx, input);

    expect(card.badges).toContainEqual({ label: 'Undo cannot delete it', tone: 'warn' });
  });

  it('takes the reviewer\'s edit to the reply', () => {
    expect(appStoreReplyReviewAction.applyContentEdits!(input, [{ id: 'message', body: 'Edited.' }])).toEqual({ ...input, reply: 'Edited.' });
  });

  it('posts the reply, records the one it replaced, and files the review again', async () => {
    const store = fakeStore('app-store', 'Thanks!');
    state.provider = store.provider;
    state.filed = [];
    const result = await appStoreReplyReviewAction.execute(ctx, input);

    expect(store.calls).toEqual([`reply:${input.reply}`]);
    expect(result).toMatchObject({ replied: true, store: 'app-store', source: 'app-store:com.northwind.field', replyId: 'resp-2', previousReply: 'Thanks!', line: 'Replied to a 2-star review on App Store (Apple publishes it after its check).' });
    expect(state.filed.map(r => r.reply?.body)).toEqual([input.reply]);
  });

  it('puts the earlier reply back on Undo', async () => {
    const store = fakeStore('google-play', 'Thanks!');
    state.provider = store.provider;
    const result = await appStoreReplyReviewAction.execute(ctx, input) as Record<string, unknown>;
    const undone = await appStoreReplyReviewAction.undo!(ctx, input, result);

    expect(store.calls).toEqual([`reply:${input.reply}`, 'reply:Thanks!']);
    expect(undone).toMatchObject({ restored: true, line: 'Put the earlier reply back on Google Play.' });
  });

  it('deletes a first reply on Undo on the App Store', async () => {
    const store = fakeStore('app-store', null);
    state.provider = store.provider;
    const result = await appStoreReplyReviewAction.execute(ctx, input) as Record<string, unknown>;
    const undone = await appStoreReplyReviewAction.undo!(ctx, input, result);

    expect(store.calls).toEqual([`reply:${input.reply}`, 'delete:resp-2']);
    expect(undone).toMatchObject({ restored: true, line: 'Deleted the reply from App Store.' });
  });

  it('says where to delete a first reply by hand on Google Play', async () => {
    const store = fakeStore('google-play', null);
    state.provider = store.provider;
    const result = await appStoreReplyReviewAction.execute(ctx, input) as Record<string, unknown>;

    await expect(appStoreReplyReviewAction.undo!(ctx, input, result)).resolves.toEqual({ restored: false, note: 'Google Play\'s API cannot delete a reply. Delete it in Play Console → Ratings and reviews.' });
  });
});
