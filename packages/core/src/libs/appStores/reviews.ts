/**
 * An app store review, in one shape for both stores, and the document a sync
 * files for it.
 *
 * Apple and Google each describe a review their own way: Apple gives a title,
 * a territory and no app version; Google gives the app version, the device and
 * the reviewer's language, puts the title (when there is one) in front of the
 * text, and dates a review by its last change only. Both map onto `AppReview`,
 * so a search, a filter (`libs/retrieval/facets.ts`) and an agent read the two
 * the same way.
 */

import type { IngestDoc } from '@/services/IngestionService';

export type AppStore = 'app-store' | 'google-play';

/** The store's name, as a person says it. */
export const STORE_LABEL: Record<AppStore, string> = {
  'app-store': 'App Store',
  'google-play': 'Google Play',
};

/** The `kind` metadata every review document carries, which the facet sets match on. */
export const APP_REVIEW_KIND = 'app-review';

/** The developer's public reply to a review. */
export type AppReviewReply = {
  /** The reply's own id where the store gives one (Apple); null on Google, where a review has at most one reply and it has no id. */
  id: string | null;
  body: string;
  /** When the reply was last changed. */
  updatedAt: Date | null;
  /** Apple's publishing state (`PUBLISHED`, `PENDING_PUBLISH`); null on Google. */
  state: string | null;
};

export type AppReview = {
  store: AppStore;
  /** The store's id for the review. */
  id: string;
  /** 1 to 5 stars. */
  rating: number;
  title: string | null;
  body: string;
  /** The name the reviewer shows publicly on the store. */
  author: string | null;
  /** Apple: the storefront, as a three-letter country code (`USA`). Null on Google. */
  territory: string | null;
  /** Google: the reviewer's language (`en`, `pt_BR`). Null on Apple. */
  language: string | null;
  /** Google: the version name of the app the reviewer ran. Null on Apple, which does not say. */
  appVersion: string | null;
  /** Google: the device model. Null on Apple. */
  device: string | null;
  /** When the review was written (Apple), or last changed (Google, which keeps no other date). */
  writtenAt: Date | null;
  reply: AppReviewReply | null;
};

/** The app a review belongs to, as the source names it. */
export type ReviewedApp = {
  store: AppStore;
  /** Apple's numeric app id, or the Android package name. */
  appId: string;
  /** The bundle id or package name. */
  identifier: string;
  name: string | null;
};

/**
 * The review's star rating drawn as text, so a title reads at a glance.
 * @param rating - 1 to 5.
 */
export function stars(rating: number): string {
  const n = Math.max(0, Math.min(5, Math.round(rating)));
  return `${'★'.repeat(n)}${'☆'.repeat(5 - n)}`;
}

/**
 * A date as YYYY-MM-DD, or null.
 * @param date - The date.
 */
function day(date: Date | null): string | null {
  return date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

/**
 * The public store page for the app, the closest link both stores keep
 * stable: neither gives a public address for one review.
 * @param app - The app.
 */
export function storePageUrl(app: ReviewedApp): string {
  return app.store === 'app-store'
    ? `https://apps.apple.com/app/id${encodeURIComponent(app.appId)}`
    : `https://play.google.com/store/apps/details?id=${encodeURIComponent(app.identifier)}`;
}

/**
 * The document a sync files for one review. Its text is what a search
 * matches; its metadata is what a filter reads (rating, replied, territory,
 * language, app version), so "one-star reviews with no reply since Monday"
 * is one filtered query.
 * @param review - The review.
 * @param app - The app it belongs to.
 */
export function reviewDoc(review: AppReview, app: ReviewedApp): IngestDoc {
  const headline = review.title?.trim() || review.body.trim().slice(0, 80) || 'Rating with no text';
  const written = day(review.writtenAt);
  const lines = [
    `${STORE_LABEL[review.store]} review of ${app.name ?? app.identifier}`,
    `Rating: ${review.rating} of 5`,
    review.title ? `Title: ${review.title}` : null,
    review.body ? `Review: ${review.body}` : null,
    review.author ? `By: ${review.author}` : null,
    review.territory ? `Storefront: ${review.territory}` : null,
    review.language ? `Language: ${review.language}` : null,
    review.appVersion ? `App version: ${review.appVersion}` : null,
    review.device ? `Device: ${review.device}` : null,
    written ? `${review.store === 'google-play' ? 'Last changed' : 'Written'}: ${written}` : null,
    review.reply
      ? `Developer reply${day(review.reply.updatedAt) ? ` (${day(review.reply.updatedAt)})` : ''}${review.reply.state && review.reply.state !== 'PUBLISHED' ? ` [${review.reply.state}]` : ''}: ${review.reply.body}`
      : 'No developer reply yet.',
  ].filter((line): line is string => line !== null);
  const changed = [review.writtenAt, review.reply?.updatedAt ?? null].filter((d): d is Date => d !== null && !Number.isNaN(d.getTime()));
  return {
    externalId: `review:${review.id}`,
    title: `${stars(review.rating)} ${headline}`,
    content: lines.join('\n'),
    uri: storePageUrl(app),
    lastModifiedAt: changed.length > 0 ? new Date(Math.max(...changed.map(d => d.getTime()))) : null,
    metadata: {
      kind: APP_REVIEW_KIND,
      store: review.store,
      appId: app.appId,
      app: app.identifier,
      reviewId: review.id,
      rating: review.rating,
      replied: review.reply !== null,
      replyId: review.reply?.id ?? null,
      territory: review.territory,
      language: review.language,
      appVersion: review.appVersion,
      writtenAt: review.writtenAt?.toISOString() ?? null,
    },
  };
}
