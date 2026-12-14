/**
 * The vault refuses to run against keys of the other kind, against PGlite with
 * KMS faked in memory.
 *
 * Before this check, an install switched from local to kms kept answering —
 * new credentials saved fine — while every credential it already held failed
 * to decrypt, one request at a time, with a message that named neither cause
 * nor fix (vocion-core#204). The check has to fire in both directions, name
 * the way out, and stay silent on a fresh install and a healthy one of either
 * kind.
 */

import type { CredentialVault } from './credentialVault';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { and, gt, isNull, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@aws-sdk/client-kms', () => import('./testing/fakeKms'));

const MASTER_KEY = randomBytes(32).toString('base64');
vi.stubEnv('VOCION_CREDENTIAL_VAULT_KEY', MASTER_KEY);

const { db } = await import('@/libs/DB');
const schema = await import('@/models/Schema');
const { buildCredentialVault, CredentialVaultMismatchError, reportVaultMismatchAtBoot, resetCredentialVault, VaultDecryptionError } = await import('./credentialVault');
const { localVault } = await import('./localVault');
const { kmsDataKeys, kmsVault, resetKmsCache } = await import('./kmsVault');
const { resetFakeKms } = await import('./testing/fakeKms');
const { rewrapLocalCredentialsToKms } = await import('@/services/CredentialVaultRewrap');

const KEY_ARN = 'arn:aws:kms:us-west-2:000000000000:key/00000000-0000-0000-0000-000000000002';
const ORG = 'org_northwind';

/**
 * The vault the environment selects, as a fresh process builds it.
 * @param kind - `VOCION_CREDENTIAL_VAULT`.
 */
function vaultFor(kind: 'local' | 'kms'): CredentialVault {
  vi.stubEnv('VOCION_CREDENTIAL_VAULT', kind);
  if (kind === 'kms') {
    vi.stubEnv('VOCION_KMS_KEY_ARN', KEY_ARN);
  }
  resetCredentialVault();
  resetKmsCache();
  return buildCredentialVault();
}

/**
 * Store a supplied key sealed by `vault`, the way `ApiTokenService` does.
 * @param vault - The vault that seals it.
 * @param id - The row id.
 * @param secret - The value.
 */
async function storeToken(vault: Pick<CredentialVault, 'encrypt'>, id: string, secret: string) {
  const sealed = await vault.encrypt(ORG, Buffer.from(secret));
  await db.insert(schema.apiTokenSchema).values({ id, orgId: ORG, name: id, platform: 'strapi', ...sealed });
  // A day old, as on a running install; see CredentialVaultRewrap.test.ts.
  await db
    .update(schema.sourceDekSchema)
    .set({ createdAt: sql`${schema.sourceDekSchema.createdAt} - interval '1 day'` })
    .where(and(isNull(schema.sourceDekSchema.kmsKeyArn), gt(schema.sourceDekSchema.createdAt, sql`now() - interval '1 hour'`)));
  return sealed;
}

/**
 * Read a stored token back through `vault`.
 * @param vault - The vault reading it.
 * @param id - The row id.
 */
async function readToken(vault: CredentialVault, id: string): Promise<string> {
  const rows = await db.select().from(schema.apiTokenSchema);
  const row = rows.find(r => r.id === id)!;
  return (await vault.decrypt(ORG, row.ciphertext!, row.nonce!, row.authTag!, row.dekId!)).toString('utf8');
}

/**
 * A connector credential sealed by `vault`, the way connector installs store one.
 * @param vault - The vault that seals it.
 */
async function storeSourceCredential(vault: Pick<CredentialVault, 'encrypt'>): Promise<void> {
  const [install] = await db
    .insert(schema.sourceInstallSchema)
    .values({ orgId: ORG, sourceSlug: 'jira', installedBy: 'tester' })
    .returning({ id: schema.sourceInstallSchema.id });
  const sealed = await vault.encrypt(ORG, Buffer.from('{"apiToken":"jira-token"}'));
  await db.insert(schema.sourceCredentialSchema).values({ installId: install!.id, displayName: 'Jira', ...sealed });
}

/**
 * A person's TOTP secret sealed by `vault` under the scope `user:<id>`, as `mfa.ts` does.
 * @param vault - The vault that seals it.
 */
async function storeMfaSecret(vault: Pick<CredentialVault, 'encrypt'>): Promise<void> {
  await db.insert(schema.userSchema).values({ id: 'user_sam', email: 'sam@northwind.example', name: 'Sam' });
  const sealed = await vault.encrypt('user:user_sam', Buffer.from('JBSWY3DPEHPK3PXP'));
  await db.insert(schema.userMfaSchema).values({ userId: 'user_sam', ...sealed });
}

/** Mint the org's KMS data key without storing a credential under it. */
async function mintKmsDataKey(): Promise<number> {
  return (await kmsVault({ kmsKeyArn: KEY_ARN }).encrypt(ORG, Buffer.from('unused'))).dekId;
}

beforeEach(async () => {
  resetFakeKms();
  await db.delete(schema.userMfaSchema);
  await db.delete(schema.apiTokenSchema);
  await db.delete(schema.sourceCredentialSchema);
  await db.delete(schema.sourceInstallSchema);
  await db.delete(schema.userSchema);
  await db.delete(schema.sourceDekSchema);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetCredentialVault();
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe('the vault on an install whose keys match it', () => {
  it('works on a fresh install with no data keys, whichever vault is selected', async () => {
    await expect(vaultFor('local').encrypt(ORG, Buffer.from('x'))).resolves.toMatchObject({ dekId: expect.any(Number) });

    await db.delete(schema.sourceDekSchema);

    await expect(vaultFor('kms').encrypt(ORG, Buffer.from('x'))).resolves.toMatchObject({ dekId: expect.any(Number) });
  });

  it('reads a local install\'s credentials with the local vault', async () => {
    await storeToken(localVault(), 'tok_local', 'local-secret');

    await expect(readToken(vaultFor('local'), 'tok_local')).resolves.toBe('local-secret');
  });

  it('reads a KMS install\'s credentials with the KMS vault', async () => {
    await storeToken(kmsVault({ kmsKeyArn: KEY_ARN }), 'tok_kms', 'kms-secret');

    await expect(readToken(vaultFor('kms'), 'tok_kms')).resolves.toBe('kms-secret');
  });
});

describe('the check on a kms install that holds no local key', () => {
  it('reads no stored ciphertext: there is no key to try on it', async () => {
    await storeToken(kmsVault({ kmsKeyArn: KEY_ARN }), 'tok_kms', 'kms-secret');
    vi.stubEnv('VOCION_CREDENTIAL_VAULT_KEY', '');
    const vault = vaultFor('kms');
    const select = vi.spyOn(db, 'select');

    await vault.encrypt(ORG, Buffer.from('new')).finally(() => vi.stubEnv('VOCION_CREDENTIAL_VAULT_KEY', MASTER_KEY));

    const readCiphertext = select.mock.calls.some(([columns]) => columns !== undefined && 'ciphertext' in columns);
    select.mockRestore();

    expect(readCiphertext).toBe(false);
  });
});

describe('the check at boot', () => {
  it('names a mismatch in the startup log and lets the process start', async () => {
    await storeToken(localVault(), 'tok_local', 'local-secret');
    vaultFor('kms');
    resetCredentialVault();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(reportVaultMismatchAtBoot()).resolves.toBeUndefined();

    const lines = logged.mock.calls.map(([line]) => String(line));
    logged.mockRestore();

    expect(lines).toEqual([expect.stringMatching(/^\[vault\] VOCION_CREDENTIAL_VAULT=kms, but 1 stored credential\(s\)[\s\S]*npm run vault:rewrap-to-kms/)]);
    // Reporting is not passing: the vault still refuses.
    await expect(buildCredentialVault().encrypt(ORG, Buffer.from('new'))).rejects.toBeInstanceOf(CredentialVaultMismatchError);
  });

  it('stays out of the production build, which has no real database', async () => {
    await storeToken(localVault(), 'tok_local', 'local-secret');
    vaultFor('kms');
    resetCredentialVault();
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await reportVaultMismatchAtBoot().finally(() => vi.stubEnv('NEXT_PHASE', ''));

    const lines = logged.mock.calls.length;
    logged.mockRestore();

    expect(lines).toBe(0);
  });

  it('says nothing on a healthy install', async () => {
    await storeToken(localVault(), 'tok_local', 'local-secret');
    vaultFor('local');
    resetCredentialVault();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await reportVaultMismatchAtBoot();

    const lines = logged.mock.calls.length;
    logged.mockRestore();

    expect(lines).toBe(0);
  });
});

describe('the vault on an install whose keys are of the other kind', () => {
  it('refuses kms while credentials are still on a local key, naming the migration', async () => {
    await storeToken(localVault(), 'tok_local', 'local-secret');
    const vault = vaultFor('kms');

    const refused = readToken(vault, 'tok_local');

    await expect(refused).rejects.toBeInstanceOf(CredentialVaultMismatchError);
    await expect(refused).rejects.toThrow(/1 stored credential\(s\)[\s\S]*npm run vault:rewrap-to-kms/);
    // Writes are refused too: a new credential beside stranded ones is the
    // silent half-working state this exists to end.
    await expect(vault.encrypt(ORG, Buffer.from('new'))).rejects.toBeInstanceOf(CredentialVaultMismatchError);
  });

  it('shows its message on screen, as a VaultDecryptionError, with no secret in it', async () => {
    const sealed = await storeToken(localVault(), 'tok_local', 'local-secret');

    const error = await readToken(vaultFor('kms'), 'tok_local').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VaultDecryptionError);
    expect((error as Error).message).not.toContain(sealed.ciphertext);
    expect((error as Error).message).not.toContain(MASTER_KEY);
  });

  it('refuses kms over connector credentials and MFA secrets on a local key, not only supplied keys', async () => {
    await storeSourceCredential(localVault());

    await expect(vaultFor('kms').encrypt(ORG, Buffer.from('new'))).rejects.toThrow(/1 stored credential\(s\)/);

    await db.delete(schema.sourceCredentialSchema);
    await storeMfaSecret(localVault());

    // A stranded TOTP secret locks its person out of signing in.
    await expect(vaultFor('kms').encrypt(ORG, Buffer.from('new'))).rejects.toThrow(/1 stored credential\(s\)/);
  });

  it('refuses kms over a credential the local vault sealed but stamped with a KMS data key', async () => {
    // Switched to kms (which minted a KMS data key), then back to local: the
    // local vault seals with its own key and stamps the org's newest data key.
    await mintKmsDataKey();
    await storeToken(localVault(), 'tok_back', 'saved-after-switching-back');

    expect((await db.select().from(schema.sourceDekSchema)).filter(d => d.kmsKeyArn === null)).toEqual([]);
    await expect(readToken(vaultFor('kms'), 'tok_back')).rejects.toThrow(/1 stored credential\(s\)[\s\S]*npm run vault:rewrap-to-kms/);
  });

  it('refuses local once a credential is sealed under KMS: kms to local is not supported', async () => {
    await storeToken(kmsVault({ kmsKeyArn: KEY_ARN }), 'tok_kms', 'kms-secret');

    await expect(readToken(vaultFor('local'), 'tok_kms')).rejects.toThrow(/kms back to local is not supported[\s\S]*npm run vault:rewrap-to-kms/);
  });

  it('sends the operator one way from either refusal: migrate, then kms', async () => {
    // Both kinds present: kms refuses over tok_local, local over tok_kms. Had
    // the kms refusal said "set it back to local", the two would point at each
    // other and neither would lead anywhere.
    await storeToken(localVault(), 'tok_local', 'local-secret');
    await storeToken(kmsVault({ kmsKeyArn: KEY_ARN }), 'tok_kms', 'kms-secret');

    const onKms = await readToken(vaultFor('kms'), 'tok_local').then(() => null, (e: unknown) => e);
    const onLocal = await readToken(vaultFor('local'), 'tok_kms').then(() => null, (e: unknown) => e);

    for (const refusal of [onKms, onLocal]) {
      expect(refusal).toBeInstanceOf(CredentialVaultMismatchError);
      expect((refusal as Error).message).toMatch(/npm run vault:rewrap-to-kms[\s\S]*VOCION_CREDENTIAL_VAULT=kms/);
      expect((refusal as Error).message).not.toMatch(/VOCION_CREDENTIAL_VAULT( back)? to local|VOCION_CREDENTIAL_VAULT=local/);
    }
  });
});

describe('an install that went from local to kms and back', () => {
  it('keeps working on local while nothing was sealed under KMS', async () => {
    await storeToken(localVault(), 'tok_before', 'saved-before');
    await mintKmsDataKey();
    await storeToken(localVault(), 'tok_after', 'saved-after-switching-back');
    const vault = vaultFor('local');

    await expect(readToken(vault, 'tok_before')).resolves.toBe('saved-before');
    await expect(readToken(vault, 'tok_after')).resolves.toBe('saved-after-switching-back');
  });

  it('reads every credential on kms after the migration, whichever key each was sealed with', async () => {
    await storeToken(localVault(), 'tok_before', 'saved-before');
    await storeToken(kmsVault({ kmsKeyArn: KEY_ARN }), 'tok_kms', 'saved-on-kms');
    await storeToken(localVault(), 'tok_after', 'saved-after-switching-back');

    await expect(readToken(vaultFor('local'), 'tok_kms')).rejects.toBeInstanceOf(CredentialVaultMismatchError);

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));
    const vault = vaultFor('kms');

    expect(report.failed).toEqual([]);
    expect(report.unmovable).toEqual([]);
    await expect(readToken(vault, 'tok_before')).resolves.toBe('saved-before');
    await expect(readToken(vault, 'tok_kms')).resolves.toBe('saved-on-kms');
    await expect(readToken(vault, 'tok_after')).resolves.toBe('saved-after-switching-back');
  });
});

describe('switching local to kms through the migration', () => {
  it('reads every credential after the migration, though the old local key rows remain', async () => {
    await storeToken(localVault(), 'tok_one', 'first-secret');
    await storeToken(localVault(), 'tok_two', 'second-secret');

    await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));
    const vault = vaultFor('kms');

    await expect(readToken(vault, 'tok_one')).resolves.toBe('first-secret');
    await expect(readToken(vault, 'tok_two')).resolves.toBe('second-secret');
    expect((await db.select().from(schema.sourceDekSchema)).filter(d => d.kmsKeyArn === null)).toHaveLength(1);
  });

  it('recovers without a restart when the migration runs after a refusal', async () => {
    await storeToken(localVault(), 'tok_one', 'first-secret');
    const vault = vaultFor('kms');

    await expect(readToken(vault, 'tok_one')).rejects.toBeInstanceOf(CredentialVaultMismatchError);

    await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    await expect(readToken(vault, 'tok_one')).resolves.toBe('first-secret');
  });
});
