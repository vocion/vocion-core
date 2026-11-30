import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ascCancelReviewSubmission, ascGroupBuild, ascInviteTester, ascReleaseVersion, ascRemoveTester, ascSetWhatsNew, ascSubmitForReview } from './client';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const KEY = { issuerId: '11111111-2222-4333-8444-555555555555', keyId: 'NWKEY00001', privateKey };

type Sent = { call: string; body: unknown };

/**
 * Apple's API, answering `METHOD /path` (query left out) from a table, and
 * recording each call with its body.
 * @param answers - `METHOD /path` to status and body; a missing one answers 204.
 * @param sent - Filled with each call.
 */
function fakeApple(answers: Record<string, [number, unknown]>, sent: Sent[]) {
  return async (url: string, init?: RequestInit) => {
    const call = `${init?.method ?? 'GET'} ${new URL(url).pathname}`;
    sent.push({ call, body: init?.body ? JSON.parse(String(init.body)) : null });
    const [status, body] = answers[call] ?? [204, null];
    return new Response(body === null ? null : JSON.stringify(body), { status });
  };
}

describe('App Store Connect writes', () => {
  it('releases a held version with a release request', async () => {
    const sent: Sent[] = [];
    await ascReleaseVersion(KEY, 'v-14', { fetch: fakeApple({ 'POST /v1/appStoreVersionReleaseRequests': [201, { data: { type: 'appStoreVersionReleaseRequests', id: 'rr-1' } }] }, sent) });

    expect(sent).toEqual([{ call: 'POST /v1/appStoreVersionReleaseRequests', body: { data: { type: 'appStoreVersionReleaseRequests', relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: 'v-14' } } } } } }]);
  });

  it('sets a localization\'s What\'s New', async () => {
    const sent: Sent[] = [];
    await ascSetWhatsNew(KEY, 'loc-en', 'Uploads resume on cellular.', { fetch: fakeApple({ 'PATCH /v1/appStoreVersionLocalizations/loc-en': [200, { data: { type: 'appStoreVersionLocalizations', id: 'loc-en' } }] }, sent) });

    expect(sent[0]).toEqual({ call: 'PATCH /v1/appStoreVersionLocalizations/loc-en', body: { data: { type: 'appStoreVersionLocalizations', id: 'loc-en', attributes: { whatsNew: 'Uploads resume on cellular.' } } } });
  });

  it('submits for review in three steps on the version\'s platform, and cancels by the submission', async () => {
    const sent: Sent[] = [];
    const net = fakeApple({
      'GET /v1/appStoreVersions/v-15': [200, { data: { type: 'appStoreVersions', id: 'v-15', attributes: { platform: 'IOS' } } }],
      'POST /v1/reviewSubmissions': [201, { data: { type: 'reviewSubmissions', id: 'rs-1' } }],
      'POST /v1/reviewSubmissionItems': [201, { data: { type: 'reviewSubmissionItems', id: 'rsi-1' } }],
      'PATCH /v1/reviewSubmissions/rs-1': [200, { data: { type: 'reviewSubmissions', id: 'rs-1' } }],
    }, sent);

    await expect(ascSubmitForReview(KEY, '1000000002', 'v-15', { fetch: net })).resolves.toBe('rs-1');
    expect(sent.map(s => s.call)).toEqual(['GET /v1/appStoreVersions/v-15', 'POST /v1/reviewSubmissions', 'POST /v1/reviewSubmissionItems', 'PATCH /v1/reviewSubmissions/rs-1']);
    expect(sent[1]!.body).toEqual({ data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: '1000000002' } } } } });
    expect(sent[3]!.body).toEqual({ data: { type: 'reviewSubmissions', id: 'rs-1', attributes: { submitted: true } } });

    sent.length = 0;
    await ascCancelReviewSubmission(KEY, 'rs-1', { fetch: net });

    expect(sent).toEqual([{ call: 'PATCH /v1/reviewSubmissions/rs-1', body: { data: { type: 'reviewSubmissions', id: 'rs-1', attributes: { canceled: true } } } }]);
  });

  it('adds a build to a group and takes it out', async () => {
    const sent: Sent[] = [];
    const net = fakeApple({}, sent);
    await ascGroupBuild(KEY, 'g-2', 'b-52', true, { fetch: net });
    await ascGroupBuild(KEY, 'g-2', 'b-52', false, { fetch: net });

    expect(sent).toEqual([
      { call: 'POST /v1/betaGroups/g-2/relationships/builds', body: { data: [{ type: 'builds', id: 'b-52' }] } },
      { call: 'DELETE /v1/betaGroups/g-2/relationships/builds', body: { data: [{ type: 'builds', id: 'b-52' }] } },
    ]);
  });

  it('invites a new tester into the group, and adds one who already tests to it', async () => {
    const sent: Sent[] = [];
    const fresh = await ascInviteTester(KEY, 'g-2', { email: 'pilot@northwind.example', firstName: 'Ada' }, { fetch: fakeApple({
      'GET /v1/betaTesters': [200, { data: [] }],
      'POST /v1/betaTesters': [201, { data: { type: 'betaTesters', id: 't-9' } }],
    }, sent) });

    expect(fresh).toEqual({ testerId: 't-9', existing: false });
    expect(sent[1]).toEqual({ call: 'POST /v1/betaTesters', body: { data: { type: 'betaTesters', attributes: { email: 'pilot@northwind.example', firstName: 'Ada' }, relationships: { betaGroups: { data: [{ type: 'betaGroups', id: 'g-2' }] } } } } });

    sent.length = 0;
    const known = await ascInviteTester(KEY, 'g-2', { email: 'pilot@northwind.example' }, { fetch: fakeApple({ 'GET /v1/betaTesters': [200, { data: [{ type: 'betaTesters', id: 't-9' }] }] }, sent) });

    expect(known).toEqual({ testerId: 't-9', existing: true });
    expect(sent.map(s => s.call)).toEqual(['GET /v1/betaTesters', 'POST /v1/betaGroups/g-2/relationships/betaTesters']);

    sent.length = 0;
    await ascRemoveTester(KEY, 'g-2', 't-9', { fetch: fakeApple({}, sent) });

    expect(sent).toEqual([{ call: 'DELETE /v1/betaGroups/g-2/relationships/betaTesters', body: { data: [{ type: 'betaTesters', id: 't-9' }] } }]);
  });
});
