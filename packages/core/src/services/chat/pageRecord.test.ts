import { describe, expect, it } from 'vitest';
import { recordLinksOf } from '@/libs/workspace/recordHref';
import { readPageContext, withPageContext } from './pageContext';
import { typePageRecord, typeRecordRef } from './pageRecord';

const LINKS = { ...recordLinksOf('northwind'), codes: new Map([['incident', 'INC']]) };

describe('the page\'s record is typed before the turn (conversation 355: the page slug is not one of the object types)', () => {
  const rows = new Map([[124, { typeSlug: 'incident', title: 'Checkout errors after the deploy' }], [197, { typeSlug: 'deal', title: 'Kestrel Capital renewal' }]]);
  const deps = { links: async () => LINKS, row: async (id: number) => rows.get(id) ?? null };

  it('a record page is its row\'s type, with the record\'s own title over the app\'s', async () => {
    const ctx = await typePageRecord(readPageContext({ path: '/w/northwind/dashboard/objects/124', title: 'Vocion Dashboard' }), deps);

    // …and by its code: the workspace's own for the type.
    expect(ctx?.record).toEqual({ type: 'object', id: '124', label: 'Checkout errors after the deploy', href: '/dashboard/objects/124', objectType: 'incident', code: 'INC-124' });
    // The model reads the type and id the tools take.
    expect(withPageContext('raise the severity', ctx)).toContain('This page is about INC-124 "Checkout errors after the deploy" (/dashboard/objects/124) — objectType "incident", id 124.');
  });

  it('a registered record is typed too, by a code derived from its slug when the type declares none', async () => {
    const ctx = await typePageRecord(readPageContext({ path: '/dashboard/somewhere', title: 't', record: { type: 'object', id: '197', href: '/dashboard/objects/197' } }), deps);

    expect(ctx?.record).toMatchObject({ objectType: 'deal', code: 'DEAL-197', label: 'Kestrel Capital renewal' });
  });

  it('with no row nothing is invented', async () => {
    const noRows = { links: async () => LINKS, row: async () => null };

    expect((await typePageRecord(readPageContext({ path: '/dashboard/objects/555', title: 't' }), noRows))?.record).not.toHaveProperty('objectType');
  });

  it('leaves a ref that is not a numbered object, or is already typed, as it was', async () => {
    const deal = { type: 'deal' as const, id: '9' };
    const typed = { type: 'object' as const, id: '124', objectType: 'note' };
    const cited = { type: 'object' as const, id: 'contacts:9412' };

    expect(await typeRecordRef(deal, deps)).toBe(deal);
    expect(await typeRecordRef(typed, deps)).toBe(typed);
    expect(await typeRecordRef(cited, deps)).toBe(cited);
  });

  it('never fails the turn: a links or row read that throws leaves the ref as it was', async () => {
    const broken = {
      links: async () => {
        throw new Error('no links');
      },
      row: async () => {
        throw new Error('db down');
      },
    };
    const ctx = await typePageRecord(readPageContext({ path: '/dashboard/objects/124', title: 't' }), broken);

    expect(ctx?.record).toMatchObject({ type: 'object', id: '124' });
    expect(ctx?.record).not.toHaveProperty('objectType');
  });

  it('keeps an objectType the client sent only in the slug shape, and only on an object', () => {
    expect(readPageContext({ path: '/x', title: 't', record: { type: 'object', id: '1', objectType: 'incident' } })?.record?.objectType).toBe('incident');
    expect(readPageContext({ path: '/x', title: 't', record: { type: 'object', id: '1', objectType: 'drop table;' } })?.record).not.toHaveProperty('objectType');
    expect(readPageContext({ path: '/x', title: 't', record: { type: 'deal', id: '1', objectType: 'incident' } })?.record).not.toHaveProperty('objectType');
  });
});
