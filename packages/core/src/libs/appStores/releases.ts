/**
 * An app's releases and builds, in one shape for both stores.
 *
 * Apple and Google name the same things differently. An App Store **version**
 * moves through Apple's review to the store, optionally as a phased release
 * over seven days. A Play **release** sits on a **track** (internal, alpha,
 * beta, production or a custom one), and is rolled out to a share of users.
 * Both map onto `AppRelease`: where it is (`state`, in the family's words,
 * with the store's own word in `storeState`), which builds it carries, and
 * how far it has rolled out. A **build** is an uploaded binary: Apple's with
 * its TestFlight state, Google's an app bundle by version code.
 */

/** Where a release stands, in words that mean the same on both stores. */
export type ReleaseState
  = | 'live'
    | 'rolling_out'
    | 'paused'
    | 'halted'
    | 'pending_release'
    | 'in_review'
    | 'waiting_for_review'
    | 'preparing'
    | 'rejected'
    | 'draft'
    | 'replaced'
    | 'other';

export type ReleaseRollout = {
  /** Apple: the phased release's state. Google: the release status. */
  /** Apple's `INACTIVE` (set up, not yet started) reads as `scheduled`. */
  state: 'scheduled' | 'active' | 'paused' | 'complete' | 'halted';
  /** Google: the share of users who get it, 0 to 1. Null on Apple, which rolls out by day. */
  fraction: number | null;
  /** Apple: the day of the seven-day phased release. Null on Google. */
  day: number | null;
  /** The id the rollout is changed by: Apple's phased release id; on Google, the track. */
  handle: string;
};

export type AppRelease = {
  /** Apple: the version's id. Google: `<track>:<release name or version codes>`. */
  id: string;
  /** Apple: the version string (1.4.0). Google: the release name. */
  version: string | null;
  /** The builds it ships: Apple's build number, Google's version codes. */
  builds: string[];
  state: ReleaseState;
  /** The store's own word: `READY_FOR_SALE`, `inProgress`. */
  storeState: string;
  /** Google: the track. Apple: null (one store). */
  track: string | null;
  rollout: ReleaseRollout | null;
  /** "What's new", by language, where the store returned it. */
  releaseNotes: Array<{ language: string; text: string }>;
  createdAt: string | null;
};

export type AppBuild = {
  id: string;
  /** Apple: the marketing version the build belongs to (1.4.0). Null on Google. */
  version: string | null;
  /** Apple: the build number. Google: the version code. */
  build: string;
  uploadedAt: string | null;
  /** Apple: `PROCESSING`, `VALID`, `INVALID`, `FAILED`. Google: `uploaded`. */
  state: string;
  expired: boolean | null;
  /** Apple: TestFlight's internal and external states. Null on Google. */
  testflight: { internal: string | null; external: string | null } | null;
  /** Google: the tracks it is on. Empty on Apple. */
  tracks: string[];
};

const APPLE_STATES: Record<string, ReleaseState> = {
  READY_FOR_SALE: 'live',
  READY_FOR_DISTRIBUTION: 'live',
  PENDING_DEVELOPER_RELEASE: 'pending_release',
  PENDING_APPLE_RELEASE: 'pending_release',
  PROCESSING_FOR_APP_STORE: 'pending_release',
  PROCESSING_FOR_DISTRIBUTION: 'pending_release',
  IN_REVIEW: 'in_review',
  WAITING_FOR_REVIEW: 'waiting_for_review',
  PREPARE_FOR_SUBMISSION: 'preparing',
  READY_FOR_REVIEW: 'preparing',
  DEVELOPER_REJECTED: 'preparing',
  WAITING_FOR_EXPORT_COMPLIANCE: 'preparing',
  ACCEPTED: 'pending_release',
  REJECTED: 'rejected',
  METADATA_REJECTED: 'rejected',
  INVALID_BINARY: 'rejected',
  REPLACED_WITH_NEW_VERSION: 'replaced',
  REPLACED_WITH_NEW_BUILD: 'replaced',
};

/**
 * Apple's version state in the family's words, with a live version's phased
 * release read in: rolling out, or paused.
 * @param storeState - `appVersionState`, else `appStoreState`.
 * @param phased - The phased release's state, when there is one.
 */
export function appleReleaseState(storeState: string, phased: string | null): ReleaseState {
  const state = APPLE_STATES[storeState] ?? 'other';
  if (state === 'live' && phased === 'ACTIVE') {
    return 'rolling_out';
  }
  if (state === 'live' && phased === 'PAUSED') {
    return 'paused';
  }
  return state;
}

/**
 * A Play release status in the family's words.
 * @param status - `completed`, `inProgress`, `halted`, `draft`.
 */
export function playReleaseState(status: string): ReleaseState {
  switch (status) {
    case 'completed':
      return 'live';
    case 'inProgress':
      return 'rolling_out';
    case 'halted':
      return 'halted';
    case 'draft':
      return 'draft';
    default:
      return 'other';
  }
}

/**
 * A change to a release's rollout, in the family's words. `pause` is Apple's
 * pause and Play's halt; `share` (Google Play only) rolls out to a larger
 * share of users; `complete` releases to everyone and cannot be taken back.
 */
export type RolloutChange = { to: 'pause' | 'resume' | 'complete' | 'share'; fraction?: number };

/**
 * Why a rollout change cannot be made, in a sentence, or null when it can.
 * @param store - The store.
 * @param release - The release as it stands.
 * @param change - The change asked for.
 */
export function rolloutRefusal(store: 'app-store' | 'google-play', release: AppRelease, change: RolloutChange): string | null {
  const name = release.version ?? release.builds.join(', ');
  if (change.to === 'share') {
    if (store === 'app-store') {
      return 'The App Store rolls a phased release out by day over seven days; there is no share to set. Pause, resume or complete it.';
    }
    if (typeof change.fraction !== 'number' || !(change.fraction > 0 && change.fraction < 1)) {
      return 'A share is a fraction between 0 and 1 (0.2 for 20% of users); to roll out to everyone, complete it.';
    }
    const now = release.rollout?.fraction ?? null;
    if (now !== null && change.fraction <= now) {
      return `Google Play cannot roll a release back to a smaller share (${name} is at ${Math.round(now * 100)}%). Halt it instead.`;
    }
  }
  if (!release.rollout) {
    return `${name} is not rolling out (${release.storeState}), so it has no rollout to change.`;
  }
  if (release.rollout.state === 'complete') {
    return `${name} has already rolled out to everyone.`;
  }
  if (release.rollout.state === 'scheduled' && change.to !== 'complete') {
    return `${name} has not been released yet, so its phased release has not started.`;
  }
  if (change.to === 'pause' && (release.rollout.state === 'paused' || release.rollout.state === 'halted')) {
    return `${name}'s rollout is already ${release.rollout.state}.`;
  }
  if (change.to === 'resume' && release.rollout.state === 'active') {
    return `${name}'s rollout is already running.`;
  }
  return null;
}

/** Where a release goes when it is released: Google Play's track and share; the App Store needs neither. */
export type ReleaseTarget = { toTrack?: string; fraction?: number };

/**
 * Why a release cannot be released now, in a sentence, or null when it can.
 * On the App Store only a version Apple approved and holds for the developer
 * can be; on Google Play a release goes to another track.
 * @param store - The store.
 * @param release - The release as it stands.
 * @param target - Where it goes.
 */
export function releaseRefusal(store: 'app-store' | 'google-play', release: AppRelease, target: ReleaseTarget): string | null {
  const name = release.version ?? release.builds.join(', ');
  if (store === 'app-store') {
    if (target.toTrack || target.fraction !== undefined) {
      return 'The App Store has no tracks or shares: a released version goes to everyone, or over seven days when it has a phased release.';
    }
    return release.storeState === 'PENDING_DEVELOPER_RELEASE'
      ? null
      : `${name} is ${release.storeState}: only a version Apple approved and is holding for you (PENDING_DEVELOPER_RELEASE) can be released now.`;
  }
  if (!target.toTrack) {
    return `Name the track to put ${name} on (to_track), like production.`;
  }
  if (target.toTrack === release.track) {
    return `${name} is already on ${target.toTrack}; change its rollout with app_store.set_rollout instead.`;
  }
  if (target.fraction !== undefined && !(target.fraction > 0 && target.fraction < 1)) {
    return 'A share is a fraction between 0 and 1 (0.1 for 10% of users); leave it out to release to everyone on the track.';
  }
  return null;
}

/** Apple's states from which a version can be submitted for App Review. */
const SUBMITTABLE = new Set(['PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED']);

/**
 * Why a version cannot be submitted for App Review, or null when it can.
 * @param release - The version.
 */
export function submitRefusal(release: AppRelease): string | null {
  return SUBMITTABLE.has(release.storeState) ? null : `${release.version ?? 'This version'} is ${release.storeState}; only a version being prepared, or one sent back, can be submitted for review.`;
}
