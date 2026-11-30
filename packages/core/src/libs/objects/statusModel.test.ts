import { describe, expect, it } from 'vitest';
import { REQUEST_STATUS_SCHEMA, REQUEST_STATUSES } from './requestStatuses.fixture';
import { createdStatus, followedStatus, groupOf, placeOf, readStatusModel, reopens, valueFor, withFollowedStatus } from './statusModel';

/**
 * One status field, read from the type (Chris, 2026-10-02). Core names no
 * value here; every case reads a fictional request type's declaration.
 */

const MODEL = readStatusModel(REQUEST_STATUS_SCHEMA)!;
const VALUES = REQUEST_STATUS_SCHEMA.properties.status.enum;

describe('the request type declares one status', () => {
  it('reads the field, its groups, labels, tones, who it waits on and its transitions', () => {
    expect(MODEL.field).toBe('status');
    expect(MODEL.groups.map(g => [g.key, g.role, g.label])).toEqual([
      ['progress', 'progress', 'In progress'],
      ['proposed', 'proposed', 'Proposed'],
      ['done', 'done', 'Done'],
      ['archived', 'archived', 'Archived'],
    ]);
    expect(MODEL.groups.find(g => g.key === 'proposed')?.last).toEqual(['deferred']);
    expect(MODEL.labels.awaiting_approval).toBe('Waiting on your approval');
    expect(MODEL.tones.stopped).toBe('bad');
    expect([...MODEL.needsYou]).toEqual(['deciding', 'changes_asked', 'awaiting_approval', 'stopped']);
    expect(MODEL.transitions[0]).toEqual(['created', 'new']);
  });

  it('puts every enum value in exactly one group, with a label and a tone', () => {
    const grouped = MODEL.groups.flatMap(g => g.in);

    expect([...grouped].sort()).toEqual([...VALUES].sort());
    expect(new Set(grouped).size).toBe(grouped.length);

    for (const v of VALUES) {
      expect(MODEL.labels[v], v).toBeTruthy();
      expect(MODEL.tones[v], v).toBeTruthy();
    }
  });

  it('writes only values the enum allows', () => {
    const values = new Set<string>(VALUES);

    for (const [name, value] of MODEL.transitions) {
      expect(values.has(value), `${name} → ${value}`).toBe(true);
    }
  });

  it('is what the browser tests read', () => {
    expect(REQUEST_STATUSES).toEqual(MODEL);
  });
});

describe('where a record stands', () => {
  it('a null or unknown status is the default group\'s (In progress)', () => {
    expect(groupOf(MODEL, null).key).toBe('progress');
    expect(groupOf(MODEL, 'made_up').key).toBe('progress');
    expect(placeOf(MODEL, {})).toMatchObject({ value: null, label: 'In progress', tone: 'muted', needsYou: false });
    expect(placeOf(MODEL, { status: 'made_up' })).toMatchObject({ value: 'made_up', label: 'made_up' });
  });

  it('reads a status as its group, label, tone and whose move it is', () => {
    expect(placeOf(MODEL, { status: 'awaiting_approval' })).toMatchObject({ group: { key: 'progress' }, label: 'Waiting on your approval', tone: 'warn', needsYou: true });
    expect(placeOf(MODEL, { status: 'delivered', state: 'building' })).toMatchObject({ group: { key: 'done' }, label: 'Delivered', needsYou: false });
  });

  it('a type with no `x-groups`, or none to default to, declares no status', () => {
    expect(readStatusModel({ properties: { state: { enum: ['a'] } } })).toBeNull();
    expect(readStatusModel({ properties: { status: { 'x-groups': [{ key: 'done', role: 'done', in: ['x'] }] } } })).toBeNull();
    expect(readStatusModel(null)).toBeNull();
  });
});

describe('what each writer writes', () => {
  it('names a transition, and the type says the value', () => {
    expect(valueFor(MODEL, 'review')).toBe('in_review');
    expect(valueFor(MODEL, 'approval_waits')).toBe('awaiting_approval');
    expect(valueFor(MODEL, 'confirmed')).toBe('confirmed');
    expect(valueFor(MODEL, 'checking')).toBeNull();
  });

  it('a write of another field carries the status, first declared match first', () => {
    expect(followedStatus(MODEL, { state: 'triaged' })).toBe('triaged');
    expect(followedStatus(MODEL, { state: 'triaged', recommendationState: 'proposed' })).toBe('deciding');
    // A person's Dismiss writes both; the archive wins.
    expect(followedStatus(MODEL, { state: 'out_of_scope', recommendationState: 'rejected' })).toBe('out_of_scope');
    expect(followedStatus(MODEL, { duplicateOf: 233, state: 'new' })).toBe('duplicate');
    expect(followedStatus(MODEL, { duplicateOf: 0, state: 'new' })).toBe('new');
    expect(followedStatus(MODEL, { priority: 70 })).toBeNull();
    // A write that sets the status itself is not overridden.
    expect(followedStatus(MODEL, { state: 'delivered', status: 'confirmed' })).toBeNull();
  });

  it('carries the status with its time, and clears the last line', () => {
    expect(withFollowedStatus(MODEL, { state: 'deferred' }, '2026-10-02T00:00:00Z')).toEqual({ state: 'deferred', status: 'deferred', statusLine: null, statusAt: '2026-10-02T00:00:00Z' });
    expect(withFollowedStatus(null, { state: 'deferred' })).toEqual({ state: 'deferred' });
  });

  it('a new record starts where its fields put it, else at `created`', () => {
    expect(createdStatus(REQUEST_STATUS_SCHEMA, { title: 'x' }, 'T')).toMatchObject({ status: 'new', statusAt: 'T' });
    expect(createdStatus(REQUEST_STATUS_SCHEMA, { state: 'triaged' }, 'T')).toMatchObject({ status: 'triaged' });
    expect(createdStatus(REQUEST_STATUS_SCHEMA, { status: 'building' }, 'T')).toEqual({ status: 'building' });
    expect(createdStatus({ properties: {} }, { a: 1 })).toEqual({ a: 1 });
  });

  it('an automatic write never moves a finished record back into the work (FE-224)', () => {
    expect(reopens(MODEL, 'delivered', 'building')).toBe(true);
    expect(reopens(MODEL, 'out_of_scope', 'deciding')).toBe(true);
    expect(reopens(MODEL, 'delivered', 'confirmed')).toBe(false);
    expect(reopens(MODEL, 'in_review', 'awaiting_approval')).toBe(false);
    expect(reopens(MODEL, null, 'building')).toBe(false);
  });
});
