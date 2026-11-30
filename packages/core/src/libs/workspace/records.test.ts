import type { PageRow } from './pages';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { declaredRecordFields, hasInspectionImage, isDiscoveryRecord, recordSections } from './records';

/**
 * A record read from its own type — the bug half of #522. The record page
 * rendered one customer's discovery call for every object of every type;
 * these are the rules that make it render what the type actually declares.
 *
 * Exercised through a REAL shipped type (templates/plugins/production-watch)
 * rather than only through invented ones, so a type that stops declaring its
 * fields fails here.
 */

function shippedSchema(plugin: string, slug: string): unknown {
  const file = join(process.cwd(), 'templates/plugins', plugin, 'objects', slug, 'type.yaml');
  return (parseYaml(readFileSync(file, 'utf8')) as { schema: unknown }).schema;
}

function record(meta: Record<string, unknown>, over: Partial<PageRow> = {}): PageRow {
  return { id: 83, title: 'Checkout answers 500 to signed-in calls', status: 'open', createdAt: new Date('2026-09-12T10:00:00Z'), meta, ...over };
}

const INCIDENT = {
  shortId: 'NW-API-3',
  url: 'https://errors.example/northwind/issues/3',
  project: 'northwind-api',
  environment: 'production',
  product: 'checkout',
  release: 'a1b2c3d',
  culprit: 'session.refresh',
  exception: 'TypeError: cannot read properties of undefined (reading \'token\')',
  frames: ['src/session.ts:41 in refresh', 'src/checkout.ts:12 in submit'],
  firstSeen: '2026-09-12T09:40:00Z',
  lastSeen: '2026-09-12T10:00:00Z',
  events: 184,
  eventsLastHour: 40,
  cause: 'deploy',
  causeWhy: 'First seen in the release that went out at 09:38.',
  status: 'open',
  action: 'Recommended reverting the release; the session refresh reads a token it no longer sets.',
};

describe('an incident, read from the incident type', () => {
  const fields = declaredRecordFields(shippedSchema('production-watch', 'incident'));

  it('declares its fields with a label, a format, a group and, where it has them, tones', () => {
    const by = (k: string) => fields.find(f => f.key === k);

    expect(by('shortId')).toMatchObject({ label: 'Issue', format: 'mono', role: 'fact', group: 'The error' });
    expect(by('cause')).toMatchObject({ label: 'Cause', format: 'badge', role: 'fact' });
    expect(by('cause')?.tones?.deploy).toBe('bad');
    expect(by('url')).toMatchObject({ label: 'Link', format: 'link', role: 'link' });
    expect(by('frames')).toMatchObject({ format: 'steps', role: 'prose' });
    expect(by('action')).toMatchObject({ role: 'prose' });
    expect(by('lastSeen')).toMatchObject({ role: 'timestamp' });
  });

  it('renders the stack, the error, when and the move — what the record actually carries', () => {
    const s = recordSections(record(INCIDENT), fields);

    expect(s.prose.map(f => f.label)).toEqual(['Stack', 'What was done']);
    expect(s.facts.map(g => g.group)).toEqual(['The error', 'When', 'Details']);
    expect(s.facts.find(g => g.group === 'When')?.fields.map(f => f.label)).toEqual(['Events', 'Events in the last hour']);
    expect(s.links.map(f => f.label)).toEqual(['Link']);
    expect(s.timestamps.map(f => f.label)).toEqual(['First seen', 'Last seen']);
  });

  it('leaves out every declared field the record has no value for', () => {
    const shown = recordSections(record(INCIDENT), fields);
    const all = [...shown.prose, ...shown.facts.flatMap(g => g.fields), ...shown.links, ...shown.timestamps].map(f => f.key);

    expect(all).not.toContain('request');
    expect(all.length).toBeLessThan(fields.length);
  });

  it('puts a value the record carries and the type never declared in Other fields, so nothing is invisible', () => {
    const s = recordSections(record({ ...INCIDENT, trackerEventId: 'evt_907', scratch: '' }), fields);

    expect(s.otherKeys).toEqual(['trackerEventId']);
  });

  it('is not a discovery call and not an inspection, so neither block is its business', () => {
    expect(isDiscoveryRecord(INCIDENT)).toBe(false);
    expect(hasInspectionImage(INCIDENT)).toBe(false);
  });
});

describe('a type that links to another record and hides a field', () => {
  const fields = declaredRecordFields({
    type: 'object',
    properties: {
      summary: { type: 'string' },
      orderId: { 'type': 'integer', 'x-display': { label: 'Order', format: 'link', to: 'order' } },
      trackingUrl: { type: 'string' },
      // The pre-registry shape, declared so a write validates and hidden so
      // a record does not read two carrier fields.
      carrier: { 'type': 'string', 'x-display': { hidden: true } },
      estimateCents: { 'type': 'integer', 'x-display': { label: 'Estimated', group: 'Cost' } },
      actualCents: { 'type': 'integer', 'x-display': { label: 'Actual', group: 'Cost' } },
      shippedAt: { 'type': 'string', 'format': 'date-time', 'x-display': { label: 'Shipped' } },
    },
  });

  it('reads the link\'s target type, and never draws the hidden field', () => {
    expect(fields.find(f => f.key === 'orderId')).toMatchObject({ label: 'Order', format: 'link', to: 'order', role: 'link' });
    expect(fields.find(f => f.key === 'carrier')).toBeUndefined();
  });

  it('lays a shipment out: the summary, the cost, the order and the tracking, when it shipped', () => {
    const s = recordSections(record({
      summary: 'Forty cartons to Contoso Supply, one pallet short.',
      orderId: 41,
      trackingUrl: 'https://tracking.example/41',
      estimateCents: 40000,
      actualCents: 51200,
      shippedAt: '2026-09-12T18:00:00Z',
    }), fields);

    expect(s.prose.map(f => f.label)).toEqual(['Summary']);
    expect(s.facts).toEqual([expect.objectContaining({ group: 'Cost', fields: [expect.objectContaining({ label: 'Estimated', format: 'money' }), expect.objectContaining({ label: 'Actual', format: 'money' })] })]);
    expect(s.links.map(f => f.label)).toEqual(['Order', 'Tracking url']);
    expect(s.timestamps.map(f => f.label)).toEqual(['Shipped']);
    expect(s.otherKeys).toEqual([]);
  });
});

describe('a type that annotates nothing', () => {
  it('still reads: a label from the key, a date from the JSON format, a badge from an enum, a list as steps', () => {
    const fields = declaredRecordFields({
      type: 'object',
      properties: {
        prospect_name: { type: 'string' },
        scheduled_at: { type: 'string', format: 'date-time' },
        stage: { type: 'string', enum: ['won', 'lost'] },
        next_steps: { type: 'array', items: { type: 'string' } },
        revenueCents: { type: 'integer' },
        docsUrl: { type: 'string' },
      },
    });

    expect(fields.map(f => [f.key, f.label, f.format, f.role])).toEqual([
      ['prospect_name', 'Prospect name', 'text', 'fact'],
      ['scheduled_at', 'Scheduled at', 'date', 'timestamp'],
      ['stage', 'Stage', 'badge', 'fact'],
      ['next_steps', 'Next steps', 'steps', 'fact'],
      ['revenueCents', 'Revenue cents', 'money', 'fact'],
      ['docsUrl', 'Docs url', 'link', 'link'],
    ]);
  });

  it('has no fields at all when the type never declared a schema, and says so by showing everything as Other', () => {
    expect(declaredRecordFields(null)).toEqual([]);
    expect(recordSections(record({ a: 1, b: 'two' }), []).otherKeys).toEqual(['a', 'b']);
  });
});

describe('the discovery and vision blocks', () => {
  it('are for a record that carries their fields, and nothing else', () => {
    expect(isDiscoveryRecord({ key_topics: ['pricing'] })).toBe(true);
    expect(isDiscoveryRecord({ topics: ['pricing'] })).toBe(true);
    expect(isDiscoveryRecord({ next_steps: ['send the quote'] })).toBe(true);
    expect(isDiscoveryRecord({ key_topics: [], next_steps: [] })).toBe(false);
    expect(isDiscoveryRecord({ objective: 'ship it' })).toBe(false);

    expect(hasInspectionImage({ image_url: 'https://s3/x.png' })).toBe(true);
    expect(hasInspectionImage({ image_url: '' })).toBe(false);
    expect(hasInspectionImage({})).toBe(false);
  });
});
