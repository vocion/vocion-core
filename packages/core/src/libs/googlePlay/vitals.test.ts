import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetServiceAccountTokens } from '@/libs/google/serviceAccount';
import { playAnomalies, playErrorIssues, playVitals } from './client';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const ACCOUNT = { clientEmail: 'play-reader@northwind-field.iam.gserviceaccount.com', privateKey };
const APP = 'https://playdeveloperreporting.googleapis.com/v1beta1/apps/com.northwind.field';

function fakeReporting(answers: Record<string, unknown>, sent: Array<{ url: string; body: unknown }>) {
  return async (url: string, init?: RequestInit) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'ya29.northwind', expires_in: 3600 }), { status: 200 });
    }
    sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const key = Object.keys(answers).find(k => url.startsWith(k) && (url.length === k.length || url[k.length] === '?' || url[k.length] === ':') && (url.includes(':query') === k.includes(':query')));
    return new Response(JSON.stringify(key ? answers[key] : {}), { status: key ? 200 : 404 });
  };
}

beforeEach(() => resetServiceAccountTokens());

describe('Play vitals', () => {
  it('asks for the days up to the latest Play has, in Pacific time, and reads each day\'s rates', async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    const rows = await playVitals(ACCOUNT, 'com.northwind.field', 'crash_rate', { days: 2, byVersion: true }, { fetch: fakeReporting({
      [`${APP}/crashRateMetricSet`]: { freshnessInfo: { freshnesses: [{ aggregationPeriod: 'HOURLY', latestEndTime: { year: 2026, month: 11, day: 29, hours: 6 } }, { aggregationPeriod: 'DAILY', latestEndTime: { year: 2026, month: 11, day: 29, timeZone: { id: 'America/Los_Angeles' } } }] } },
      [`${APP}/crashRateMetricSet:query`]: { rows: [
        { startTime: { year: 2026, month: 11, day: 28 }, dimensions: [{ dimension: 'versionCode', stringValue: '52' }], metrics: [{ metric: 'crashRate', decimalValue: { value: '0.0121' } }, { metric: 'userPerceivedCrashRate', decimalValue: { value: '0.0098' } }, { metric: 'distinctUsers', decimalValue: { value: '1840' } }] },
        { startTime: { year: 2026, month: 11, day: 27 }, dimensions: [{ dimension: 'versionCode', stringValue: '52' }], metrics: [{ metric: 'crashRate', decimalValue: { value: '0.004' } }] },
      ] },
    }, sent) });

    expect(sent[1]!.body).toEqual({
      timelineSpec: { aggregationPeriod: 'DAILY', startTime: { year: 2026, month: 11, day: 27, timeZone: { id: 'America/Los_Angeles' } }, endTime: { year: 2026, month: 11, day: 29, timeZone: { id: 'America/Los_Angeles' } } },
      dimensions: ['versionCode'],
      metrics: ['crashRate', 'userPerceivedCrashRate', 'distinctUsers'],
      pageSize: 1000,
    });
    expect(rows).toEqual([
      { date: '2026-11-27', version: '52', metric: 'crash_rate', rate: 0.004, userPerceivedRate: null, users: null },
      { date: '2026-11-28', version: '52', metric: 'crash_rate', rate: 0.0121, userPerceivedRate: 0.0098, users: 1840 },
    ]);
  });

  it('answers nothing when Play has no data yet, rather than asking for a window it would refuse', async () => {
    const sent: Array<{ url: string; body: unknown }> = [];

    await expect(playVitals(ACCOUNT, 'com.northwind.field', 'anr_rate', { days: 28, byVersion: false }, { fetch: fakeReporting({ [`${APP}/anrRateMetricSet`]: { freshnessInfo: { freshnesses: [] } } }, sent) })).resolves.toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it('reads error issues most reported first, linking only to Play Console', async () => {
    const issues = await playErrorIssues(ACCOUNT, 'com.northwind.field', { fetch: fakeReporting({ [`${APP}/errorIssues:search`]: { errorIssues: [
      { name: 'apps/com.northwind.field/errorIssues/1', type: 'ANR', cause: 'Input dispatching timed out', errorReportCount: '4', distinctUsers: '3', issueUri: 'https://northwind.example/x' },
      { name: 'apps/com.northwind.field/errorIssues/2', type: 'CRASH', cause: 'java.lang.IllegalStateException', location: 'com.northwind.field.upload.Uploader.resume', errorReportCount: '31', distinctUsers: '22', firstAppVersion: { versionCode: '50' }, lastAppVersion: { versionCode: '52' }, lastErrorReportTime: '2026-11-28T21:04:00Z', issueUri: 'https://play.google.com/console/developers/1/app/2/vitals/crashes/3' },
    ] } }, []) });

    expect(issues.map(i => [i.kind, i.reports, i.url])).toEqual([
      ['crash', 31, 'https://play.google.com/console/developers/1/app/2/vitals/crashes/3'],
      ['anr', 4, null],
    ]);
    expect(issues[0]).toMatchObject({ title: 'java.lang.IllegalStateException', location: 'com.northwind.field.upload.Uploader.resume', users: 22, versions: { first: '50', last: '52' } });
  });

  it('reads the anomalies Play detected', async () => {
    await expect(playAnomalies(ACCOUNT, 'com.northwind.field', { fetch: fakeReporting({ [`${APP}/anomalies`]: { anomalies: [{ name: 'apps/com.northwind.field/anomalies/7', metricSet: 'apps/com.northwind.field/crashRateMetricSet', metric: { metric: 'crashRate' }, dimensions: [{ dimension: 'versionCode', int64Value: '52' }], timelineSpec: { startTime: { year: 2026, month: 11, day: 26 }, endTime: { year: 2026, month: 11, day: 28 } } }] } }, []) })).resolves.toEqual([
      { id: 'apps/com.northwind.field/anomalies/7', metric: 'crashRate', scope: 'versionCode=52', from: '2026-11-26', to: '2026-11-28' },
    ]);
  });
});
