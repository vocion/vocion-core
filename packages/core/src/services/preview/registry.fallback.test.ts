/**
 * What the pane gets back when it cannot show the thing: the reference named
 * in words with its page, never "5974"; and a read that FAILED
 * (the server restarting under it) marked as retryable, so the pane retries
 * rather than telling the person it does not exist (Chris, 2026-09-28).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { registerPreview, resolvePreview } = await import('./registry');
await import('./descriptors');

const CTX = { orgId: 'org_preview_fallback', userId: null };

describe('an unresolved reference', () => {
  it('names an engineering run in words, with its run page', async () => {
    const doc = await resolvePreview({ type: 'worker_run', id: '424242' }, CTX);

    expect(doc.unresolved).toBeTruthy();
    expect(doc.unresolved?.retryable).toBeUndefined();
    expect(doc.title).toBe('RUN-424242');
    expect(doc.href).toBe('/dashboard/runs/424242');
  });

  it('marks a read that threw as retryable, and still names what it was reading', async () => {
    registerPreview('team', {
      sourceLabel: 'Team',
      resolve: async () => {
        throw new Error('Connection terminated unexpectedly');
      },
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = await resolvePreview({ type: 'team', id: 'growth' }, CTX);
    spy.mockRestore();

    expect(doc.unresolved).toEqual({ reason: 'This could not be read just now.', reference: 'growth', retryable: true });
    expect(doc.title).toBe('Team growth');
  });
});
