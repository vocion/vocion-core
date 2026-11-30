/**
 * A merge Vocion makes itself (`services/repo/providers/github.ts`) raises
 * `pr.merged` at once with `mergedPullEvent`; the sync raises it later for the
 * same pull request. They must be the same event, dedupe key and all, so the
 * merge is told once.
 */
import { describe, expect, it } from 'vitest';
import { mergedPullEvent, pullRequestLifecycleEvents } from '@/libs/github/events';

const PR = {
  number: 158,
  title: 'Build the api image on a native arm64 runner',
  html_url: 'https://github.com/northwind/app/pull/158',
  state: 'closed',
  user: { login: 'vocion-bot' },
  head: { sha: 'abc1234def5678', ref: 'feat/t346' },
  base: { ref: 'main' },
  created_at: '2026-10-01T23:40:00Z',
  updated_at: '2026-10-01T23:51:30Z',
  merged_at: '2026-10-01T23:51:30Z',
  merge_commit_sha: 'b8a7210a8289',
  merged_by: { login: 'vocion-bot' },
} as never;

describe('Vocion\'s own merge raises the pr.merged the sync would', () => {
  it('is the event the sync builds for the same merge', () => {
    const fromSync = pullRequestLifecycleEvents('northwind/app', PR, new Date('2026-10-01T23:00:00Z')).find(e => e.type === 'pr.merged');

    expect(fromSync).toEqual(mergedPullEvent('northwind/app', PR));
  });
});
