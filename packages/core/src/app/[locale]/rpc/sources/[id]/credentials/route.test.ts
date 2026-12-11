/**
 * Reading a stored credential back, which the Edit form does so its token field
 * shows what the source will actually use, and connecting a connector to one.
 *
 * The GET is the only endpoint that hands vault plaintext to a browser, so the
 * gate is the point of those tests: signed in, admin, and a source that belongs
 * to the caller's workspace. The other case worth pinning is a credential that
 * will not decrypt — it must report why rather than answering "none stored",
 * which the form would show as an empty field and the operator would read as
 * "the old token still works".
 *
 * The POST has three paths and they must not blur together: picking a
 * credential the workspace already holds, pasting values for an API-key
 * connector (which stores them as a workspace credential, so the next
 * connector can reuse them), and storing an OAuth grant against the install as
 * before. The link is per connector row, so a workspace running two Strapis
 * can point each at its own credential.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultDecryptionError } from '@/libs/crypto/credentialVault';

vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));
vi.mock('@/services/SourceCredentialService', () => ({
  ConnectorCredentialError: class ConnectorCredentialError extends Error {
    reason: string;
    constructor(reason: string, message: string) {
      super(message);
      this.reason = reason;
    }
  },
  connectorHoldingCredential: vi.fn(),
  CredentialInUseError: class CredentialInUseError extends Error {},
  credentialIdsInUse: vi.fn(),
  credentialInUseMessage: (slug: string) => `The ${slug} connector already uses that credential. Store a separate one for this connector.`,
  getCredentialsForConnector: vi.fn(),
  editCredentialAndLinkSource: vi.fn(),
  linkSourceToStoredCredential: vi.fn(),
  storeCredentialForSource: vi.fn(),
  storedCredentialIdForSource: vi.fn(),
}));
vi.mock('@/services/ApiTokenService', () => ({
  listPlatformCredentials: vi.fn(),
  storePlatformKey: vi.fn(),
}));
vi.mock('@/services/SourceSyncService', () => ({ getSourceById: vi.fn() }));

const { clerkAuth } = await import('@/libs/Auth');
const { listPlatformCredentials, storePlatformKey } = await import('@/services/ApiTokenService');
const {
  connectorHoldingCredential,
  credentialIdsInUse,
  editCredentialAndLinkSource,
  getCredentialsForConnector,
  linkSourceToStoredCredential,
  storeCredentialForSource,
  storedCredentialIdForSource,
} = await import('@/services/SourceCredentialService');
const { getSourceById } = await import('@/services/SourceSyncService');
const { GET, POST } = await import('./route');

const admin = {
  userId: 'user_1',
  orgId: 'org_1',
  accountId: null,
  projectId: 'org_1',
  role: 'admin' as const,
  workspaceRole: 'admin' as const,
  has: () => true,
};

/**
 * Route context for one source id.
 * @param id - The dynamic `[id]` segment.
 */
function context(id: string) {
  return { params: Promise.resolve({ id, locale: 'en' }) };
}

const request = new Request('http://test/rpc/sources/1/credentials');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(clerkAuth).mockResolvedValue(admin);
  vi.mocked(getSourceById).mockResolvedValue({
    id: 1,
    slug: 'kb-strapi',
    kind: 'plugin',
    config: { _connector: 'strapi' },
  });
  vi.mocked(getCredentialsForConnector).mockResolvedValue({ token: 'stored-tok' });
  vi.mocked(storedCredentialIdForSource).mockResolvedValue(null);
  vi.mocked(listPlatformCredentials).mockResolvedValue([]);
  vi.mocked(credentialIdsInUse).mockResolvedValue([]);
  vi.mocked(connectorHoldingCredential).mockResolvedValue(null);
  vi.mocked(storePlatformKey).mockResolvedValue({ id: 'cred_new', keyHint: '…aaaa' });
  vi.mocked(editCredentialAndLinkSource).mockResolvedValue({ status: 'ok', keyHint: '…bbbb' });
  vi.mocked(linkSourceToStoredCredential).mockResolvedValue(undefined);
  vi.mocked(storeCredentialForSource).mockResolvedValue({ installId: 7, credentialId: 11 });
});

/**
 * A POST carrying `body` as JSON.
 * @param body - The request body.
 */
function post(body: unknown): Request {
  return new Request('http://test/rpc/sources/1/credentials', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('GET /rpc/sources/[id]/credentials', () => {
  it('returns the credential this connector points at', async () => {
    vi.mocked(storedCredentialIdForSource).mockResolvedValue('cred_a');

    const res = await GET(request, context('1'));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ credentials: { token: 'stored-tok' } });
    // This connector row's own credential, not the org's Strapi credential in
    // general: a second Strapi connector may name a different one.
    expect(storedCredentialIdForSource).toHaveBeenCalledWith('org_1', 1);
    expect(getCredentialsForConnector).toHaveBeenCalledWith({
      orgId: 'org_1',
      connectorSlug: 'strapi',
      apiTokenId: 'cred_a',
    });
  });

  it('falls back to the source slug when the config has no connector key', async () => {
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'hubspot', kind: 'plugin', config: {} });

    await GET(request, context('1'));

    expect(getCredentialsForConnector).toHaveBeenCalledWith(expect.objectContaining({ connectorSlug: 'hubspot' }));
  });

  it('answers null when nothing is stored', async () => {
    vi.mocked(getCredentialsForConnector).mockResolvedValue(undefined);

    const res = await GET(request, context('1'));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ credentials: null });
  });

  it('refuses a caller with no workspace', async () => {
    vi.mocked(clerkAuth).mockResolvedValue({ ...admin, orgId: null });

    const res = await GET(request, context('1'));

    expect(res.status).toBe(401);
    expect(getCredentialsForConnector).not.toHaveBeenCalled();
  });

  it('refuses a member: only someone who can replace the token may read it', async () => {
    vi.mocked(clerkAuth).mockResolvedValue({ ...admin, role: 'member' });

    const res = await GET(request, context('1'));

    expect(res.status).toBe(403);
    expect(getCredentialsForConnector).not.toHaveBeenCalled();
  });

  it('rejects an id that is not a number', async () => {
    const res = await GET(request, context('abc'));

    expect(res.status).toBe(400);
    expect(getSourceById).not.toHaveBeenCalled();
  });

  it('404s a source outside the caller\'s workspace', async () => {
    vi.mocked(getSourceById).mockResolvedValue(null);

    const res = await GET(request, context('1'));

    expect(res.status).toBe(404);
    expect(getCredentialsForConnector).not.toHaveBeenCalled();
  });

  it('reports a credential that will not decrypt instead of saying none is stored', async () => {
    // `VaultDecryptionError` is the vault promising this sentence is fit to
    // read: it names a cause and a fix and holds no secret. That is the whole
    // reason the type exists, so the message goes through as written.
    vi.mocked(getCredentialsForConnector).mockRejectedValue(
      new VaultDecryptionError(
        'The stored credential could not be decrypted with the current vault key.',
        { cause: new Error('Unsupported state or unable to authenticate data') },
      ),
    );

    const res = await GET(request, context('1'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('could not be decrypted') });
  });

  it('hides the reason when the failure is not one the vault vouched for', async () => {
    // An ordinary Error can carry a constraint detail or a connection string,
    // so the browser gets a fixed sentence and the reason goes to the log.
    const failure = new Error('connect ECONNREFUSED 10.0.0.4:5432');
    vi.mocked(getCredentialsForConnector).mockRejectedValue(failure);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await GET(request, context('1'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Could not read the stored credential.' });
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('could not read credentials for connector'),
      expect.objectContaining({ message: 'connect ECONNREFUSED 10.0.0.4:5432' }),
    );

    logged.mockRestore();
  });
});

describe('GET /rpc/sources/[id]/credentials — credentials to pick from', () => {
  it('offers the credentials the workspace already holds for the platform', async () => {
    // The point of the ticket: a Jira or Strapi key typed once under API
    // credentials is offered here rather than asked for again.
    vi.mocked(listPlatformCredentials).mockResolvedValue([
      { id: 'cred_a', name: 'Strapi — prod', keyHint: '…aaaa', createdAt: new Date(0), expiresAt: null, obtainedVia: 'paste' },
    ]);

    const body = await (await GET(request, context('1'))).json();

    expect(listPlatformCredentials).toHaveBeenCalledWith('org_1', 'strapi');
    expect(body.available).toHaveLength(1);
    expect(body.platform).toBe('strapi');
  });

  it('leaves out a credential another connector already uses', async () => {
    // One credential, one connector. Offering a taken one would put a choice
    // in front of somebody that the link then refuses.
    vi.mocked(listPlatformCredentials).mockResolvedValue([
      { id: 'cred_free', name: 'Strapi — staging', keyHint: '…aaaa', createdAt: new Date(0), expiresAt: null, obtainedVia: 'paste' },
      { id: 'cred_taken', name: 'Strapi — prod', keyHint: '…bbbb', createdAt: new Date(0), expiresAt: null, obtainedVia: 'paste' },
    ]);
    vi.mocked(credentialIdsInUse).mockResolvedValue(['cred_taken']);

    const body = await (await GET(request, context('1'))).json();

    expect(credentialIdsInUse).toHaveBeenCalledWith('org_1', 1);
    expect(body.available.map((credential: { id: string }) => credential.id)).toEqual(['cred_free']);
  });

  it('sends each field\'s help with the field list, for the edit form to show under its label', async () => {
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'zendesk', kind: 'plugin', config: { _connector: 'zendesk' } });

    const body = await (await GET(request, context('1'))).json();
    const helpByField = Object.fromEntries(
      (body.fields as { name: string; help: string | null }[]).map(field => [field.name, field.help]),
    );

    expect(body.platform).toBe('zendesk');
    expect(helpByField.conversationsKeySecret).toBe('Third-party live chat only. Zendesk shows it once; a lost secret means making a new key.');
    // A field the registry gives no help sends null, so the form shows none.
    expect(helpByField.subdomain).toBeNull();
  });

  it('says which credential the connector currently points at', async () => {
    vi.mocked(storedCredentialIdForSource).mockResolvedValue('cred_a');

    const body = await (await GET(request, context('1'))).json();

    expect(body.linkedCredentialId).toBe('cred_a');
  });

  it('offers nothing to pick for a connector with no credential platform', async () => {
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'web', kind: 'plugin', config: {} });

    const body = await (await GET(request, context('1'))).json();

    expect(listPlatformCredentials).not.toHaveBeenCalled();
    expect(body.platform).toBeNull();
    expect(body.available).toEqual([]);
  });

  it('names a broken credential rather than reporting a plain failure', async () => {
    const { ConnectorCredentialError } = await import('@/services/SourceCredentialService');
    vi.mocked(getCredentialsForConnector).mockRejectedValue(
      new ConnectorCredentialError('revoked', 'The Strapi credential this connector uses was revoked.'),
    );

    const res = await GET(request, context('1'));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      credentials: null,
      credentialBroken: 'revoked',
      error: expect.stringContaining('was revoked'),
    });
  });
});

describe('POST /rpc/sources/[id]/credentials', () => {
  it('points this connector at a credential the workspace already holds', async () => {
    const res = await POST(post({ apiTokenId: 'cred_a' }), context('1'));

    expect(res.status).toBe(200);
    // The connector row, by id — so a second Strapi connector picking another
    // credential does not move this one.
    expect(linkSourceToStoredCredential).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org_1',
      sourceId: 1,
      connectorSlug: 'strapi',
      apiTokenId: 'cred_a',
    }));
    // Nothing was pasted, so nothing may be stored.
    expect(storePlatformKey).not.toHaveBeenCalled();
  });

  it('stores pasted values as a workspace credential, then links this connector', async () => {
    // This is what puts a key pasted during connector setup into the
    // credentials list, where the next connector can reuse it.
    const res = await POST(post({
      credentials: { baseUrl: 'https://cms.example.com', token: 'strapi-token' },
      credentialName: 'Strapi — prod',
    }), context('1'));

    expect(res.status).toBe(200);
    expect(storePlatformKey).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org_1',
      platform: 'strapi',
      name: 'Strapi — prod',
      values: { baseUrl: 'https://cms.example.com', token: 'strapi-token' },
    }));
    expect(linkSourceToStoredCredential).toHaveBeenCalledWith(expect.objectContaining({ apiTokenId: 'cred_new' }));
    expect(storeCredentialForSource).not.toHaveBeenCalled();
  });

  it('names the credential after its platform and connector when nobody supplied a name', async () => {
    await POST(post({ credentials: { token: 'strapi-token' } }), context('1'));

    expect(storePlatformKey).toHaveBeenCalledWith(expect.objectContaining({ name: 'Strapi — kb-strapi' }));
  });

  it('stores a Slack bot token as a workspace credential, not on the install', async () => {
    // Slack gained a platform, so its key goes where the other four already do.
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'slack', kind: 'plugin', config: {} });

    const res = await POST(post({ credentials: { token: 'xoxb-1' } }), context('1'));

    expect(res.status).toBe(200);
    expect(storePlatformKey).toHaveBeenCalledWith(expect.objectContaining({ platform: 'slack' }));
    expect(storeCredentialForSource).not.toHaveBeenCalled();
  });

  it('stores a Gmail credential against the shared Google platform', async () => {
    // One credential serves every Google connector, so a Gmail source stores a
    // `google` row rather than a `gmail` one.
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'gmail', kind: 'plugin', config: {} });

    const res = await POST(post({
      credentials: { clientId: 'client-1', clientSecret: 'secret-1', refreshToken: 'refresh-1' },
    }), context('1'));

    expect(res.status).toBe(200);
    expect(storePlatformKey).toHaveBeenCalledWith(expect.objectContaining({ platform: 'google' }));
  });

  it('stores a Zoom app as a workspace credential', async () => {
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'zoom', kind: 'plugin', config: {} });

    const res = await POST(post({
      credentials: { accountId: 'acct-1', clientId: 'client-1', clientSecret: 'secret-1' },
    }), context('1'));

    expect(res.status).toBe(200);
    expect(storePlatformKey).toHaveBeenCalledWith(expect.objectContaining({ platform: 'zoom' }));
  });

  it('stores a credential against the install itself when the connector has no platform', async () => {
    // A plugin-registered connector the platform registry does not know keeps
    // its credential on the install, the way every connector used to.
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'web', kind: 'plugin', config: {} });

    const res = await POST(post({ credentials: { token: 'unused-1' } }), context('1'));

    expect(res.status).toBe(200);
    expect(storeCredentialForSource).toHaveBeenCalledWith(expect.objectContaining({ sourceSlug: 'web' }));
    expect(storePlatformKey).not.toHaveBeenCalled();
  });

  it('shows the vault\'s own reason when storing against the install fails', async () => {
  // The vault authored this sentence for a person to read, so it survives
  // the flattening the sibling branches apply to everything else.
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'web', kind: 'plugin', config: {} });
    vi.mocked(storeCredentialForSource).mockRejectedValue(
      new VaultDecryptionError('The stored credential could not be decrypted with the current vault key.'),
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await POST(post({ credentials: { token: 'unused-1' } }), context('1'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('could not be decrypted') });

    logged.mockRestore();
  });

  it('hides a store failure the vault did not vouch for', async () => {
  // Without the gate this returned `err.message` verbatim. In production a
  // missing vault key makes that message the operator's remediation steps —
  // env-var names and a KMS ARN — handed to whoever clicked Save.
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'web', kind: 'plugin', config: {} });
    vi.mocked(storeCredentialForSource).mockRejectedValue(
      new Error('VOCION_CREDENTIAL_VAULT_KEY is not set. Set it to 32 base64-encoded random bytes'),
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await POST(post({ credentials: { token: 'unused-1' } }), context('1'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ error: 'Could not save the credential.' });
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('could not store install credential'),
      expect.objectContaining({ message: expect.stringContaining('VOCION_CREDENTIAL_VAULT_KEY is not set') }),
    );

    logged.mockRestore();
  });

  it('refuses a body with neither a picked credential nor any values', async () => {
    const res = await POST(post({ credentials: {} }), context('1'));

    expect(res.status).toBe(400);
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });

  it('reports why a picked credential could not be used', async () => {
    const { ConnectorCredentialError } = await import('@/services/SourceCredentialService');
    vi.mocked(linkSourceToStoredCredential).mockRejectedValue(
      new ConnectorCredentialError('missing', 'That credential does not exist, or has been revoked.'),
    );

    const res = await POST(post({ apiTokenId: 'cred_gone' }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('does not exist') });
  });

  it('says a credential is already in use rather than failing silently', async () => {
    const { CredentialInUseError } = await import('@/services/SourceCredentialService');
    vi.mocked(linkSourceToStoredCredential).mockRejectedValue(
      new CredentialInUseError('The strapi-staging connector already uses that credential. Store a separate one for this connector.'),
    );

    const res = await POST(post({ apiTokenId: 'cred_taken' }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('already uses that credential'),
    });
  });

  it('hides a failure that is not the caller\'s to fix', async () => {
    // A constraint detail or a KMS error must not travel to a browser.
    vi.mocked(storePlatformKey).mockRejectedValue(new Error('kms: AccessDeniedException for key arn:aws:kms:…'));

    const res = await POST(post({ credentials: { token: 'strapi-token' } }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Could not save the credential.' });
  });

  it('refuses a member: only an admin may set a credential', async () => {
    vi.mocked(clerkAuth).mockResolvedValue({ ...admin, role: 'member' });

    const res = await POST(post({ apiTokenId: 'cred_a' }), context('1'));

    expect(res.status).toBe(403);
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });
});

describe('POST /rpc/sources/[id]/credentials — rotation', () => {
  it('rotates the named credential in place, keeping its id', async () => {
    // Every connector pointing at this credential resolves through its id, so
    // storing a replacement row would leave them all on the old key.
    const res = await POST(post({
      apiTokenId: 'cred_a',
      credentials: { baseUrl: 'https://cms.example.com', token: 'rotated' },
    }), context('1'));

    expect(res.status).toBe(200);
    expect(editCredentialAndLinkSource).toHaveBeenCalledWith({
      orgId: 'org_1',
      sourceId: 1,
      connectorSlug: 'strapi',
      apiTokenId: 'cred_a',
      values: { baseUrl: 'https://cms.example.com', token: 'rotated' },
      expectedPlatform: 'strapi',
    });
    expect(storePlatformKey).not.toHaveBeenCalled();
  });

  it('passes an emptied field through as empty, which clears it, and trims the rest', async () => {
    // The dialog sends only the fields that changed, so an empty value is the
    // admin emptying that field. Dropping it here would keep the old value and
    // report a save that did not happen.
    await POST(post({
      apiTokenId: 'cred_a',
      credentials: { baseUrl: '   ', token: ' rotated ' },
    }), context('1'));

    expect(editCredentialAndLinkSource).toHaveBeenCalledWith({
      orgId: 'org_1',
      sourceId: 1,
      connectorSlug: 'strapi',
      apiTokenId: 'cred_a',
      values: { baseUrl: '', token: 'rotated' },
      expectedPlatform: 'strapi',
    });
  });

  it('only links when the picked credential comes with no fields at all', async () => {
    await POST(post({ apiTokenId: 'cred_a', credentials: {} }), context('1'));

    expect(editCredentialAndLinkSource).not.toHaveBeenCalled();
    expect(linkSourceToStoredCredential).toHaveBeenCalledWith(expect.objectContaining({ apiTokenId: 'cred_a' }));
  });

  it('answers a credential of another platform with a 400 and writes nothing', async () => {
    // The service refuses before decrypting or writing; the route must turn
    // that into a refusal the person can read, and must not link.
    const { CredentialValidationError } = await import('@/libs/platforms/registry');
    vi.mocked(editCredentialAndLinkSource).mockRejectedValue(
      new CredentialValidationError('That credential is not a Strapi credential, so it cannot be edited here.'),
    );

    const res = await POST(post({ apiTokenId: 'cred_zendesk', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'That credential is not a Strapi credential, so it cannot be edited here.' });
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });

  it('refuses an edit for a connector with no credential platform, before anything is read', async () => {
    vi.mocked(getSourceById).mockResolvedValue({ id: 1, slug: 'web', kind: 'plugin', config: {} });

    const res = await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(400);
    expect(editCredentialAndLinkSource).not.toHaveBeenCalled();
    expect(connectorHoldingCredential).not.toHaveBeenCalled();
  });

  it('writes an audit line naming the fields changed and cleared, never their values', async () => {
    const audit = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated-secret-value', baseUrl: '' } }), context('1'));

    const line = audit.mock.calls.find(args => args[0] === '[rpc/sources/credentials] credential edited');

    expect(line?.[1]).toEqual({
      orgId: 'org_1',
      userId: 'user_1',
      tokenId: 'cred_a',
      sourceId: 1,
      changed: ['token'],
      cleared: ['baseUrl'],
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain('rotated-secret-value');

    audit.mockRestore();
  });

  it('writes no audit line when the edit did not land', async () => {
    vi.mocked(editCredentialAndLinkSource).mockResolvedValue({ status: 'revoked' });
    const audit = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(audit.mock.calls.some(args => args[0] === '[rpc/sources/credentials] credential edited')).toBe(false);

    audit.mockRestore();
  });

  it('edits and links through the one call that does both or neither', async () => {
    // A separate link after the edit could fail with the new values already
    // saved, behind a message saying the save failed.
    const res = await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(200);
    expect(editCredentialAndLinkSource).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 1, apiTokenId: 'cred_a' }));
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });

  it('edits when the only field sent is one being emptied', async () => {
    // Emptying one optional field is a whole edit. Counting only non-empty
    // values would take it for a bare pick, link, and report a clear that
    // never happened.
    await POST(post({ apiTokenId: 'cred_a', credentials: { baseUrl: '' } }), context('1'));

    expect(editCredentialAndLinkSource).toHaveBeenCalledWith(expect.objectContaining({ values: { baseUrl: '' } }));
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });

  it('shows why the link refused, and says the edit did not happen', async () => {
    const { ConnectorCredentialError } = await import('@/services/SourceCredentialService');
    vi.mocked(editCredentialAndLinkSource).mockRejectedValue(
      new ConnectorCredentialError('missing', 'That credential does not exist, or has been revoked.'),
    );

    const res = await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'That credential does not exist, or has been revoked.' });
  });

  it('shows the vault\'s own reason when the stored credential will not open', async () => {
    vi.mocked(editCredentialAndLinkSource).mockRejectedValue(
      new VaultDecryptionError('The stored credential could not be decrypted. Store it again.'),
    );

    const res = await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'The stored credential could not be decrypted. Store it again.' });
  });

  it('hides an edit failure nobody vouched for', async () => {
    vi.mocked(editCredentialAndLinkSource).mockRejectedValue(new Error('duplicate key value violates unique constraint "api_token_pkey"'));

    const res = await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'Could not save the credential.' });
  });

  it('refuses before rotating a credential another connector uses', async () => {
    // Order matters more than the message here. Rotating first would replace
    // the value that other connector depends on, and only then refuse to hand
    // the credential over — leaving it on a key nobody chose for it.
    vi.mocked(connectorHoldingCredential).mockResolvedValue('strapi-staging');

    const res = await POST(post({
      apiTokenId: 'cred_taken',
      credentials: { baseUrl: 'https://cms.example.com', token: 'rotated' },
    }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('already uses that credential') });
    expect(editCredentialAndLinkSource).not.toHaveBeenCalled();
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });

  it('asks about the credential excluding the connector doing the asking', async () => {
    // Re-saving the form without changing the pick is a rotation, not two
    // connectors competing.
    await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(connectorHoldingCredential).toHaveBeenCalledWith('org_1', 'cred_a', 1);
  });

  it('refuses to rotate a revoked credential back into service', async () => {
    vi.mocked(editCredentialAndLinkSource).mockResolvedValue({ status: 'revoked' });

    const res = await POST(post({ apiTokenId: 'cred_a', credentials: { token: 'rotated' } }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('revoked') });
    expect(linkSourceToStoredCredential).not.toHaveBeenCalled();
  });

  it('reports a rotation the platform rejected, in the words the person can act on', async () => {
    const { CredentialValidationError } = await import('@/libs/platforms/registry');
    vi.mocked(editCredentialAndLinkSource).mockRejectedValue(
      new CredentialValidationError('That does not look like a valid Instance URL — it starts with http:// or https://.'),
    );

    const res = await POST(post({
      apiTokenId: 'cred_a',
      credentials: { baseUrl: 'cms.example.com', token: 'rotated' },
    }), context('1'));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('Instance URL') });
  });
});
