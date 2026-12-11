import type { Principal } from '@/services/authz';
import { describe, expect, it } from 'vitest';
import {
  authorize,
  AuthzDeniedError,
  enforce,
  normalizeWorkspaceRole,
  requiresApprovalForMutation,
  scopeAllows,
} from '@/services/authz';

const ORG = 'org_1';

describe('requiresApprovalForMutation (the autonomy gate)', () => {
  it('gates external actions at levels 1–2, allows at 3+', () => {
    expect(requiresApprovalForMutation(1, { external: true })).toBe(true);
    expect(requiresApprovalForMutation(2, { external: true })).toBe(true);
    expect(requiresApprovalForMutation(3, { external: true })).toBe(false);
    expect(requiresApprovalForMutation(5, { external: true })).toBe(false);
  });

  it('never gates internal (non-side-effecting) work', () => {
    expect(requiresApprovalForMutation(1, { external: false })).toBe(false);
    expect(requiresApprovalForMutation(5, { external: false })).toBe(false);
  });

  it('always gates when approvalRequired is set', () => {
    expect(requiresApprovalForMutation(5, { external: false, approvalRequired: true })).toBe(true);
    expect(requiresApprovalForMutation(3, { external: true, approvalRequired: true })).toBe(true);
  });
});

describe('scopeAllows (discovery boundary)', () => {
  it('allows shared (null client) and own client; denies another client', () => {
    const me = { orgId: ORG, clientId: 'a' };

    expect(scopeAllows(me, { orgId: ORG })).toBe(true); // shared
    expect(scopeAllows(me, { orgId: ORG, clientId: 'a' })).toBe(true); // own
    expect(scopeAllows(me, { orgId: ORG, clientId: 'b' })).toBe(false); // other client
  });

  it('isolates across orgs', () => {
    expect(scopeAllows({ orgId: ORG }, { orgId: 'org_2' })).toBe(false);
  });

  it('allClients bypasses the client check (admin)', () => {
    expect(scopeAllows({ orgId: ORG, clientId: 'a' }, { orgId: ORG, clientId: 'b' }, true)).toBe(true);
  });
});

describe('authorize — discovery', () => {
  const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG, clientId: 'a' }, autonomy: 3 };

  it('allows in-scope, denies cross-client', () => {
    expect(authorize(agent, { kind: 'document', scope: { orgId: ORG, clientId: 'a' } }, 'discover').allowed).toBe(true);
    expect(authorize(agent, { kind: 'document', scope: { orgId: ORG } }, 'discover').allowed).toBe(true);
    expect(authorize(agent, { kind: 'document', scope: { orgId: ORG, clientId: 'b' } }, 'discover').allowed).toBe(false);
  });

  it('a person with a workspace role spans all clients', () => {
    const admin: Principal = { kind: 'user', id: 'u1', role: 'admin', scope: { orgId: ORG } };
    const member: Principal = { kind: 'user', id: 'u2', role: 'member', scope: { orgId: ORG } };

    expect(authorize(admin, { kind: 'document', scope: { orgId: ORG, clientId: 'b' } }, 'discover').allowed).toBe(true);
    expect(authorize(member, { kind: 'document', scope: { orgId: ORG, clientId: 'b' } }, 'discover').allowed).toBe(true);
  });
});

describe('authorize — mutation', () => {
  it('denies without a grant', () => {
    const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG }, autonomy: 5, grants: ['draft'] };
    const d = authorize(agent, { kind: 'action', action: 'send_email', external: true }, 'mutate');

    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('no-grant');
  });

  it('agent with grant gates external actions by autonomy', () => {
    const lowAuto: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG }, autonomy: 2, grants: ['send_email'] };
    const hiAuto: Principal = { kind: 'agent', id: 'tm2', scope: { orgId: ORG }, autonomy: 3, grants: ['send_email'] };

    expect(authorize(lowAuto, { kind: 'action', action: 'send_email', external: true }, 'mutate').gate).toBe('approve');
    expect(authorize(hiAuto, { kind: 'action', action: 'send_email', external: true }, 'mutate').gate).toBe('none');
  });

  it('humans with the grant act directly (no gate)', () => {
    const admin: Principal = { kind: 'user', id: 'u1', role: 'admin', scope: { orgId: ORG } };
    const d = authorize(admin, { kind: 'action', action: 'send_email', external: true }, 'mutate');

    expect(d).toEqual({ allowed: true, gate: 'none', reason: 'human-grant' });
  });

  // Decision Q4, 25 Sep 2026: collapsing four role names to two is a rename,
  // not a policy change. `member` was `pm`, `pm` was `['*']`, and approving an
  // agent-proposed action is the grant that actually gates something today.
  it('a member may approve', () => {
    const member: Principal = { kind: 'user', id: 'u2', role: 'member', scope: { orgId: ORG } };
    const d = authorize(member, { kind: 'action', action: 'approve' }, 'mutate');

    expect(d).toEqual({ allowed: true, gate: 'none', reason: 'human-grant' });
  });

  it('enforces scope on the action target', () => {
    const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG, clientId: 'a' }, autonomy: 5, grants: ['*'] };
    const d = authorize(agent, { kind: 'action', action: 'send_email', external: true, scope: { orgId: ORG, clientId: 'b' } }, 'mutate');

    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('out-of-scope');
  });
});

/**
 * A deploy applies migrations before it swaps the container, so both
 * vocabularies are live at once for the length of the drain. `api_token.role`
 * is the column that still holds the old one.
 */
describe('normalizeWorkspaceRole', () => {
  it('passes the two names through', () => {
    expect(normalizeWorkspaceRole('admin')).toBe('admin');
    expect(normalizeWorkspaceRole('member')).toBe('member');
  });

  it('maps every legacy name, so a token issued before the rename still acts', () => {
    expect(normalizeWorkspaceRole('owner')).toBe('admin');
    expect(normalizeWorkspaceRole('pm')).toBe('member');
    expect(normalizeWorkspaceRole('specialist')).toBe('member');
    expect(normalizeWorkspaceRole('client_reviewer')).toBe('member');
  });

  it('falls to the NARROWER role on anything it does not recognise', () => {
    // A role nobody recognises must not be the one that grants everything.
    expect(normalizeWorkspaceRole('superuser')).toBe('member');
    expect(normalizeWorkspaceRole(null)).toBe('member');
    expect(normalizeWorkspaceRole(undefined)).toBe('member');
    expect(normalizeWorkspaceRole('')).toBe('member');
  });

  it('keeps a legacy-role token unrestricted, which is what it was', () => {
    // The regression this exists to stop: `ROLE_GRANTS['owner']` is undefined
    // now, so an unnormalized cast gives the token no grants at all and every
    // call it makes is refused.
    const token: Principal = { kind: 'user', id: 'token:t1', role: normalizeWorkspaceRole('owner'), scope: { orgId: ORG }, grants: [] };

    expect(authorize(token, { kind: 'action', action: 'send_email', external: true }, 'mutate').allowed).toBe(true);
  });
});

describe('enforce', () => {
  it('throws AuthzDeniedError when not allowed', () => {
    const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG }, autonomy: 5, grants: ['draft'] };

    expect(() => enforce(agent, { kind: 'action', action: 'send_email', external: true }, 'mutate')).toThrow(AuthzDeniedError);
  });

  it('returns the decision (with gate) when allowed', () => {
    const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG }, autonomy: 2, grants: ['send_email'] };
    const d = enforce(agent, { kind: 'action', action: 'send_email', external: true }, 'mutate');

    expect(d.allowed).toBe(true);
    expect(d.gate).toBe('approve');
  });
});

describe('authorize — grants deny list', () => {
  const match = { entry: 'send_email', list: 'workspace' as const, agentSlug: null };

  it('refuses a denied action for an admin, before the grant is read', () => {
    const admin: Principal = { kind: 'user', id: 'u1', role: 'admin', scope: { orgId: ORG } };
    const d = authorize(admin, { kind: 'action', action: 'send_email', external: true, denied: match }, 'mutate');

    expect(d).toEqual({ allowed: false, gate: 'none', reason: 'denied', denied: match });
  });

  it('refuses a denied action even for an agent granted everything (a deny cannot be allowed back with *)', () => {
    const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG }, autonomy: 5, grants: ['*'] };
    const d = authorize(agent, { kind: 'action', action: 'send_email', denied: match }, 'mutate');

    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('denied');
  });

  it('reports denied, not no-grant, for a principal that also lacks the grant', () => {
    const agent: Principal = { kind: 'agent', id: 'tm1', scope: { orgId: ORG }, autonomy: 5, grants: ['draft'] };

    expect(authorize(agent, { kind: 'action', action: 'send_email', denied: match }, 'mutate').reason).toBe('denied');
  });

  it('behaves as before when nothing is denied (null or absent)', () => {
    const admin: Principal = { kind: 'user', id: 'u1', role: 'admin', scope: { orgId: ORG } };
    const absent = authorize(admin, { kind: 'action', action: 'send_email', external: true }, 'mutate');

    expect(absent).toEqual({ allowed: true, gate: 'none', reason: 'human-grant' });
    expect(authorize(admin, { kind: 'action', action: 'send_email', external: true, denied: null }, 'mutate')).toEqual(absent);
  });
});
