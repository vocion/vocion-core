/**
 * Editing a connector credential keeps every field the edit left out, and
 * clears a field sent empty (`rotatePlatformCredential`), against PGlite.
 *
 * The bug this pins (AG-3688): an edit used to validate and encrypt only the
 * values the form sent, so a save dropped every field it did not send, and
 * saving only Zendesk's four third-party live chat fields was refused for a missing
 * subdomain, client ID and client secret. Zendesk shows the OAuth client
 * secret once, so adding third-party live chat meant making a new OAuth client.
 *
 * The edit forms open with the stored values filled in and send only the
 * fields that changed, so an empty value is the admin emptying that field.
 */
import { Buffer } from 'node:buffer';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

// Real vault, with a seam: one test needs another save to land between an
// edit's read and its write, every time, and the vault's encrypt is the step
// that sits between them.
const vaultSeam = vi.hoisted(() => ({ beforeEncrypt: null as null | (() => Promise<void>) }));
vi.mock('@/libs/crypto/credentialVault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/crypto/credentialVault')>();
  return {
    ...actual,
    buildCredentialVault: () => {
      const vault = actual.buildCredentialVault();
      return {
        ...vault,
        decrypt: vault.decrypt.bind(vault),
        encrypt: async (...args: Parameters<typeof vault.encrypt>) => {
          if (vaultSeam.beforeEncrypt) {
            await vaultSeam.beforeEncrypt();
          }
          return vault.encrypt(...args);
        },
      };
    },
  };
});

const { db } = await import('@/libs/DB');
const { apiTokenSchema, sourceDekSchema } = await import('@/models/Schema');
const {
  mergeCredentialEdit,
  resolveCredentialById,
  rotatePlatformCredential,
  storeLoginCredential,
  storePlatformKey,
} = await import('@/services/ApiTokenService');
const { CredentialValidationError } = await import('@/libs/platforms/registry');
const { editedFieldNames } = await import('@/libs/platforms/credentialEdit');

const ORG = 'org_credential_edit';

/** A Zendesk credential as first saved: the OAuth client only, no third-party live chat yet. */
const ZENDESK_OAUTH = {
  subdomain: 'northwind',
  clientId: 'northwind_vocion',
  clientSecret: 'zd-oauth-secret-1111',
};

/** The four third-party live chat fields an admin adds later. */
const THIRD_PARTY_LIVE_CHAT_FIELDS = {
  conversationsAppId: 'app_5f2c1e',
  conversationsKeyId: 'app_key_77aa',
  conversationsKeySecret: 'conv-key-secret-2222',
  conversationsWebhookSecret: 'conv-webhook-secret-3333',
};

/** A Strapi credential, for a platform other than the one an edit expects. */
const STRAPI = { baseUrl: 'https://cms.northwind.example', token: 'strapi-token-1111' };

/** A model key's shape, for a platform that is never edited in place. */
const ANTHROPIC_KEY = 'sk-ant-api03-northwindnorthwindnorthwind';

/**
 * The nonce a credential row holds now. It is fresh on every encryption, so an
 * unchanged nonce means nothing was written.
 * @param tokenId - The credential row.
 */
async function nonceOf(tokenId: string): Promise<string | null> {
  const [row] = await db.select({ nonce: apiTokenSchema.nonce }).from(apiTokenSchema).where(eq(apiTokenSchema.id, tokenId));
  return row?.nonce ?? null;
}

async function clearCredentials(): Promise<void> {
  // api_token references source_dek, so credentials go first.
  await db.delete(apiTokenSchema);
  await db.delete(sourceDekSchema);
}

async function storedZendesk(): Promise<string> {
  const stored = await storePlatformKey({ orgId: ORG, name: 'Zendesk — Northwind', platform: 'zendesk', values: ZENDESK_OAUTH });
  return stored.id;
}

beforeEach(async () => {
  vaultSeam.beforeEncrypt = null;
  await clearCredentials();
});

afterAll(clearCredentials);

describe('rotatePlatformCredential keeps the fields an edit leaves out', () => {
  it('adds the third-party live chat fields to a Zendesk credential without asking for the client secret again', async () => {
    const tokenId = await storedZendesk();

    const edited = await rotatePlatformCredential({ orgId: ORG, tokenId, values: THIRD_PARTY_LIVE_CHAT_FIELDS });

    // The hint is drawn from the client secret, which this edit did not touch.
    expect(edited).toEqual({ status: 'ok', keyHint: '…1111' });
    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({
      status: 'ok',
      values: { ...ZENDESK_OAUTH, ...THIRD_PARTY_LIVE_CHAT_FIELDS },
    });
  });

  it('replaces only the field typed in', async () => {
    const tokenId = await storedZendesk();
    await rotatePlatformCredential({ orgId: ORG, tokenId, values: THIRD_PARTY_LIVE_CHAT_FIELDS });

    const edited = await rotatePlatformCredential({ orgId: ORG, tokenId, values: { clientSecret: 'zd-oauth-secret-9999' } });

    expect(edited).toEqual({ status: 'ok', keyHint: '…9999' });
    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({
      status: 'ok',
      values: { ...ZENDESK_OAUTH, ...THIRD_PARTY_LIVE_CHAT_FIELDS, clientSecret: 'zd-oauth-secret-9999' },
    });
  });

  it('clears an optional field sent empty, and keeps every field left out', async () => {
    const tokenId = await storedZendesk();
    await rotatePlatformCredential({ orgId: ORG, tokenId, values: THIRD_PARTY_LIVE_CHAT_FIELDS });

    // Whitespace counts as empty: the server trims what it stores.
    const edited = await rotatePlatformCredential({
      orgId: ORG,
      tokenId,
      values: { conversationsWebhookSecret: '', conversationsKeyId: '   ' },
    });

    expect(edited).toEqual({ status: 'ok', keyHint: '…1111' });

    const { conversationsWebhookSecret: _cleared, conversationsKeyId: _alsoCleared, ...keptThirdPartyLiveChat } = THIRD_PARTY_LIVE_CHAT_FIELDS;

    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({
      status: 'ok',
      values: { ...ZENDESK_OAUTH, ...keptThirdPartyLiveChat },
    });
  });

  it('refuses to clear a required field, naming it, and writes nothing', async () => {
    const tokenId = await storedZendesk();

    await expect(rotatePlatformCredential({ orgId: ORG, tokenId, values: { clientSecret: '' } }))
      .rejects
      .toThrow(CredentialValidationError);
    await expect(rotatePlatformCredential({ orgId: ORG, tokenId, values: { clientSecret: '' } }))
      .rejects
      .toThrow(/^Enter the /);

    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({ status: 'ok', values: ZENDESK_OAUTH });
  });

  it('refuses a credential of another platform than the caller expected, before anything is written', async () => {
    const strapi = await storePlatformKey({ orgId: ORG, name: 'Strapi — Northwind', platform: 'strapi', values: STRAPI });
    const anthropic = await storePlatformKey({ orgId: ORG, name: 'Anthropic', platform: 'anthropic', values: { apiKey: ANTHROPIC_KEY } });
    const before = await nonceOf(strapi.id);

    await expect(rotatePlatformCredential({ orgId: ORG, tokenId: strapi.id, values: { token: 'strapi-token-9999' }, expectedPlatform: 'zendesk' }))
      .rejects
      .toThrow('That credential is not a Zendesk credential, so it cannot be edited here.');
    // A model key is answered the same way, as a refusal a person can read,
    // not as the internal error a caller's own mistake would raise.
    await expect(rotatePlatformCredential({ orgId: ORG, tokenId: anthropic.id, values: { apiKey: ANTHROPIC_KEY }, expectedPlatform: 'zendesk' }))
      .rejects
      .toBeInstanceOf(CredentialValidationError);

    await expect(resolveCredentialById(ORG, strapi.id)).resolves.toEqual({ status: 'ok', values: STRAPI });
    expect(await nonceOf(strapi.id)).toEqual(before);
  });

  it('edits a credential of the platform the caller expected', async () => {
    const tokenId = await storedZendesk();

    await expect(rotatePlatformCredential({ orgId: ORG, tokenId, values: THIRD_PARTY_LIVE_CHAT_FIELDS, expectedPlatform: 'zendesk' }))
      .resolves
      .toEqual({ status: 'ok', keyHint: '…1111' });
  });

  it('validates the merged credential, so an edit that breaks a kept field is refused and nothing changes', async () => {
    const tokenId = await storedZendesk();

    await expect(rotatePlatformCredential({
      orgId: ORG,
      tokenId,
      values: { subdomain: 'not a subdomain!' },
    })).rejects.toBeInstanceOf(CredentialValidationError);

    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({ status: 'ok', values: ZENDESK_OAUTH });
  });

  it('refuses a field the platform does not have, rather than reporting a change that did not happen', async () => {
    const tokenId = await storedZendesk();

    await expect(rotatePlatformCredential({
      orgId: ORG,
      tokenId,
      values: { conversationsAppID: 'app_5f2c1e' },
    })).rejects.toThrow('Zendesk credentials have no field called "conversationsAppID".');

    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({ status: 'ok', values: ZENDESK_OAUTH });
  });

  it('refuses to type fields over a provider login, whose tokens would be dropped', async () => {
    const grant = { accessToken: 'hubspot-access-aaaa', refreshToken: 'hubspot-refresh-bbbb', expiresAt: 1_900_000_000 };
    const login = await storeLoginCredential({ orgId: ORG, platform: 'hubspot', name: 'HubSpot — Northwind', account: 'northwind.example', values: grant, createdBy: 'user_admin' });

    await expect(rotatePlatformCredential({
      orgId: ORG,
      tokenId: login.id,
      values: { token: 'pat-na1-edit-test' },
    })).rejects.toThrow(/is a login, not a pasted key/);

    await expect(resolveCredentialById(ORG, login.id)).resolves.toEqual({ status: 'ok', values: grant });
  });

  it('keeps both of two edits made at the same moment', async () => {
    const tokenId = await storedZendesk();

    // Both read the same stored document before either writes. Without the
    // version check the second write would lay its field over the first
    // read and drop the other edit's field.
    await Promise.all([
      rotatePlatformCredential({ orgId: ORG, tokenId, values: { conversationsAppId: 'app_5f2c1e' } }),
      rotatePlatformCredential({ orgId: ORG, tokenId, values: { conversationsKeyId: 'app_key_77aa' } }),
    ]);

    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({
      status: 'ok',
      values: { ...ZENDESK_OAUTH, conversationsAppId: 'app_5f2c1e', conversationsKeyId: 'app_key_77aa' },
    });
  });

  it('gives up with an error, and writes nothing, when every try finds the credential changed underneath it', async () => {
    const tokenId = await storedZendesk();
    const realVault = (await vi.importActual<typeof import('@/libs/crypto/credentialVault')>('@/libs/crypto/credentialVault')).buildCredentialVault();
    let interruptions = 0;
    vaultSeam.beforeEncrypt = async () => {
      // Another save lands between this edit's read and its write: a real
      // encryption, so the next read still opens, with a fresh nonce.
      interruptions += 1;
      const resaved = await realVault.encrypt(ORG, Buffer.from(JSON.stringify(ZENDESK_OAUTH), 'utf8'));
      await db.update(apiTokenSchema)
        .set(resaved)
        .where(and(eq(apiTokenSchema.orgId, ORG), eq(apiTokenSchema.id, tokenId)));
    };

    await expect(rotatePlatformCredential({ orgId: ORG, tokenId, values: THIRD_PARTY_LIVE_CHAT_FIELDS }))
      .rejects
      .toThrow(/changed under 3 edits in a row/);

    expect(interruptions).toBe(3);
    // Only the interruptions wrote: the edit's own fields never landed.
    await expect(resolveCredentialById(ORG, tokenId)).resolves.toEqual({ status: 'ok', values: ZENDESK_OAUTH });
  });

  it('reports a credential revoked between the read and the write as revoked, not as saved', async () => {
    const tokenId = await storedZendesk();
    vaultSeam.beforeEncrypt = async () => {
      vaultSeam.beforeEncrypt = null;
      await db.update(apiTokenSchema)
        .set({ revokedAt: new Date() })
        .where(and(eq(apiTokenSchema.orgId, ORG), eq(apiTokenSchema.id, tokenId)));
    };

    await expect(rotatePlatformCredential({ orgId: ORG, tokenId, values: THIRD_PARTY_LIVE_CHAT_FIELDS }))
      .resolves
      .toEqual({ status: 'revoked' });
  });
});

describe('mergeCredentialEdit', () => {
  it('carries over only string values, so a stored value of another type cannot reach validation', () => {
    expect(mergeCredentialEdit({ token: 'kept', expiresAt: 1_900_000_000 }, { baseUrl: 'https://cms.example.com' }))
      .toEqual({ token: 'kept', baseUrl: 'https://cms.example.com' });
  });

  it('removes a field sent empty or as whitespace, and keeps a field not sent', () => {
    expect(mergeCredentialEdit(
      { token: 'kept', baseUrl: 'https://cms.example.com', note: 'old' },
      { baseUrl: '', note: '  ' },
    )).toEqual({ token: 'kept' });
  });
});

describe('editedFieldNames', () => {
  it('lists the names of the fields changed and cleared, never their values', () => {
    expect(editedFieldNames({ clientSecret: 'zd-oauth-secret-9999', conversationsKeyId: '', conversationsAppId: '  ' }))
      .toEqual({ changed: ['clientSecret'], cleared: ['conversationsKeyId', 'conversationsAppId'] });
  });
});
