/**
 * The admin gate and the expiry validation on the token routes.
 *
 * Issuing a token is a privilege escalation — a token acts with the `owner`
 * workspace role — so "members are refused" is the load-bearing assertion here,
 * not a nicety. `guardAuth` is mocked because the session itself is not what is
 * under test; what the routes do with the role it reports is.
 */
import { Buffer } from 'node:buffer';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
// A factory, not an automock: automocking still loads the real module for its
// shape, and AuthGuards pulls in next-auth, which does not import cleanly in
// the unit environment.
vi.mock('./AuthGuards', () => ({
  guardAuth: vi.fn(),
  guardRole: vi.fn(),
  loadProject: vi.fn(),
}));

// The public origin is the one input the redirect URL depends on; mocking it
// avoids touching the validated Env. The callback path builder stays real.
const connectOriginMock = vi.hoisted(() => vi.fn());
vi.mock('@/libs/connect/routes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/connect/routes')>();
  return { ...actual, connectOrigin: connectOriginMock };
});

const { db } = await import('@/libs/DB');
const { apiTokenSchema } = await import('@/models/Schema');
const { guardAuth } = await import('./AuthGuards');
const { sourceDekSchema } = await import('@/models/Schema');
const { createPlatformKeyRoute, createTokenRoute, listPlatformsRoute, listTokensRoute, revealPlatformKeyRoute, revokeTokenRoute, updatePlatformKeyRoute } = await import('./ApiTokens');
const { issueToken } = await import('@/services/ApiTokenService');
const { resetCredentialVault } = await import('@/libs/crypto/credentialVault');
const { logger } = await import('@/libs/Logger');

const ORG = 'org_router_test';

/**
 * Point the mocked session at a role, the way a signed-in dashboard would.
 * @param role - The membership role the session reports.
 */
function signedInAs(role: 'admin' | 'member') {
  vi.mocked(guardAuth).mockResolvedValue({
    userId: 'usr-1',
    orgId: ORG,
    accountId: 'acct-1',
    projectId: ORG,
    role,
    has: ({ role: required }: { role: string }) =>
      required === 'org:admin' ? role === 'admin' : true,
  } as unknown as Awaited<ReturnType<typeof guardAuth>>);
}

/**
 * Call an oRPC procedure directly, bypassing the HTTP layer. A procedure keeps
 * its implementation on the `~orpc` definition, so the test invokes that with
 * the input the client would have sent.
 * @param route - The exported procedure.
 * @param input - The validated input payload.
 */
function call<T = unknown>(route: unknown, input: unknown): Promise<T> {
  const procedure = route as { '~orpc': { handler: (opts: { input: unknown; context: object }) => Promise<T> } };
  return procedure['~orpc'].handler({ input, context: {} });
}

/**
 * Run a procedure's input schema over a payload, without calling the handler.
 *
 * `call` above goes straight to the handler, which is what makes it useful for
 * testing what a route *does* — but it means it can say nothing about what the
 * schema refuses. Anything asserting "this is rejected at the input boundary"
 * has to come through here, or it is really testing the layer underneath.
 * @param route - The exported procedure.
 * @param input - The payload a client would have sent.
 */
function parseInput(route: unknown, input: unknown): unknown {
  const procedure = route as { '~orpc': { inputSchema: { parse: (value: unknown) => unknown } } };
  return procedure['~orpc'].inputSchema.parse(input);
}

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(apiTokenSchema);
});

describe('apiTokens routes', () => {
  it('lets an admin create a token and returns the plaintext once', async () => {
    signedInAs('admin');
    const created = await call(createTokenRoute, { name: 'panel', expiresAt: null });

    expect((created as any).token).toMatch(/^vcn_live_/);

    const listed = await call(listTokensRoute, undefined);

    expect((listed as any[]).map(t => t.name)).toEqual(['panel']);
    // The list carries metadata only — no secret, no hash.
    expect(JSON.stringify(listed)).not.toContain((created as any).token);
  });

  it('hides revoked rows unless the caller asks for them', async () => {
    signedInAs('admin');
    const live = await issueToken({ orgId: ORG, name: 'live' });
    const retired = await issueToken({ orgId: ORG, name: 'retired' });
    await call(revokeTokenRoute, { tokenId: retired.id });

    const listed = (await call(listTokensRoute, { includeRevoked: false })) as any[];

    expect(listed.map(row => row.id)).toEqual([live.id]);

    const audited = (await call(listTokensRoute, { includeRevoked: true })) as any[];

    expect(audited.map(row => row.id).sort()).toEqual([live.id, retired.id].sort());
  });

  it('refuses a member on every route', async () => {
    signedInAs('member');

    await expect(call(listTokensRoute, undefined)).rejects.toThrow(/forbidden/i);
    await expect(call(createTokenRoute, { name: 'nope', expiresAt: null })).rejects.toThrow(/forbidden/i);
    await expect(call(revokeTokenRoute, { tokenId: 'whatever' })).rejects.toThrow(/forbidden/i);

    // Nothing was written on the way to being refused.
    expect(await db.select().from(apiTokenSchema)).toHaveLength(0);
  });

  it('rejects an expiry that is already in the past', async () => {
    signedInAs('admin');
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    await expect(call(createTokenRoute, { name: 'stale', expiresAt: yesterday }))
      .rejects
      .toThrow(/future/i);
  });

  it('rejects an expiry further out than ten years', async () => {
    signedInAs('admin');
    const farFuture = new Date();
    farFuture.setFullYear(farFuture.getFullYear() + 11);

    await expect(call(createTokenRoute, { name: 'forever-ish', expiresAt: farFuture.toISOString() }))
      .rejects
      .toThrow(/10 years/);
  });

  it('rejects an unparseable expiry', async () => {
    signedInAs('admin');

    await expect(call(createTokenRoute, { name: 'bad', expiresAt: 'not-a-date' }))
      .rejects
      .toThrow(/valid date/i);
  });

  it('stores the requested expiry', async () => {
    signedInAs('admin');
    const inAWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await call(createTokenRoute, { name: 'dated', expiresAt: inAWeek.toISOString() });
    const [row] = (await call(listTokensRoute, undefined)) as any[];

    expect(row.expiresAt?.getTime()).toBe(inAWeek.getTime());
  });

  it('revokes only within the caller org', async () => {
    signedInAs('admin');
    const mine = await issueToken({ orgId: ORG, name: 'mine' });
    const theirs = await issueToken({ orgId: 'org_other', name: 'theirs' });

    // Another tenant's id is accepted as input but changes nothing, because
    // the service scopes the update by orgId.
    await call(revokeTokenRoute, { tokenId: theirs.id });
    await call(revokeTokenRoute, { tokenId: mine.id });

    const rows = (await call(listTokensRoute, { includeRevoked: true })) as any[];

    expect(rows.find(r => r.id === mine.id).revokedAt).not.toBeNull();
    // And the default list, the one the dashboard asks for, no longer carries it.
    expect((await call(listTokensRoute, undefined)) as any[]).toEqual([]);

    const { verifyToken } = await import('@/services/ApiTokenService');

    expect(await verifyToken(theirs.token)).not.toBeNull();
  });
});

/**
 * Platform-key routes. Storing an OpenAI key is the same privilege escalation
 * as minting a Vocion token — arguably worse, since it redirects where a
 * workspace's model spend lands — so the admin gate matters just as much here.
 */
describe('platform key routes', () => {
  const OPENAI_KEY = 'sk-abcdefghijklmnop1234';

  beforeEach(async () => {
    await db.delete(apiTokenSchema);
    await db.delete(sourceDekSchema);
  });

  it('offers the platform list to any signed-in member', async () => {
    signedInAs('member');
    const options = await call<Array<{ id: string; keySource: string; fields: Array<{ name: string }> }>>(listPlatformsRoute, undefined);

    expect(options.map(option => option.id)).toContain('openai');
    expect(options.find(option => option.id === 'vocion')?.keySource).toBe('minted');
  });

  it('describes each platform fields so the form does not hardcode them', async () => {
    signedInAs('member');
    const options = await call<Array<{ id: string; keySource: string; fields: Array<{ name: string }> }>>(listPlatformsRoute, undefined);
    const aws = options.find(option => option.id === 'aws');

    expect(aws?.fields.map(field => field.name)).toEqual(['accessKeyId', 'secretAccessKey']);
  });

  it('saves a login app the way the API does: one live app, and an audit line naming the admin and whether old logins end', async () => {
    signedInAs('admin');
    const audit = vi.spyOn(logger, 'info');

    await call(createPlatformKeyRoute, { name: 'Acme Google', platform: 'google-login-app', values: { clientId: 'ws-google-old', clientSecret: 'not-a-real-secret-0001' } });
    await call(createPlatformKeyRoute, { name: 'Acme Google', platform: 'google-login-app', values: { clientId: 'ws-google-new', clientSecret: 'not-a-real-secret-0002' } });

    const live = (await db.select().from(apiTokenSchema)).filter(row => row.platform === 'google-login-app' && row.revokedAt === null);

    expect(live.map(row => row.createdBy)).toEqual(['usr-1']);
    expect(audit).toHaveBeenLastCalledWith('[login-apps] login app saved', expect.objectContaining({ orgId: ORG, provider: 'google', savedBy: 'usr-1', replaced: true, loginsNeedLoggingInAgain: true }));

    audit.mockRestore();
  });

  it('refuses half a login app with the form\'s sentence', async () => {
    signedInAs('admin');

    await expect(call(createPlatformKeyRoute, { name: 'Acme Google', platform: 'google-login-app', values: { clientId: 'ws-google-client' } })).rejects.toThrow('Enter the Client secret.');
  });

  it('writes an audit line naming the admin who revoked a credential', async () => {
    signedInAs('admin');
    const audit = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saved = await call<{ id: string }>(createPlatformKeyRoute, { name: 'Acme OpenAI', platform: 'openai', values: { apiKey: OPENAI_KEY } });

    await call(revokeTokenRoute, { tokenId: saved.id });

    expect(audit).toHaveBeenCalledWith('[apiTokens.revoke] credential revoked', { orgId: ORG, userId: 'usr-1', tokenId: saved.id });

    audit.mockRestore();
  });

  it('tells a login app the callback URL to register at the vendor, and every other platform nothing', async () => {
    signedInAs('admin');
    connectOriginMock.mockReturnValue('https://app.example.com');
    const options = await call<Array<{ id: string; redirectUrl: string | null }>>(listPlatformsRoute, undefined);

    expect(options.find(option => option.id === 'slack-login-app')?.redirectUrl)
      .toBe('https://app.example.com/api/connect/slack/callback');
    expect(options.find(option => option.id === 'atlassian-login-app')?.redirectUrl)
      .toBe('https://app.example.com/api/connect/atlassian/callback');
    expect(options.find(option => option.id === 'openai')?.redirectUrl).toBeNull();
  });

  it('gives no redirect URL to any platform when the server has no public origin', async () => {
    signedInAs('admin');
    connectOriginMock.mockReturnValue(null);
    const options = await call<Array<{ id: string; redirectUrl: string | null }>>(listPlatformsRoute, undefined);

    expect(options.find(option => option.id === 'slack-login-app')).toBeDefined();
    expect(options.every(option => option.redirectUrl === null)).toBe(true);
  });

  it('marks exactly the login apps, so the form warns that replacing or revoking one ends its logins', async () => {
    signedInAs('admin');
    const options = await call<Array<{ id: string; loginApp: boolean }>>(listPlatformsRoute, undefined);

    expect(options.filter(option => option.loginApp).map(option => option.id).sort()).toEqual(
      ['apollo-login-app', 'atlassian-login-app', 'google-login-app', 'gusto-login-app', 'hubspot-login-app', 'linkedin-login-app', 'meta-login-app', 'notion-login-app', 'quickbooks-login-app', 'slack-login-app', 'xero-login-app', 'zoom-login-app'],
    );
  });

  it('stores a key for an admin and returns only the masked hint', async () => {
    signedInAs('admin');
    const saved = await call<{ keyHint: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });

    expect(saved.keyHint).toBe('…1234');
    expect(JSON.stringify(saved)).not.toContain(OPENAI_KEY);
  });

  it('refuses a member', async () => {
    signedInAs('member');

    await expect(call(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    })).rejects.toThrow();

    expect(await db.select().from(apiTokenSchema)).toHaveLength(0);
  });

  it('passes the shape complaint back to the person pasting', async () => {
    signedInAs('admin');

    await expect(call(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: 'nonsense' },
    })).rejects.toThrow(/does not look like a valid OpenAI key/);
  });

  it('rejects an unknown platform at the input boundary', () => {
    expect(() => parseInput(createPlatformKeyRoute, {
      name: 'Mystery',
      platform: 'mystery-llm',
      values: { apiKey: 'anything' },
    })).toThrow(/Unknown platform/);
  });

  it('stores a supplied key with no expiry — the platform owns its lifetime', async () => {
    signedInAs('admin');
    await call(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });
    const [row] = await db.select().from(apiTokenSchema);

    expect(row!.expiresAt).toBeNull();
  });

  it('refuses the vocion platform at the input boundary', () => {
    // A Vocion token is minted by `create`, never supplied. Catching it in the
    // schema means the request never reaches the service to be refused there.
    expect(() => parseInput(createPlatformKeyRoute, {
      name: 'Not this way',
      platform: 'vocion',
      values: { apiKey: 'vcn_live_abc_def' },
    })).toThrow(/Vocion tokens are created, not supplied/);
  });

  it('accepts a supplied platform at the input boundary', () => {
    // The negative cases above only mean something next to one that passes.
    expect(() => parseInput(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    })).not.toThrow();
  });

  it('replaces a failure that is ours with a message that says nothing', async () => {
    // A database or vault failure carries whatever text that layer produced —
    // a constraint detail, a connection string, a KMS error. None of it is for
    // the person pasting a key, and an error message is one of the easiest
    // places for internals to leak into a browser.
    signedInAs('admin');
    const insert = vi.spyOn(db, 'insert').mockImplementation(() => {
      throw new Error('duplicate key value violates unique constraint "api_token_pkey" on host db-prod-1.internal');
    });

    try {
      await expect(call(createPlatformKeyRoute, {
        name: 'Acme OpenAI',
        platform: 'openai',
        values: { apiKey: OPENAI_KEY },
      })).rejects.toThrow(/^Could not save the key\.$/);
    } finally {
      insert.mockRestore();
    }
  });

  it('leaks no internal detail from a failure that is ours', async () => {
    signedInAs('admin');
    const insert = vi.spyOn(db, 'insert').mockImplementation(() => {
      throw new Error('connect ECONNREFUSED 10.0.3.14:5432');
    });

    try {
      await call(createPlatformKeyRoute, {
        name: 'Acme OpenAI',
        platform: 'openai',
        values: { apiKey: OPENAI_KEY },
      });
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as Error).message).not.toContain('10.0.3.14');
      expect((error as Error).message).not.toContain('ECONNREFUSED');
    } finally {
      insert.mockRestore();
    }
  });

  it('takes no expiry from the caller at all', async () => {
    signedInAs('admin');
    await call(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
      // Ignored even when sent: an expiry of ours could only ever stop us
      // using a key the vendor still considers valid.
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as never);
    const [row] = await db.select().from(apiTokenSchema);

    expect(row!.expiresAt).toBeNull();
  });
});

describe('revealPlatformKey', () => {
  const OPENAI_KEY = 'sk-abcdefghijklmnop1234';

  it('hands a live supplied key back to an admin', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });

    const revealed = await call(revealPlatformKeyRoute, { tokenId: saved.id });

    expect(revealed).toEqual({ status: 'ok', values: { apiKey: OPENAI_KEY } });
  });

  it('refuses a member', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });
    signedInAs('member');

    await expect(call(revealPlatformKeyRoute, { tokenId: saved.id })).rejects.toThrow(/forbidden/i);
  });

  it('will not open a credential belonging to another org', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });
    // The same admin, now acting in a different workspace.
    vi.mocked(guardAuth).mockResolvedValue({
      userId: 'usr-1',
      orgId: 'org_someone_else',
      accountId: 'acct-2',
      projectId: 'org_someone_else',
      role: 'admin',
      has: () => true,
    } as unknown as Awaited<ReturnType<typeof guardAuth>>);

    const revealed = await call(revealPlatformKeyRoute, { tokenId: saved.id });

    expect(revealed).toEqual({ status: 'not-found' });
    expect(JSON.stringify(revealed)).not.toContain(OPENAI_KEY);
  });

  it('reveals a Vocion token the same way it reveals a platform key', async () => {
    signedInAs('admin');
    const created = await call<{ id: string; token: string }>(createTokenRoute, { name: 'panel', expiresAt: null });

    const revealed = await call(revealPlatformKeyRoute, { tokenId: created.id });

    expect(revealed).toEqual({ status: 'ok', values: { token: created.token } });
  });

  it('reports a token issued before tokens were stored encrypted as having nothing to show', async () => {
    signedInAs('admin');
    const created = await call<{ id: string }>(createTokenRoute, { name: 'panel', expiresAt: null });
    // The shape those rows have: a hash, and nothing to decrypt.
    await db
      .update(apiTokenSchema)
      .set({ ciphertext: null, nonce: null, authTag: null, dekId: null })
      .where(eq(apiTokenSchema.id, created.id));

    const revealed = await call(revealPlatformKeyRoute, { tokenId: created.id });

    expect(revealed).toEqual({ status: 'minted' });
  });

  it('tells the admin which key the vault wanted when a ciphertext will not open', async () => {
    signedInAs('admin');
    const created = await call<{ id: string; token: string }>(createTokenRoute, { name: 'panel', expiresAt: null });
    await db
      .update(apiTokenSchema)
      .set({ authTag: Buffer.from('not the right tag').toString('base64') })
      .where(eq(apiTokenSchema.id, created.id));

    // The vault wrote this message for this moment: it names the env var and
    // the next step, and knowing them is the difference between fixing it and
    // reading container logs.
    await expect(call(revealPlatformKeyRoute, { tokenId: created.id }))
      .rejects
      .toThrow(/VOCION_CREDENTIAL_VAULT_KEY/);
  });

  it('refuses to reveal a token to somebody who is not an admin', async () => {
    signedInAs('admin');
    const created = await call<{ id: string }>(createTokenRoute, { name: 'panel', expiresAt: null });

    signedInAs('member');

    // Revealing a Vocion token hands over a credential that acts with the owner
    // role, so it is gated exactly like every other route in this router.
    await expect(call(revealPlatformKeyRoute, { tokenId: created.id })).rejects.toThrow();
  });

  it('still opens a revoked key', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });
    await call(revokeTokenRoute, { tokenId: saved.id });

    const revealed = await call(revealPlatformKeyRoute, { tokenId: saved.id });

    expect(revealed).toEqual({ status: 'ok', values: { apiKey: OPENAI_KEY } });
  });

  it('logs the decryption failure as well as showing it', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });
    // A ciphertext that will not open — what a DEK and its data diverging
    // looks like from here.
    await db
      .update(apiTokenSchema)
      .set({ authTag: Buffer.alloc(16).toString('base64') })
      .where(eq(apiTokenSchema.id, saved.id));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // Showing the reason on screen does not excuse the server from recording
      // it: the log line is what an audit reads later, and it is the only copy
      // that survives the admin closing the dialog.
      await expect(call(revealPlatformKeyRoute, { tokenId: saved.id }))
        .rejects
        .toThrow(/could not be decrypted with the current vault key/i);

      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('keeps saying nothing when the failure is not the vault explaining itself', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, {
      name: 'Acme OpenAI',
      platform: 'openai',
      values: { apiKey: OPENAI_KEY },
    });
    // A misconfigured vault, not a failed decryption: the error comes out of
    // the factory, mentions infrastructure, and was written for a log rather
    // than for a person. That one still gets flattened.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('VOCION_CREDENTIAL_VAULT', 'kms');
    vi.stubEnv('VOCION_KMS_KEY_ARN', '');
    resetCredentialVault();

    try {
      await expect(call(revealPlatformKeyRoute, { tokenId: saved.id }))
        .rejects
        .toThrow('Could not read that key.');

      expect(logged).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      resetCredentialVault();
      logged.mockRestore();
    }
  });
});

/** A Zendesk credential as first saved: the OAuth client, no third-party live chat fields. */
const ZENDESK = { subdomain: 'northwind', clientId: 'northwind_vocion', clientSecret: 'zd-oauth-secret-1111' };

/** Save {@link ZENDESK} as an admin and return its row id. */
async function savedZendesk(): Promise<string> {
  signedInAs('admin');
  const saved = await call<{ id: string }>(createPlatformKeyRoute, { name: 'Zendesk — Northwind', platform: 'zendesk', values: ZENDESK });
  return saved.id;
}

describe('updatePlatformKey', () => {
  beforeEach(async () => {
    await db.delete(apiTokenSchema);
    await db.delete(sourceDekSchema);
  });

  it('changes only the fields sent, on the same row, so a source naming it keeps working', async () => {
    const tokenId = await savedZendesk();

    const edited = await call(updatePlatformKeyRoute, {
      tokenId,
      values: { conversationsAppId: 'app_5f2c1e' },
    });

    expect(edited).toEqual({ id: tokenId, keyHint: '…1111' });
    await expect(call(revealPlatformKeyRoute, { tokenId })).resolves.toEqual({
      status: 'ok',
      values: { ...ZENDESK, conversationsAppId: 'app_5f2c1e' },
    });
    expect(await db.select().from(apiTokenSchema)).toHaveLength(1);
  });

  it('refuses a member', async () => {
    const tokenId = await savedZendesk();
    signedInAs('member');

    await expect(call(updatePlatformKeyRoute, { tokenId, values: { conversationsAppId: 'app_5f2c1e' } }))
      .rejects
      .toThrow(/forbidden/i);
  });

  it('refuses an edit that names no field, rather than reporting a save that changed nothing', async () => {
    const tokenId = await savedZendesk();

    await expect(call(updatePlatformKeyRoute, { tokenId, values: {} }))
      .rejects
      .toThrow('Change at least one field before saving.');
  });

  it('passes an emptied optional field through as a clear', async () => {
    const tokenId = await savedZendesk();
    await call(updatePlatformKeyRoute, { tokenId, values: { conversationsAppId: 'app_5f2c1e', conversationsKeyId: 'app_key_77aa' } });

    await call(updatePlatformKeyRoute, { tokenId, values: { conversationsKeyId: '' } });

    await expect(call(revealPlatformKeyRoute, { tokenId })).resolves.toEqual({
      status: 'ok',
      values: { ...ZENDESK, conversationsAppId: 'app_5f2c1e' },
    });
  });

  it('refuses an emptied required field with the registry\'s sentence, and keeps the stored value', async () => {
    const tokenId = await savedZendesk();

    await expect(call(updatePlatformKeyRoute, { tokenId, values: { clientSecret: '' } }))
      .rejects
      .toThrow(/^Enter the /);
    await expect(call(revealPlatformKeyRoute, { tokenId })).resolves.toEqual({ status: 'ok', values: ZENDESK });
  });

  it('says so when the credential was revoked, instead of bringing it back', async () => {
    const tokenId = await savedZendesk();
    await call(revokeTokenRoute, { tokenId });

    await expect(call(updatePlatformKeyRoute, { tokenId, values: { conversationsAppId: 'app_5f2c1e' } }))
      .rejects
      .toThrow('That credential was revoked. Add a new one instead.');
  });

  it('says so when the credential does not exist', async () => {
    signedInAs('admin');

    await expect(call(updatePlatformKeyRoute, { tokenId: 'nosuchcredential', values: { conversationsAppId: 'app_5f2c1e' } }))
      .rejects
      .toThrow('That credential no longer exists.');
  });

  it('shows the registry\'s own sentence for a value that does not fit', async () => {
    const tokenId = await savedZendesk();

    await expect(call(updatePlatformKeyRoute, { tokenId, values: { subdomain: 'not a subdomain!' } }))
      .rejects
      .toThrow(/does not look like a valid Subdomain/);
  });

  it('refuses a model key with a flat sentence: its Save replaces it, and nothing names it by id', async () => {
    signedInAs('admin');
    const saved = await call<{ id: string }>(createPlatformKeyRoute, { name: 'Acme OpenAI', platform: 'openai', values: { apiKey: 'sk-abcdefghijklmnop1234' } });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(call(updatePlatformKeyRoute, { tokenId: saved.id, values: { apiKey: 'sk-zyxwvutsrqponmlk9876' } }))
      .rejects
      .toThrow(/^Could not save the credential\.$/);

    logged.mockRestore();
  });

  it('writes an audit line naming the fields changed and cleared, never their values', async () => {
    const tokenId = await savedZendesk();
    await call(updatePlatformKeyRoute, { tokenId, values: { conversationsAppId: 'app_5f2c1e' } });
    const audit = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await call(updatePlatformKeyRoute, { tokenId, values: { conversationsKeySecret: 'conv-key-secret-2222', conversationsAppId: '' } });

    const line = audit.mock.calls.find(args => args[0] === '[apiTokens.updatePlatformKey] credential edited');

    expect(line?.[1]).toMatchObject({ tokenId, userId: 'usr-1', changed: ['conversationsKeySecret'], cleared: ['conversationsAppId'] });
    expect(JSON.stringify(audit.mock.calls)).not.toContain('conv-key-secret-2222');

    audit.mockRestore();
  });

  it('tells the panel which platforms edit in place: connectors, whether they hold one credential or several', async () => {
    signedInAs('member');
    const options = await call<Array<{ id: string; editsInPlace: boolean }>>(listPlatformsRoute, undefined);
    const byId = new Map(options.map(option => [option.id, option.editsInPlace]));

    expect(byId.get('zendesk')).toBe(true);
    expect(byId.get('strapi')).toBe(true);
    expect(byId.get('openai')).toBe(false);
    expect(byId.get('google-login-app')).toBe(false);
    // QuickBooks logs in only: no field to edit.
    expect(byId.get('quickbooks')).toBe(false);
  });
});
