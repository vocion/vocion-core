import type { Mode, Principal, Resource } from '@/services/authz';

import v8 from 'node:v8';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clerkAuth } from '@/libs/Auth';
import { authenticateBearer } from '@/services/ApiTokenService';
import { WriteApiError } from '@/services/writeApi';
import {
  authApi,
  isErrorResponse,
  jsonError,
  readJsonBody,
  readJsonBodyWithin,
  readPagination,
  requireCapability,
  requireWorkspaceAdmin,
  writeApiErrorResponse,
} from './_shared';

vi.mock('@/services/ApiTokenService', () => ({
  authenticateBearer: vi.fn(),
}));
vi.mock('@/libs/Auth', () => ({
  clerkAuth: vi.fn(),
}));

/**
 * The authz check runs for real, so the role mapping is tested against the
 * actual grant table. One test swaps in a thrower to prove a fault that is not
 * a denial still propagates instead of turning into a 403.
 */
let enforceOverride: ((principal: Principal, resource: Resource, mode: Mode) => void) | null = null;
vi.mock('@/services/authz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/authz')>();
  return {
    ...actual,
    enforce: (principal: Principal, resource: Resource, mode: Mode) => {
      if (enforceOverride) {
        enforceOverride(principal, resource, mode);
        return;
      }
      return actual.enforce(principal, resource, mode);
    },
  };
});

const mockBearer = vi.mocked(authenticateBearer);
const mockSession = vi.mocked(clerkAuth);

/**
 * A signed-in dashboard session, as `clerkAuth` reports one.
 * @param role - Membership role on the active project.
 * @param userId
 * @param workspaceRole
 */
function sessionOf(
  role: 'admin' | 'member' | null,
  userId: string | null = 'u_drew',
  // Defaults to null so every existing case still exercises the FALLBACK map.
  // A session issued before this field existed carries exactly that.
  workspaceRole: 'admin' | 'member' | null = null,
) {
  return {
    userId,
    orgId: userId ? 'org1' : null,
    accountId: 'acct1',
    projectId: 'org1',
    role,
    workspaceRole,
    has: () => true,
  };
}

/**
 * A request carrying whatever credential header the test needs.
 * @param headers
 */
function requestWith(headers: Record<string, string> = {}): Request {
  return new Request('https://vocion.test/api/v1/reviews', { headers });
}

beforeEach(() => {
  vi.clearAllMocks();
  enforceOverride = null;
});

describe('authApi — bearer token', () => {
  it('resolves a valid token to a token-sourced caller', async () => {
    const principal: Principal = { kind: 'user', id: 'token:t1', role: 'admin', scope: { orgId: 'org1' }, grants: ['*'] };
    mockBearer.mockResolvedValue({ orgId: 'org1', tokenId: 't1', principal } as never);

    const caller = await authApi(requestWith({ authorization: 'Bearer vcn_live_t1_secret' }));

    expect(isErrorResponse(caller)).toBe(false);
    expect(caller).toMatchObject({ orgId: 'org1', actorId: 'token:t1', principal, source: 'token' });
  });

  it('401s on a bad token instead of falling back to the session cookie', async () => {
    mockBearer.mockResolvedValue(null);
    mockSession.mockResolvedValue(sessionOf('admin'));

    const result = await authApi(requestWith({ authorization: 'Bearer nope' }));

    expect(isErrorResponse(result)).toBe(true);

    const res = result as Response;

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect(mockSession).not.toHaveBeenCalled();
  });
});

describe('authApi — the workspace role the session carries', () => {
  it('uses the role held in THIS workspace, not the account role', async () => {
    // The whole point of the change: a person who is an account member but an
    // admin of one workspace reaches authz.ts as that workspace's admin.
    mockSession.mockResolvedValue(sessionOf('member', 'u_drew', 'admin'));

    const caller = await authApi(requestWith());

    expect(caller).toMatchObject({ principal: { role: 'admin' } });
  });

  it('does not let an account admin override a narrower workspace role', async () => {
    // Administering the deployment is not a grant inside every workspace.
    mockSession.mockResolvedValue(sessionOf('admin', 'u_drew', 'member'));

    const caller = await authApi(requestWith());

    expect(caller).toMatchObject({ principal: { role: 'member' } });
  });

  it('falls back to the account role when the session carries none', async () => {
    // A session issued before the field existed, and every request while
    // enforcement is off. Behaviour here must be exactly what it always was.
    mockSession.mockResolvedValue(sessionOf('member', 'u_drew', null));

    const caller = await authApi(requestWith());

    expect(caller).toMatchObject({ principal: { role: 'member' } });
  });
});

describe('authApi — dashboard session', () => {
  it('carries an admin membership through as the admin workspace role', async () => {
    mockSession.mockResolvedValue(sessionOf('admin'));

    const caller = await authApi(requestWith());

    expect(caller).toMatchObject({
      orgId: 'org1',
      actorId: 'u_drew',
      source: 'session',
      principal: { kind: 'user', id: 'u_drew', role: 'admin', scope: { orgId: 'org1' } },
    });
    expect(mockBearer).not.toHaveBeenCalled();
  });

  it('carries a plain member through as member', async () => {
    mockSession.mockResolvedValue(sessionOf('member'));

    const caller = await authApi(requestWith());

    expect(caller).toMatchObject({ principal: { role: 'member' } });
  });

  it('treats a session with no role as a member', async () => {
    mockSession.mockResolvedValue(sessionOf(null));

    const caller = await authApi(requestWith());

    expect(caller).toMatchObject({ principal: { role: 'member' } });
  });

  it('authenticates the session when no request is passed at all', async () => {
    mockSession.mockResolvedValue(sessionOf('admin'));

    const caller = await authApi();

    expect(caller).toMatchObject({ source: 'session', actorId: 'u_drew' });
  });

  it('401s when nobody is signed in', async () => {
    mockSession.mockResolvedValue(sessionOf('admin', null));

    const result = await authApi(requestWith());

    expect(isErrorResponse(result)).toBe(true);

    expect((result as Response).status).toBe(401);
  });

  it('401s when the session carries a user but no active project', async () => {
    mockSession.mockResolvedValue({ ...sessionOf('admin'), orgId: null });

    const result = await authApi(requestWith());

    expect((result as Response).status).toBe(401);
  });
});

describe('requireCapability', () => {
  const callerWith = (principal: Principal) => ({ orgId: 'org1', actorId: principal.id, principal, source: 'token' as const });
  const owner: Principal = { kind: 'user', id: 'u1', role: 'admin', scope: { orgId: 'org1' }, grants: ['*'] };
  // Narrower than any role: both roles carry `['*']`, so the caller a
  // capability check can refuse is one with explicit grants and no role.
  const restricted: Principal = { kind: 'user', id: 'u2', scope: { orgId: 'org1' }, grants: ['draft'] };

  it('returns null when the caller holds the capability', () => {
    expect(requireCapability(callerWith(owner), 'approve')).toBeNull();
  });

  it('returns a 403 body naming the capability when the caller does not', async () => {
    const denied = requireCapability(callerWith(restricted), 'approve');

    expect(denied).not.toBeNull();

    expect((denied as unknown as Response).status).toBe(403);

    const body = await (denied as unknown as Response).json();

    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toContain('approve');
  });

  it('rethrows a fault that is not an authorization denial', () => {
    enforceOverride = () => {
      throw new Error('authz table unreachable');
    };

    expect(() => requireCapability(callerWith(owner), 'approve')).toThrow('authz table unreachable');
  });
});

describe('requireWorkspaceAdmin', () => {
  const callerWith = (principal: Principal) => ({ orgId: 'org1', actorId: principal.id, principal, source: 'token' as const });

  it('lets an admin through, including a role stored under its old name', () => {
    expect(requireWorkspaceAdmin(callerWith({ kind: 'user', id: 'u1', role: 'admin', scope: { orgId: 'org1' } }), 'save a login app')).toBeNull();
    // `owner` is the name tokens minted before the two-role model still carry.
    expect(requireWorkspaceAdmin(callerWith({ kind: 'user', id: 'u2', role: 'owner' as never, scope: { orgId: 'org1' } }), 'save a login app')).toBeNull();
  });

  it('refuses a member, a role it does not know and no role at all, naming what was refused', async () => {
    const callers: Principal[] = [
      { kind: 'user', id: 'u3', role: 'member', scope: { orgId: 'org1' } },
      { kind: 'user', id: 'u4', role: 'pm' as never, scope: { orgId: 'org1' } },
      { kind: 'user', id: 'u5', scope: { orgId: 'org1' } },
    ];
    for (const principal of callers) {
      const denied = requireWorkspaceAdmin(callerWith(principal), 'save a login app') as unknown as Response;

      expect(denied.status).toBe(403);
      expect((await denied.json()).error.message).toBe('Only a workspace admin can save a login app.');
    }
  });

  it('refuses a member token that carries every grant: grants add actions, they never make a member an admin', () => {
    const memberWithEverything: Principal = { kind: 'user', id: 'token:t1', role: 'member', scope: { orgId: 'org1' }, grants: ['*'] };

    expect((requireWorkspaceAdmin(callerWith(memberWithEverything), 'revoke a login app') as unknown as Response).status).toBe(403);
  });
});

describe('readPagination', () => {
  const windowFor = (query: string) => readPagination(new URL(`https://vocion.test/api/v1/reviews${query}`));

  it('defaults to 50 rows from the top when nothing is asked for', () => {
    expect(windowFor('')).toEqual({ limit: 50, offset: 0 });
  });

  it('honours a limit and offset inside the allowed range', () => {
    expect(windowFor('?limit=10&offset=25')).toEqual({ limit: 10, offset: 25 });
  });

  it('clamps an oversized limit to 200 rather than erroring', () => {
    expect(windowFor('?limit=9999')).toEqual({ limit: 200, offset: 0 });
  });

  it('falls back to the default on a zero, negative or unparseable limit', () => {
    expect(windowFor('?limit=0').limit).toBe(50);
    expect(windowFor('?limit=-5').limit).toBe(50);
    expect(windowFor('?limit=abc').limit).toBe(50);
  });

  it('floors a negative or unparseable offset at 0', () => {
    expect(windowFor('?offset=-3').offset).toBe(0);
    expect(windowFor('?offset=abc').offset).toBe(0);
  });
});

describe('jsonError', () => {
  it('emits the one error shape, with null details by default', async () => {
    const res = jsonError('NOT_FOUND', 'no such review', 404) as unknown as Response;

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: { code: 'NOT_FOUND', message: 'no such review', details: null } });
  });

  it('passes details through when given', async () => {
    const res = jsonError('CONFLICT', 'near duplicate', 409, { existingId: 7 }) as unknown as Response;
    const body = await res.json();

    expect(body.error.details).toEqual({ existingId: 7 });
  });
});

describe('writeApiErrorResponse', () => {
  it('maps a WriteApiError to its status and code', async () => {
    const res = writeApiErrorResponse(new WriteApiError(400, 'VALIDATION_FAILED', 'id is required')) as unknown as Response;

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'VALIDATION_FAILED', message: 'id is required' } });
  });

  it('rethrows anything else so a genuine fault still surfaces', () => {
    expect(() => writeApiErrorResponse(new Error('connection reset'))).toThrow('connection reset');
  });
});

describe('readJsonBody', () => {
  const post = (body: string) => new Request('https://vocion.test/api/v1/reviews/decide', { method: 'POST', body });

  it('returns the parsed object', async () => {
    await expect(readJsonBody(post('{"kind":"action","id":1}'))).resolves.toEqual({ kind: 'action', id: 1 });
  });

  it('400s on a JSON array, which carries none of the fields a handler reads', async () => {
    const result = await readJsonBody(post('[1,2]'));

    expect(isErrorResponse(result)).toBe(true);

    expect((result as Response).status).toBe(400);
  });

  it('400s on a JSON null', async () => {
    const result = await readJsonBody(post('null'));

    expect((result as Response).status).toBe(400);
  });

  it('400s and logs when the body is not JSON at all', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await readJsonBody(post('not json'));

    expect((result as Response).status).toBe(400);
    expect(logged).toHaveBeenCalled();

    logged.mockRestore();
  });
});

describe('readJsonBodyWithin', () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  /**
   * A body streamed in pieces of `size` bytes, with no Content-Length, as a chunked upload arrives.
   * @param bytes - The whole body.
   * @param size - The most bytes one chunk carries.
   * @param onLastPull - Called once every byte has been handed over, before the stream closes.
   */
  function streamed(bytes: Uint8Array, size: number, onLastPull?: () => void): Request {
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          onLastPull?.();
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
      },
    });
    return new Request('https://vocion.test/api/v1/skill-turns', { method: 'POST', body, duplex: 'half' } as RequestInit);
  }

  it('reads a body the same whole or a byte at a time: multi-byte characters split across chunks, a BOM, invalid UTF-8', async () => {
    const text = `{"task":"${'€😀é'.repeat(50)}","n":1}`;
    const cases: Uint8Array[] = [
      encode(text),
      new Uint8Array([0xEF, 0xBB, 0xBF, ...encode(text)]),
      new Uint8Array([...encode('{"task":"'), 0xFF, 0xFE, 0xC3, ...encode('"}')]),
    ];
    const expected = [
      { task: '€😀é'.repeat(50), n: 1 },
      { task: '€😀é'.repeat(50), n: 1 },
      // The decoder replaces what is not UTF-8, as `Request.json()` does, rather than refusing it.
      { task: '���' },
    ];
    for (const [index, bytes] of cases.entries()) {
      await expect(readJsonBodyWithin(streamed(bytes, 1), 1024)).resolves.toEqual(expected[index]);
      await expect(readJsonBodyWithin(streamed(bytes, 65_536), 1024)).resolves.toEqual(expected[index]);
    }
  });

  it('413s a streamed body past the limit, and reads one exactly at it, whatever Content-Length claims', async () => {
    const atLimit = encode(`{"a":"${'x'.repeat(1024 - 8)}"}`);

    expect(atLimit.length).toBe(1024);
    await expect(readJsonBodyWithin(streamed(atLimit, 7), 1024)).resolves.toEqual({ a: 'x'.repeat(1016) });

    const over = await readJsonBodyWithin(streamed(new Uint8Array([...atLimit, 0x20]), 7), 1024);

    expect((over as Response).status).toBe(413);

    // A Content-Length that lies short sizes the first buffer only; the body still reads whole.
    const lying = new Request('https://vocion.test/x', { method: 'POST', body: atLimit, headers: { 'content-length': '10' } });

    await expect(readJsonBodyWithin(lying, 1024)).resolves.toEqual({ a: 'x'.repeat(1016) });
  });

  it('holds memory bounded by the limit, not by the number of chunks the body arrived in', async () => {
    // A body sent a byte at a time once kept one chunk object per byte:
    // 500 KB in 1-byte chunks held about 170 MB until the read ended.
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const bytes = encode(`{"pad":"${'a'.repeat(500_000 - 10)}"}`);
    gc();
    const before = process.memoryUsage().heapUsed;
    let during = 0;
    const result = await readJsonBodyWithin(streamed(bytes, 1, () => {
      // Every byte has arrived and the reader still holds whatever it kept.
      gc();
      during = process.memoryUsage().heapUsed;
    }), 512 * 1024);

    expect(result).toMatchObject({ pad: expect.any(String) });
    expect(during - before).toBeLessThan(32 * 1024 * 1024);
  }, 30_000);
});

describe('isErrorResponse', () => {
  it('tells a returned error response apart from a value', () => {
    expect(isErrorResponse(jsonError('NOT_FOUND', 'gone', 404))).toBe(true);
    expect(isErrorResponse({ orgId: 'org1' })).toBe(false);
    expect(isErrorResponse(null)).toBe(false);
  });
});
