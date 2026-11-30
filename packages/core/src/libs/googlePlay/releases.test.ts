import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetServiceAccountTokens } from '@/libs/google/serviceAccount';
import { playPromote, playReleasesAndBuilds, playReleasesOf, playSetReleaseNotes, playSetRollout, withPlayEdit } from './client';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const ACCOUNT = { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey };
const EDITS = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.northwind.field/edits';

/**
 * Play's token endpoint and edits API, recording each call as `METHOD path`.
 * @param answers - `METHOD url` to status and body; a missing one answers 200 `{}`.
 * @param calls - Filled with each call.
 */
function fakePlay(answers: Record<string, [number, unknown]>, calls: string[]) {
  return async (url: string, init?: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.northwind', expires_in: 3600 }), { status: 200 });
    }
    const key = `${init?.method ?? 'GET'} ${url}`;
    calls.push(key.replace(EDITS, 'edits'));
    const [status, body] = answers[key] ?? [200, {}];
    return new Response(JSON.stringify(body), { status });
  };
}

beforeEach(() => resetServiceAccountTokens());

describe('a Play edit', () => {
  it('is deleted after a read', async () => {
    const calls: string[] = [];
    await withPlayEdit(ACCOUNT, 'com.northwind.field', async () => 'read', {}, { fetch: fakePlay({ [`POST ${EDITS}`]: [200, { id: 'e1' }] }, calls) });

    expect(calls).toEqual(['POST edits', 'DELETE edits/e1']);
  });

  it('is committed after a write, and not deleted', async () => {
    const calls: string[] = [];
    await withPlayEdit(ACCOUNT, 'com.northwind.field', async () => 'wrote', { commit: true }, { fetch: fakePlay({ [`POST ${EDITS}`]: [200, { id: 'e1' }] }, calls) });

    expect(calls).toEqual(['POST edits', 'POST edits/e1:commit']);
  });

  it('is deleted, not committed, when the work fails', async () => {
    const calls: string[] = [];
    const write = withPlayEdit(ACCOUNT, 'com.northwind.field', async () => {
      throw new Error('track refused');
    }, { commit: true }, { fetch: fakePlay({ [`POST ${EDITS}`]: [200, { id: 'e1' }] }, calls) });

    await expect(write).rejects.toThrow('track refused');
    expect(calls).toEqual(['POST edits', 'DELETE edits/e1']);
  });

  it('is deleted when the commit itself is refused', async () => {
    const calls: string[] = [];
    const write = withPlayEdit(ACCOUNT, 'com.northwind.field', async () => 'wrote', { commit: true }, { fetch: fakePlay({ [`POST ${EDITS}`]: [200, { id: 'e1' }], [`POST ${EDITS}/e1:commit`]: [403, { error: { message: 'The caller does not have permission' } }] }, calls) });

    await expect(write).rejects.toThrow(/403.*The caller does not have permission/);
    expect(calls).toEqual(['POST edits', 'POST edits/e1:commit', 'DELETE edits/e1']);
  });
});

describe('Play releases and bundles', () => {
  it('reads each release on each track, with its rollout', () => {
    expect(playReleasesOf([
      { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'inProgress', userFraction: 0.2, releaseNotes: [{ language: 'en-US', text: 'Uploads resume on cellular.' }] }, { name: '1.3.0', versionCodes: ['40'], status: 'completed' }] },
      { track: 'internal', releases: [{ versionCodes: ['53'], status: 'halted', userFraction: 0.5 }] },
    ])).toEqual([
      { id: 'production:1.4.0', version: '1.4.0', builds: ['52'], state: 'rolling_out', storeState: 'inProgress', track: 'production', rollout: { state: 'active', fraction: 0.2, day: null, handle: 'production' }, releaseNotes: [{ language: 'en-US', text: 'Uploads resume on cellular.' }], createdAt: null },
      { id: 'production:1.3.0', version: '1.3.0', builds: ['40'], state: 'live', storeState: 'completed', track: 'production', rollout: null, releaseNotes: [], createdAt: null },
      { id: 'internal:53', version: null, builds: ['53'], state: 'halted', storeState: 'halted', track: 'internal', rollout: { state: 'halted', fraction: 0.5, day: null, handle: 'internal' }, releaseNotes: [], createdAt: null },
    ]);
  });

  it('reads tracks and bundles in one edit, naming the tracks each bundle is on', async () => {
    const calls: string[] = [];
    const out = await playReleasesAndBuilds(ACCOUNT, 'com.northwind.field', { fetch: fakePlay({
      [`POST ${EDITS}`]: [200, { id: 'e1' }],
      [`GET ${EDITS}/e1/tracks`]: [200, { tracks: [{ track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'completed' }] }, { track: 'internal', releases: [{ versionCodes: ['53'], status: 'completed' }] }] }],
      [`GET ${EDITS}/e1/bundles`]: [200, { bundles: [{ versionCode: 52 }, { versionCode: 53 }, { versionCode: 51 }] }],
    }, calls) });

    expect(out.builds.map(b => [b.build, b.tracks])).toEqual([['53', ['internal']], ['52', ['production']], ['51', []]]);
    expect(calls).toEqual(['POST edits', 'GET edits/e1/tracks', 'GET edits/e1/bundles', 'DELETE edits/e1']);
  });
});

describe('changing a Play rollout', () => {
  it('reads the track, changes only that release, puts the track back and commits', async () => {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const net = fakePlay({
      [`POST ${EDITS}`]: [200, { id: 'e1' }],
      [`GET ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'inProgress', userFraction: 0.2 }, { name: '1.3.0', versionCodes: ['40'], status: 'completed' }] }],
      [`PUT ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'inProgress', userFraction: 0.5 }, { name: '1.3.0', versionCodes: ['40'], status: 'completed' }] }],
    }, calls);
    const recording = async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        bodies.push(JSON.parse(String(init.body)));
      }
      return net(url, init);
    };
    const after = await playSetRollout(ACCOUNT, 'com.northwind.field', 'production', 'production:1.4.0', { status: 'inProgress', userFraction: 0.5 }, { fetch: recording });

    expect(calls).toEqual(['POST edits', 'GET edits/e1/tracks/production', 'PUT edits/e1/tracks/production', 'POST edits/e1:commit']);
    expect(bodies).toEqual([{ track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'inProgress', userFraction: 0.5 }, { name: '1.3.0', versionCodes: ['40'], status: 'completed' }] }]);
    expect(after.rollout).toEqual({ state: 'active', fraction: 0.5, day: null, handle: 'production' });
  });

  it('drops the share when completing, and deletes the edit when the release is gone', async () => {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const net = fakePlay({
      [`POST ${EDITS}`]: [200, { id: 'e1' }],
      [`GET ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'inProgress', userFraction: 0.2 }] }],
    }, calls);
    const recording = async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        bodies.push(JSON.parse(String(init.body)));
      }
      return net(url, init);
    };
    await playSetRollout(ACCOUNT, 'com.northwind.field', 'production', 'production:1.4.0', { status: 'completed' }, { fetch: recording });

    expect(bodies).toEqual([{ track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'completed' }] }]);

    calls.length = 0;

    await expect(playSetRollout(ACCOUNT, 'com.northwind.field', 'production', 'production:9.9.9', { status: 'halted' }, { fetch: recording })).rejects.toThrow(/no release production:9\.9\.9/);
    expect(calls).toEqual(['POST edits', 'GET edits/e1/tracks/production', 'DELETE edits/e1']);
  });
});

describe('promoting a Play release and its notes', () => {
  function recordingPlay(answers: Record<string, [number, unknown]>, calls: string[], puts: unknown[]) {
    const net = fakePlay(answers, calls);
    return async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)));
      }
      return net(url, init);
    };
  }

  it('stages a beta release on production beside production\'s completed release, and commits', async () => {
    const calls: string[] = [];
    const puts: unknown[] = [];
    const after = await playPromote(ACCOUNT, 'com.northwind.field', { track: 'beta', releaseId: 'beta:1.5.0' }, 'production', 0.1, { fetch: recordingPlay({
      [`POST ${EDITS}`]: [200, { id: 'e1' }],
      [`GET ${EDITS}/e1/tracks/beta`]: [200, { track: 'beta', releases: [{ name: '1.5.0', versionCodes: ['60'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Faster uploads.' }] }] }],
      [`GET ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'completed' }] }],
      [`PUT ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.5.0', versionCodes: ['60'], status: 'inProgress', userFraction: 0.1 }, { name: '1.4.0', versionCodes: ['52'], status: 'completed' }] }],
    }, calls, puts) });

    expect(puts).toEqual([{ track: 'production', releases: [{ name: '1.5.0', versionCodes: ['60'], releaseNotes: [{ language: 'en-US', text: 'Faster uploads.' }], status: 'inProgress', userFraction: 0.1 }, { name: '1.4.0', versionCodes: ['52'], status: 'completed' }] }]);
    expect(calls.at(-1)).toBe('POST edits/e1:commit');
    expect(after).toMatchObject({ id: 'production:1.5.0', state: 'rolling_out', rollout: { fraction: 0.1 } });
  });

  it('releases to everyone on the track in place of what was there', async () => {
    const puts: unknown[] = [];
    await playPromote(ACCOUNT, 'com.northwind.field', { track: 'beta', releaseId: 'beta:1.5.0' }, 'production', undefined, { fetch: recordingPlay({
      [`POST ${EDITS}`]: [200, { id: 'e1' }],
      [`GET ${EDITS}/e1/tracks/beta`]: [200, { track: 'beta', releases: [{ name: '1.5.0', versionCodes: ['60'], status: 'completed' }] }],
      [`GET ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'completed' }] }],
    }, [], puts) });

    expect(puts).toEqual([{ track: 'production', releases: [{ name: '1.5.0', versionCodes: ['60'], status: 'completed' }] }]);
  });

  it('sets one language\'s notes, keeps the others, and returns the text it replaced', async () => {
    const puts: unknown[] = [];
    const before = await playSetReleaseNotes(ACCOUNT, 'com.northwind.field', 'production', 'production:1.4.0', 'en-US', 'Uploads resume on cellular.', { fetch: recordingPlay({
      [`POST ${EDITS}`]: [200, { id: 'e1' }],
      [`GET ${EDITS}/e1/tracks/production`]: [200, { track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Bug fixes.' }, { language: 'pt-BR', text: 'Correções.' }] }] }],
    }, [], puts) });

    expect(before).toBe('Bug fixes.');
    expect(puts).toEqual([{ track: 'production', releases: [{ name: '1.4.0', versionCodes: ['52'], status: 'completed', releaseNotes: [{ language: 'pt-BR', text: 'Correções.' }, { language: 'en-US', text: 'Uploads resume on cellular.' }] }] }]);
  });
});
