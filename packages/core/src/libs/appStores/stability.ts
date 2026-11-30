/**
 * How stable an app is, in one shape for both stores.
 *
 * Google Play measures crashes and ANRs ("app not responding") as a share of
 * daily users (Android vitals), groups them into error issues, and flags
 * anomalies. The App Store's API gives Xcode's diagnostics per build (hangs,
 * disk writes, slow launches, each a signature with its share of the build's
 * reports) and the crash reports TestFlight testers send. Both map onto
 * `StabilityIssue`; Play's daily rates are `StabilityDay`.
 */

/** One day's rate, for the whole app or one version. */
export type StabilityDay = {
  /** YYYY-MM-DD, in Pacific time, as Play reports it. */
  date: string;
  /** The version code, when broken down by version; null for the whole app. */
  version: string | null;
  metric: 'crash_rate' | 'anr_rate';
  /** The share of daily users who met one, 0 to 1. */
  rate: number | null;
  /** The same, counting only what a user could see (Play's bad-behaviour threshold is on this one). */
  userPerceivedRate: number | null;
  /** Daily users the rate is out of. */
  users: number | null;
};

export type StabilityIssueKind = 'crash' | 'anr' | 'non_fatal' | 'hang' | 'disk_writes' | 'launch' | 'other';

export type StabilityIssue = {
  id: string;
  kind: StabilityIssueKind;
  /** What went wrong: Play's cause, or Apple's signature. */
  title: string;
  /** Where in the code, when the store says. */
  location: string | null;
  /** Google: error reports in the period. Null on Apple. */
  reports: number | null;
  /** Google: distinct users who met it. Null on Apple. */
  users: number | null;
  /** Apple: its share of the build's diagnostic reports, 0 to 100. Null on Google. */
  weight: number | null;
  /** The first and last versions it was seen in, when the store says. */
  versions: { first: string | null; last: string | null } | null;
  lastSeen: string | null;
  /** Where to look at it in the store's console, when there is a stable link. */
  url: string | null;
};

/** A crash a TestFlight tester sent, with what they wrote. App Store only. */
export type TesterCrash = {
  id: string;
  at: string | null;
  comment: string | null;
  device: string | null;
  os: string | null;
  build: string | null;
};

/** One Play vitals anomaly: a metric that moved past its usual range. */
export type StabilityAnomaly = {
  id: string;
  metric: string;
  /** What the anomaly is about, as Play words it (a version, a device, the whole app). */
  scope: string | null;
  from: string | null;
  to: string | null;
};

/** What one store says about an app's stability; a part it could not read names why in `unread`. */
export type AppStability = {
  /** Google Play: daily crash and ANR rates. */
  rates?: StabilityDay[];
  issues: StabilityIssue[];
  /** Google Play: anomalies it detected. */
  anomalies?: StabilityAnomaly[];
  /** App Store: crashes TestFlight testers sent. */
  testerCrashes?: TesterCrash[];
  /** The build the diagnostics are for (App Store). */
  build?: string | null;
  /** Each part that could not be read, with the store's reason. */
  unread: Array<{ part: string; error: string }>;
  note: string | null;
};
