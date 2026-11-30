import { describe, expect, it } from 'vitest';
import { resolveField } from './pageFields';
import { NAME_MAX, recordName, wantsName } from './recordName';

/**
 * Every surface that shows a record reads its short name before its title
 * (Chris, 2026-10-03): a page row through the `name` accessor, anything else
 * through `recordName`. Fictional fixture (Northwind).
 */

const ASK = 'On the Northwind library list, let me sort the documents by name, upload date or last opened, newest first by default, and remember my choice next time I open the library';

describe('a record\'s name on a page row', () => {
  it('is the stored name, else the title', () => {
    expect(resolveField({ id: 402, title: ASK, status: null, createdAt: null, meta: { name: 'Sort the library by name, date or last opened' } }, 'name')).toBe('Sort the library by name, date or last opened');
    expect(resolveField({ id: 403, title: 'Sort the library', status: null, createdAt: null, meta: {} }, 'name')).toBe('Sort the library');
    // The title accessor is the title, unchanged.
    expect(resolveField({ id: 402, title: ASK, status: null, createdAt: null, meta: { name: 'Sort the library' } }, 'title')).toBe(ASK);
  });
});

describe('recordName', () => {
  it('is the short name when one is stored, tidied; a blank one is no name, and the title stands', () => {
    expect(recordName(ASK, { name: '  Sort the library\n by name ' })).toBe('Sort the library by name');
    expect(recordName(ASK, { name: '   ' })).toBe(ASK);
    expect(recordName(ASK, null)).toBe(ASK);
  });
});

describe('wantsName', () => {
  it('asks for a name only for a title longer than a name, with none stored', () => {
    expect(wantsName(ASK, {})).toBe(true);
    expect(wantsName(ASK, { name: 'Sort the library' })).toBe(false);
    expect(wantsName('Sort the library', {})).toBe(false);
    expect(wantsName('x'.repeat(NAME_MAX), {})).toBe(false);
    // A type may set its own limit.
    expect(wantsName('Sort the library by upload date', null, 20)).toBe(true);
  });
});
