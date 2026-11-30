/**
 * `describe_setup` hands the lead each unconnected system's facts — what
 * needs it, what agents tried and failed, what it unlocks — so it can word
 * every step of the walk (`connect_system`'s `steps`), not only the first.
 */
import type { RuntimeContext } from '../types';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/services/plugins/setupState', () => ({
  setupStateForOrg: async () => [{
    plugin: 'production-watch',
    name: 'Production Watch',
    complete: false,
    steps: [
      { kind: 'connector', slug: 'sentry', label: 'Connect Sentry', done: false, sources: [] },
      { kind: 'connector', slug: 'github', label: 'Connect GitHub', done: true, sources: ['github'] },
    ],
  }],
}));
vi.mock('@/services/objectives/ObjectiveService', () => ({ startSetupObjective: async () => null }));
vi.mock('@/services/connect/recommendations', () => ({
  recommendConnections: async () => ({
    candidates: [{
      connector: 'sentry',
      name: 'Sentry',
      score: 90,
      recommended: true,
      evidence: [{ kind: 'app', app: 'production-watch', appName: 'Production Watch', needed: true }, { kind: 'tried', times: 2 }],
      method: { kind: 'page', href: '/x' },
      unlocks: [{ app: 'production-watch', appName: 'Production Watch', href: '/x', added: true, features: ['Incidents with a cause'] }],
    }],
    connected: [],
    question: null,
    scope: null,
    refused: null,
  }),
}));

const { describeSetupTool } = await import('./describeSetup');

describe('describe_setup', () => {
  it('lists each unconnected system\'s facts under its step', async () => {
    const ctx = { orgId: 'proj-setup-northwind', userId: 'usr-dana', agentSlug: 'lead', emit: () => {} } as unknown as RuntimeContext;
    const out = await describeSetupTool(ctx).invoke({ plugin: 'production-watch' });

    expect(out).toContain('facts (sentry): Production Watch needs it; Agents tried to use it 2 times this week and couldn\'t; unlocks Production Watch: Incidents with a cause');
    // A done step needs no facts.
    expect(out).not.toContain('facts (github)');
  });
});
