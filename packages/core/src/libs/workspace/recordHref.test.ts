import { describe, expect, it } from 'vitest';
import { BARE_RECORD_LINKS, genericRecordLinker, rawRecordPath, recordCodeFrom, recordHrefFrom, recordLinker, recordLinksOf } from './recordHref';

/**
 * One link for every record: a record opens the one record view, whatever its
 * type, prefixed with its workspace when the workspace is known.
 */

describe('recordHref', () => {
  it('opens every record at the record view, whatever its type, and with no type at all', () => {
    const links = recordLinksOf();

    expect(recordHrefFrom(links, { objectType: 'incident', id: 12 })).toBe('/dashboard/objects/12');
    expect(recordHrefFrom(links, { objectType: 'deal', id: 41 })).toBe('/dashboard/objects/41');
    expect(recordHrefFrom(links, { objectType: null, id: 52 })).toBe('/dashboard/objects/52');
    expect(recordHrefFrom(BARE_RECORD_LINKS, { objectType: 'incident', id: 12 })).toBe('/dashboard/objects/12');
    expect(rawRecordPath('a b')).toBe('/dashboard/objects/a%20b');
  });

  it('prefixes the workspace, lower-cased, when it is known', () => {
    const links = recordLinksOf('Northwind');

    expect(recordHrefFrom(links, { objectType: 'incident', id: 12 })).toBe('/w/northwind/dashboard/objects/12');
    expect(recordHrefFrom(links, { objectType: undefined, id: '52' })).toBe('/w/northwind/dashboard/objects/52');
  });

  it('binds a linker to one workspace, and the generic linker leaves the path bare', () => {
    expect(recordLinker(recordLinksOf('kestrel'))({ objectType: 'deal', id: 7 })).toBe('/w/kestrel/dashboard/objects/7');
    expect(genericRecordLinker({ objectType: 'deal', id: 7 })).toBe('/dashboard/objects/7');
  });

  it('names a record by its type code: the workspace\'s own, else one derived from the slug, else #id', () => {
    const links = { ...recordLinksOf('northwind'), codes: new Map([['incident', 'INC']]) };

    expect(recordCodeFrom(links, { objectType: 'incident', id: 294 })).toBe('INC-294');
    expect(recordCodeFrom(links, { objectType: 'deal', id: 3 })).toBe('DEAL-3');
    expect(recordCodeFrom(links, { objectType: null, id: 3 })).toBe('#3');
  });
});
