import { describe, expect, it } from 'vitest';
import { labelWithResolvedRefs, ownRecordsOf } from './cardLabel';

// Matrix run s1 (2026-09-29): "(record 207)" on a card, where 207 was a
// different record. A label names a record through the card's own resolved id.

describe('a card names its record by the id its payload resolves', () => {
  it('removes a reference that is not the card\'s own record — a filing has none yet', () => {
    expect(labelWithResolvedRefs('Approve the link-expiry note (record 207) for review', { objectType: 'incident', title: 'x' })).toBe('Approve the link-expiry note for review');
    expect(labelWithResolvedRefs('Close record #207 now', {})).toBe('Close record now');
  });

  it('keeps the card\'s own record, and rewrites a wrong number to it', () => {
    expect(labelWithResolvedRefs('Resolve it — incident #224', { objectType: 'incident', id: 224 })).toBe('Resolve it — incident #224');
    expect(labelWithResolvedRefs('Resolve it — incident #207', { objectType: 'incident', id: 224 })).toBe('Resolve it — incident #224');
    expect(labelWithResolvedRefs('Update the plan (record 12)', { objectType: 'seo_page', id: 90 })).toBe('Update the plan (record 90)');
    expect(labelWithResolvedRefs('Publish seo page 12', { objectType: 'seo_page', id: 90 })).toBe('Publish seo page 90');
  });

  it('leaves a label with no record in it alone', () => {
    expect(labelWithResolvedRefs('Draft the note to Nadia Brandt', { to: 'nadia@example.test' })).toBe('Draft the note to Nadia Brandt');
    expect(labelWithResolvedRefs('Ship 3 fixes', { objectType: 'incident', id: 5 })).toBe('Ship 3 fixes');
  });

  it('reads the record a payload is about', () => {
    expect([...ownRecordsOf({ objectType: 'incident', id: '12' })]).toEqual([['incident', 12]]);
    expect([...ownRecordsOf({ title: 'no record' })]).toEqual([]);
  });
});
