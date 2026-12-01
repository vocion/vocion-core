/**
 * `app_store.reply_review` — the developer's public reply under a review, on
 * the App Store or Google Play.
 *
 * The reply is posted where every customer reads it, so the words are on the
 * card as an editable message and the ladder decides who approves it. A reply
 * already there is replaced (both stores keep one reply per review), and the
 * run records it. Undo puts the earlier reply back, or, where there was none,
 * deletes the new one on the App Store. Google Play's API cannot delete a
 * reply, so there Undo says where to do it by hand.
 *
 * The review document is filed again once the reply is written, so a search
 * and the `replied` filter see it at once rather than at the next sync.
 */

import type { Action, ReviewCard } from './types';
import type { AppReview } from '@/libs/appStores/reviews';
import type { AppStoreProvider } from '@/services/appStores/provider';
import { z } from 'zod';
import { APP_STORE_REPLY_MAX } from '@/libs/appStoreConnect/client';
import { appHandle } from '@/libs/appStores/apps';
import { stars, storePageUrl } from '@/libs/appStores/reviews';
import { FAMILY_KINDS } from '@/libs/connectors/families';
import { logger } from '@/libs/Logger';

export const APP_STORE_REPLY_ACTION_ID = 'app_store.reply_review';

const replyInput = z.object({
  reviewId: z.string().trim().min(1).max(300).describe('The review\'s id: `reviewId` on the review document.'),
  reply: z.string().trim().min(1).max(APP_STORE_REPLY_MAX).describe('The public reply, plain text. Google Play takes at most 350 characters, the App Store 5,970. Answer the reviewer\'s point, say what changed or what to try, and never ask for personal details in public.'),
  source: z.string().optional().describe('The app the review is on: the review document\'s store and app, as app-store:<bundle ID> or google-play:<package name>, when the workspace has more than one app.'),
});

type Input = z.infer<typeof replyInput>;

async function providerFor(orgId: string, input: Pick<Input, 'source'>): Promise<AppStoreProvider> {
  const { appStoreProviderFor } = await import('@/services/appStores/provider');
  return appStoreProviderFor(orgId, { sourceSlug: input.source ?? null });
}

/**
 * The sentence for a reply the store would refuse for its length.
 * @param provider - The store.
 * @param text - The reply.
 */
function tooLong(provider: AppStoreProvider, text: string): string | null {
  return text.length > provider.replyMaxLength
    ? `${provider.vendor} takes replies of at most ${provider.replyMaxLength.toLocaleString('en-US')} characters, and this one is ${text.length.toLocaleString('en-US')}. Shorten it.`
    : null;
}

/**
 * A review as the card shows it: rating, title and text.
 * @param review - The review.
 */
function reviewText(review: AppReview): string {
  return [`${stars(review.rating)} (${review.rating} of 5)`, review.title, review.body].filter(Boolean).join('\n\n');
}

/**
 * File the review again, as it stands now. A failure leaves the old document
 * until the next sync; it never fails the reply, which is already public.
 * @param orgId - The workspace.
 * @param provider - The store.
 * @param reviewId - The review.
 */
async function refile(orgId: string, provider: AppStoreProvider, reviewId: string): Promise<void> {
  try {
    const review = await provider.review(reviewId);
    if (review) {
      const { fileReview } = await import('@/services/appStores/provider');
      await fileReview(orgId, provider, review);
    }
  } catch (err) {
    logger.warn('app_store.reply_review: the review could not be filed again; the next sync will', { source: appHandle(provider.store, provider.app.identifier), error: err instanceof Error ? err.message : String(err) });
  }
}

export const appStoreReplyReviewAction: Action<typeof replyInput> = {
  id: APP_STORE_REPLY_ACTION_ID,
  name: 'Reply to an app store review',
  description: 'Post the developer\'s public reply under a review of the app on the App Store or Google Play, replacing any reply already there. Find the review with search_knowledge (its document carries `reviewId`, `rating` and `replied`). Undo puts the earlier reply back, or deletes the new one on the App Store; Google Play cannot delete a reply through its API.',
  inputSchema: replyInput,
  grant: 'reply_review',
  external: true,
  // Offered only to an agent holding an app store source.
  sourceKinds: FAMILY_KINDS.apps,
  // One pending reply per review; the words are the card's to edit.
  dedupKeyFor: input => `${APP_STORE_REPLY_ACTION_ID}:${input.source ?? ''}:${input.reviewId.trim()}`,
  ownsDedupKey: true,
  async precheck(ctx, input) {
    try {
      const provider = await providerFor(ctx.orgId, input);
      return tooLong(provider, input.reply) ?? undefined;
    } catch (err) {
      return (err as Error).message;
    }
  },
  async reviewCard(ctx, raw): Promise<ReviewCard> {
    const input = raw as Input;
    let provider: AppStoreProvider | null = null;
    let review: AppReview | null = null;
    try {
      provider = await providerFor(ctx.orgId, input);
      review = await provider.review(input.reviewId);
    } catch {
      // The card still reads with the reply alone.
    }
    const vendor = provider?.vendor ?? 'App store';
    const appName = provider?.app.name ?? provider?.app.identifier ?? null;
    const canDelete = Boolean(provider?.deleteReply) || Boolean(review?.reply);
    const length = provider ? tooLong(provider, input.reply) : null;
    return {
      title: review ? `Reply to a ${review.rating}-star review${appName ? ` of ${appName}` : ''}` : `Reply to review ${input.reviewId}`,
      system: vendor,
      headline: `Approving posts this reply under the review on ${vendor}, where every customer reads it${review?.reply ? ', replacing the reply there now' : ''}.`,
      badges: [
        { label: vendor },
        { label: 'Public' },
        canDelete ? { label: review?.reply ? 'Undo puts the earlier reply back' : 'Undo deletes the reply' } : { label: 'Undo cannot delete it', tone: 'warn' as const },
        ...(length ? [{ label: 'Too long', tone: 'warn' as const }] : []),
      ],
      contentHeading: { label: 'Reply' },
      content: [
        ...(review ? [{ kind: 'text' as const, id: 'review', label: 'Review', body: reviewText(review) }] : []),
        ...(review?.reply ? [{ kind: 'text' as const, id: 'current', label: 'Reply there now (replaced)', body: review.reply.body }] : []),
        { kind: 'message' as const, id: 'message', label: 'Reply', body: input.reply },
      ],
      fields: [
        ...(provider ? [{ label: 'App', value: appName ?? provider.app.identifier, href: storePageUrl(provider.app) }] : []),
        ...(review?.author ? [{ label: 'Reviewer', value: review.author }] : []),
        ...(review?.territory ? [{ label: 'Storefront', value: review.territory }] : []),
        ...(review?.language ? [{ label: 'Language', value: review.language }] : []),
        ...(review?.appVersion ? [{ label: 'App version', value: review.appVersion }] : []),
        ...(review?.writtenAt ? [{ label: provider?.store === 'google-play' ? 'Last changed' : 'Written', value: review.writtenAt.toISOString().slice(0, 10) }] : []),
        ...(length ? [{ label: 'Length', value: length }] : []),
      ],
      nextAction: `Approving posts the reply on ${vendor} now.`,
      verbs: { approve: 'Approve & reply', reject: 'Decline' },
    };
  },
  applyContentEdits(input, edits) {
    const edit = edits.find(e => e.id === 'message');
    return edit?.body === undefined ? input : { ...input, reply: edit.body };
  },
  async execute(ctx, input) {
    const provider = await providerFor(ctx.orgId, input);
    const length = tooLong(provider, input.reply);
    if (length) {
      throw new Error(length);
    }
    const before = await provider.review(input.reviewId);
    if (!before) {
      throw new Error(`${provider.vendor} has no review ${input.reviewId} for ${provider.app.identifier}. It may have been removed.`);
    }
    const made = await provider.reply(input.reviewId, input.reply);
    await refile(ctx.orgId, provider, input.reviewId);
    return {
      replied: true,
      store: provider.store,
      source: appHandle(provider.store, provider.app.identifier),
      reviewId: input.reviewId,
      rating: before.rating,
      replyId: made.id,
      state: made.state,
      previousReply: before.reply?.body ?? null,
      url: storePageUrl(provider.app),
      line: `Replied to a ${before.rating}-star review on ${provider.vendor}${made.state === 'PENDING_PUBLISH' ? ' (Apple publishes it after its check)' : ''}.`,
    };
  },
  async undo(ctx, input, result) {
    const provider = await providerFor(ctx.orgId, { source: typeof result?.source === 'string' ? result.source : input.source });
    const previous = typeof result?.previousReply === 'string' ? result.previousReply : null;
    if (previous) {
      await provider.reply(input.reviewId, previous);
      await refile(ctx.orgId, provider, input.reviewId);
      return { restored: true, reviewId: input.reviewId, line: `Put the earlier reply back on ${provider.vendor}.` };
    }
    const replyId = typeof result?.replyId === 'string' ? result.replyId : null;
    if (provider.deleteReply && replyId) {
      await provider.deleteReply(replyId);
      await refile(ctx.orgId, provider, input.reviewId);
      return { restored: true, reviewId: input.reviewId, line: `Deleted the reply from ${provider.vendor}.` };
    }
    return { restored: false, note: `${provider.vendor}'s API cannot delete a reply. Delete it in Play Console → Ratings and reviews.` };
  },
};
