import type { PageRow } from './pages';
import { describe, expect, it } from 'vitest';
import { interpolateHref, PageManifestSchema, resolveRowActionHref } from './pages';

// A row action: a second place a row can take you without taking the row's
// own click, filled from the row and drawn only where the row can fill it.

function row(id: number, meta: Record<string, unknown>): PageRow {
  return { id, title: `r${id}`, status: null, createdAt: null, meta };
}

describe('row actions', () => {
  it('fill their href from the row, by id or by any accessor', () => {
    expect(interpolateHref(row(41, {}), '/dashboard/objects/{id}')).toBe('/dashboard/objects/41');
    expect(interpolateHref(row(77, { orderId: 41 }), '/dashboard/objects/{meta.orderId}')).toBe('/dashboard/objects/41');
  });

  it('draw nothing when the row cannot fill the token — a dead link is worse than no link', () => {
    expect(interpolateHref(row(77, {}), '/dashboard/objects/{meta.orderId}')).toBeNull();
    expect(interpolateHref(row(77, { orderId: '' }), '/dashboard/objects/{meta.orderId}')).toBeNull();
  });

  it('escape the value, so a key with a slash cannot invent a route', () => {
    expect(interpolateHref(row(1, { key: 'a/b' }), '/dashboard/x/{meta.key}')).toBe('/dashboard/x/a%2Fb');
  });

  it('are declared on a list page and default to none', () => {
    const base = { slug: 'shipments', title: 'Shipments', archetype: 'list', source: { kind: 'objects', objectType: 'shipment' } };

    expect(PageManifestSchema.parse(base).rowActions).toEqual([]);
    expect(PageManifestSchema.safeParse({ ...base, rowActions: [{ label: 'Order', href: '/dashboard/objects/{meta.orderId}' }] }).success).toBe(true);
    expect(PageManifestSchema.safeParse({ ...base, rowActions: [{ label: 'Order' }] }).success).toBe(false);
  });

  it('take an ordered fallback chain of hrefs, not just one', () => {
    const base = { slug: 'shipments', title: 'Shipments', archetype: 'list', source: { kind: 'objects', objectType: 'shipment' } };
    const withChain = PageManifestSchema.safeParse({
      ...base,
      rowActions: [{ label: 'Order', href: ['/dashboard/objects/{meta.orderId}', '/dashboard/objects/{meta.accountId}'] }],
    });

    expect(withChain.success).toBe(true);
    expect(withChain.success && withChain.data.rowActions).toEqual([
      { label: 'Order', href: ['/dashboard/objects/{meta.orderId}', '/dashboard/objects/{meta.accountId}'] },
    ]);
    expect(PageManifestSchema.safeParse({ ...base, rowActions: [{ label: 'Order', href: [] }] }).success).toBe(false);
  });

  it('resolve to the first candidate every token of which the row can fill', () => {
    const chain = ['/dashboard/objects/{meta.orderId}', '/dashboard/objects/{meta.accountId}'];

    // The shipment names its order: land on the order.
    expect(resolveRowActionHref(row(354, { orderId: 40, accountId: 100 }), chain)).toBe('/dashboard/objects/40');
    // It names only the account: land on the account instead of nowhere.
    expect(resolveRowActionHref(row(354, { orderId: null, accountId: 100 }), chain)).toBe('/dashboard/objects/100');
    // It names neither: no candidate resolves, so nothing is drawn.
    expect(resolveRowActionHref(row(349, {}), chain)).toBeNull();
  });
});
