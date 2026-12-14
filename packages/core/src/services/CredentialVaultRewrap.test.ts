/**
 * Moving a local-vault install's credentials onto KMS, against PGlite with KMS
 * faked in memory (`libs/crypto/testing/fakeKms.ts`).
 *
 * The bug this guards (vocion-core#204): flipping VOCION_CREDENTIAL_VAULT from
 * local to kms left every stored credential unreadable, because the KMS vault
 * hands a local DEK row's raw master key to KMS Decrypt. The migration has to
 * leave every credential readable through the KMS vault, write nothing the
 * second time, and never leave an org half-moved.
 */

import type { Buffer as BufferType } from 'node:buffer';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ failOnCall: 0, calls: 0 }));

vi.mock('@/libs/DB');
vi.mock('@aws-sdk/client-kms', () => import('@/libs/crypto/testing/fakeKms'));
vi.mock('@/libs/crypto/credentialVault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/crypto/credentialVault')>();
  return {
    ...actual,
    // Throws on the Nth encryption once armed, to fail an org partway through.
    aesEncrypt: (key: BufferType, plaintext: BufferType) => {
      if (fault.failOnCall > 0) {
        fault.calls += 1;
        if (fault.calls === fault.failOnCall) {
          throw new Error('simulated failure while re-encrypting');
        }
      }
      return actual.aesEncrypt(key, plaintext);
    },
  };
});

const MASTER_KEY = randomBytes(32);
vi.stubEnv('VOCION_CREDENTIAL_VAULT_KEY', MASTER_KEY.toString('base64'));

const { db } = await import('@/libs/DB');
const schema = await import('@/models/Schema');
const { aesEncrypt } = await import('@/libs/crypto/credentialVault');
const { localVault } = await import('@/libs/crypto/localVault');
const { kmsDataKeys, kmsVault, resetKmsCache } = await import('@/libs/crypto/kmsVault');
const { resetFakeKms } = await import('@/libs/crypto/testing/fakeKms');
const { rewrapLocalCredentialsToKms } = await import('@/services/CredentialVaultRewrap');

const KEY_ARN = 'arn:aws:kms:us-west-2:000000000000:key/00000000-0000-0000-0000-000000000001';
const NORTHWIND = 'org_northwind';
const KESTREL = 'org_kestrel';
const SAM = 'user_sam';

type Table = 'api_token' | 'source_credential' | 'user_mfa';
type StoredRow = { table: Table; rowId: string; dekId: number; ciphertext: string; nonce: string; authTag: string };

let tokenSeq = 0;

/**
 * Date the local DEKs a day back, as on any install that has been running.
 *
 * `source_dek_org_active_idx` is unique on (org, created_at), and PGlite's
 * clock is coarse enough that a KMS DEK minted in the same test can land on
 * the local one's timestamp — a collision a real install, whose local DEK is
 * days old, cannot have.
 */
async function ageLocalDeks(): Promise<void> {
  await db
    .update(schema.sourceDekSchema)
    .set({ createdAt: sql`${schema.sourceDekSchema.createdAt} - interval '1 day'` })
    .where(and(isNull(schema.sourceDekSchema.kmsKeyArn), gt(schema.sourceDekSchema.createdAt, sql`now() - interval '1 hour'`)));
}

/**
 * A supplied key stored the way the app stores one under the local vault.
 * @param orgId - The workspace.
 * @param plaintext - The secret.
 */
async function storeApiToken(orgId: string, plaintext: string): Promise<string> {
  const sealed = await localVault().encrypt(orgId, Buffer.from(plaintext));
  tokenSeq += 1;
  const id = `tok_${tokenSeq}`;
  await db.insert(schema.apiTokenSchema).values({ id, orgId, name: `Strapi ${tokenSeq}`, platform: 'strapi', ...sealed });
  await ageLocalDeks();
  return id;
}

/**
 * A connector credential stored under the local vault.
 * @param orgId - The workspace.
 * @param plaintext - The credential document.
 */
async function storeSourceCredential(orgId: string, plaintext: string): Promise<string> {
  const [install] = await db
    .insert(schema.sourceInstallSchema)
    .values({ orgId, sourceSlug: `jira-${tokenSeq++}`, installedBy: 'tester' })
    .returning({ id: schema.sourceInstallSchema.id });
  const sealed = await localVault().encrypt(orgId, Buffer.from(plaintext));
  const [row] = await db
    .insert(schema.sourceCredentialSchema)
    .values({ installId: install!.id, displayName: 'Jira', ...sealed })
    .returning({ id: schema.sourceCredentialSchema.id });
  await ageLocalDeks();
  return String(row!.id);
}

/**
 * A person's TOTP secret, sealed under the scope `user:<id>` as `mfa.ts` does.
 * @param plaintext - The secret.
 */
async function storeMfaSecret(plaintext: string): Promise<void> {
  await db.insert(schema.userSchema).values({ id: SAM, email: 'sam@northwind.example', name: 'Sam' });
  const sealed = await localVault().encrypt(`user:${SAM}`, Buffer.from(plaintext));
  await db.insert(schema.userMfaSchema).values({ userId: SAM, ...sealed });
  await ageLocalDeks();
}

/** Every stored credential row, in a stable order. */
async function storedRows(): Promise<StoredRow[]> {
  const tokens = await db.select().from(schema.apiTokenSchema);
  const credentials = await db.select().from(schema.sourceCredentialSchema);
  const mfa = await db.select().from(schema.userMfaSchema);
  const rows: StoredRow[] = [
    ...tokens.map(t => ({ table: 'api_token' as const, rowId: t.id, dekId: t.dekId!, ciphertext: t.ciphertext!, nonce: t.nonce!, authTag: t.authTag! })),
    ...credentials.map(c => ({ table: 'source_credential' as const, rowId: String(c.id), dekId: c.dekId, ciphertext: c.ciphertext, nonce: c.nonce, authTag: c.authTag })),
    ...mfa.map(m => ({ table: 'user_mfa' as const, rowId: m.userId, dekId: m.dekId, ciphertext: m.ciphertext, nonce: m.nonce, authTag: m.authTag })),
  ];
  return rows.sort((a, b) => `${a.table}:${a.rowId}`.localeCompare(`${b.table}:${b.rowId}`));
}

/**
 * The row's plaintext as a freshly started KMS install reads it.
 * @param row - The stored row.
 */
async function readThroughKms(row: StoredRow): Promise<string> {
  resetKmsCache();
  const plain = await kmsVault({ kmsKeyArn: KEY_ARN }).decrypt('ignored', row.ciphertext, row.nonce, row.authTag, row.dekId);
  return plain.toString('utf8');
}

/**
 * The KMS-wrapped DEK rows an org holds.
 * @param orgId - The org.
 */
async function kmsDeksOf(orgId: string) {
  return db
    .select({ id: schema.sourceDekSchema.id })
    .from(schema.sourceDekSchema)
    .where(and(eq(schema.sourceDekSchema.orgId, orgId), isNotNull(schema.sourceDekSchema.kmsKeyArn)));
}

/**
 * The stored row with that id.
 * @param table - Its table.
 * @param rowId - Its id.
 */
async function row(table: Table, rowId: string): Promise<StoredRow> {
  const found = (await storedRows()).find(r => r.table === table && r.rowId === rowId);
  if (!found) {
    throw new Error(`no ${table} row ${rowId}`);
  }
  return found;
}

beforeEach(async () => {
  fault.failOnCall = 0;
  fault.calls = 0;
  resetFakeKms();
  resetKmsCache();
  await db.delete(schema.userMfaSchema);
  await db.delete(schema.apiTokenSchema);
  await db.delete(schema.sourceCredentialSchema);
  await db.delete(schema.sourceInstallSchema);
  await db.delete(schema.userSchema);
  await db.delete(schema.sourceDekSchema);
});

describe('rewrapLocalCredentialsToKms', () => {
  it('moves every credential in all three tables so the KMS vault reads each one back', async () => {
    const tokenId = await storeApiToken(NORTHWIND, 'strapi-token-one');
    const credentialId = await storeSourceCredential(NORTHWIND, '{"apiToken":"jira-token"}');
    await storeMfaSecret('JBSWY3DPEHPK3PXP');
    const localDekIds = (await db.select({ id: schema.sourceDekSchema.id }).from(schema.sourceDekSchema)).map(d => d.id);

    // The bug: before the move, the KMS vault cannot read a local credential.
    await expect(readThroughKms(await row('api_token', tokenId))).rejects.toThrow(/customer master key/);

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report.failed).toEqual([]);
    expect(report.unmovable).toEqual([]);
    expect(report.rewrapped.map(o => [o.orgId, o.moved, o.createdDek])).toEqual([
      [NORTHWIND, { api_token: 1, source_credential: 1, user_mfa: 0 }, true],
      [`user:${SAM}`, { api_token: 0, source_credential: 0, user_mfa: 1 }, true],
    ]);
    await expect(readThroughKms(await row('api_token', tokenId))).resolves.toBe('strapi-token-one');
    await expect(readThroughKms(await row('source_credential', credentialId))).resolves.toBe('{"apiToken":"jira-token"}');
    await expect(readThroughKms(await row('user_mfa', SAM))).resolves.toBe('JBSWY3DPEHPK3PXP');

    // The old local DEK rows stay, so a bad run is recoverable.
    const remaining = (await db.select({ id: schema.sourceDekSchema.id }).from(schema.sourceDekSchema)).map(d => d.id);

    expect(remaining).toEqual(expect.arrayContaining(localDekIds));
  });

  it('writes nothing the second time', async () => {
    await storeApiToken(NORTHWIND, 'strapi-token-one');
    await storeSourceCredential(KESTREL, '{"apiToken":"jira-token"}');
    await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));
    const rowsAfterFirst = await storedRows();
    const deksAfterFirst = await db.select().from(schema.sourceDekSchema);

    const second = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(second.rewrapped).toEqual([]);
    expect(second.skippedOrgs).toBe(2);
    expect(await storedRows()).toEqual(rowsAfterFirst);
    expect(await db.select().from(schema.sourceDekSchema)).toEqual(deksAfterFirst);
  });

  it('leaves an org wholly on its old key when re-encryption throws partway, and moves the others', async () => {
    // Orgs run in id order, so Kestrel's second row is the second encryption.
    await storeApiToken(KESTREL, 'kestrel-one');
    await storeApiToken(KESTREL, 'kestrel-two');
    const northwindToken = await storeApiToken(NORTHWIND, 'northwind-one');
    const kestrelBefore = (await storedRows()).filter(r => r.rowId !== northwindToken);
    fault.failOnCall = 2;

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report.failed).toEqual([{ orgId: KESTREL, errorName: 'Error' }]);
    expect((await storedRows()).filter(r => r.rowId !== northwindToken)).toEqual(kestrelBefore);
    expect(await kmsDeksOf(KESTREL)).toEqual([]);
    await expect(readThroughKms(await row('api_token', northwindToken))).resolves.toBe('northwind-one');

    // Recoverable: once the fault is gone the next run moves Kestrel too.
    fault.failOnCall = 0;
    const retry = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(retry.rewrapped.map(o => o.orgId)).toEqual([KESTREL]);
    await expect(readThroughKms(await row('api_token', kestrelBefore[1]!.rowId))).resolves.toMatch(/^kestrel-/);
  });

  it('reports a credential no key opens and leaves it untouched, moving the rest of its org', async () => {
    const readable = await storeApiToken(NORTHWIND, 'northwind-one');
    const dekId = (await row('api_token', readable)).dekId;
    const lost = aesEncrypt(randomBytes(32), Buffer.from('sealed under a key nobody kept'));
    await db.insert(schema.apiTokenSchema).values({
      id: 'tok_lost',
      orgId: NORTHWIND,
      name: 'Strapi lost',
      platform: 'strapi',
      dekId,
      ciphertext: lost.ciphertext.toString('base64'),
      nonce: lost.nonce.toString('base64'),
      authTag: lost.authTag.toString('base64'),
    });
    const lostBefore = await row('api_token', 'tok_lost');

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report.unmovable).toEqual([{ orgId: NORTHWIND, table: 'api_token', rowId: 'tok_lost', dekId }]);
    expect(await row('api_token', 'tok_lost')).toEqual(lostBefore);
    await expect(readThroughKms(await row('api_token', readable))).resolves.toBe('northwind-one');
  });

  it('opens a credential saved after VOCION_CREDENTIAL_VAULT_KEY changed, as the local vault does', async () => {
    // The DEK row holds the key it was created with; the local vault encrypts
    // with whatever the variable holds now.
    const [dek] = await db
      .insert(schema.sourceDekSchema)
      .values({ orgId: NORTHWIND, kmsKeyArn: null, wrappedDek: randomBytes(32).toString('base64') })
      .returning({ id: schema.sourceDekSchema.id });
    await ageLocalDeks();
    const sealed = aesEncrypt(MASTER_KEY, Buffer.from('saved under the current key'));
    await db.insert(schema.apiTokenSchema).values({
      id: 'tok_current',
      orgId: NORTHWIND,
      name: 'Strapi current',
      platform: 'strapi',
      dekId: dek!.id,
      ciphertext: sealed.ciphertext.toString('base64'),
      nonce: sealed.nonce.toString('base64'),
      authTag: sealed.authTag.toString('base64'),
    });

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report.unmovable).toEqual([]);
    await expect(readThroughKms(await row('api_token', 'tok_current'))).resolves.toBe('saved under the current key');
  });

  it('moves an org that already switched once onto the KMS key it already has', async () => {
    const old = await storeApiToken(NORTHWIND, 'saved before the switch');
    // The #204 install: switched to kms, saved a new credential, which minted
    // a KMS DEK, and left the old one stranded.
    const sealedNew = await kmsVault({ kmsKeyArn: KEY_ARN }).encrypt(NORTHWIND, Buffer.from('saved after the switch'));

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report.rewrapped).toEqual([
      { orgId: NORTHWIND, dekId: sealedNew.dekId, createdDek: false, moved: { api_token: 1, source_credential: 0, user_mfa: 0 } },
    ]);
    expect(await kmsDeksOf(NORTHWIND)).toHaveLength(1);
    await expect(readThroughKms(await row('api_token', old))).resolves.toBe('saved before the switch');
  });

  it('moves what the local vault sealed onto a KMS data key after a switch back, and leaves KMS-sealed rows alone', async () => {
    // local -> kms -> local: the local vault seals with its own key but stamps
    // the org's newest data key, which is now the KMS one.
    const before = await storeApiToken(NORTHWIND, 'saved before the switch');
    const onKms = await kmsVault({ kmsKeyArn: KEY_ARN }).encrypt(NORTHWIND, Buffer.from('saved on kms'));
    await db.insert(schema.apiTokenSchema).values({ id: 'tok_kms', orgId: NORTHWIND, name: 'Strapi kms', platform: 'strapi', ...onKms });
    const back = await storeApiToken(NORTHWIND, 'saved after switching back');
    const kmsSealed = await row('api_token', 'tok_kms');

    expect((await row('api_token', back)).dekId).toBe(onKms.dekId);

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report).toEqual({
      rewrapped: [{ orgId: NORTHWIND, dekId: onKms.dekId, createdDek: false, moved: { api_token: 2, source_credential: 0, user_mfa: 0 } }],
      unmovable: [],
      failed: [],
      skippedOrgs: 0,
    });
    expect(await row('api_token', 'tok_kms')).toEqual(kmsSealed);
    await expect(readThroughKms(await row('api_token', before))).resolves.toBe('saved before the switch');
    await expect(readThroughKms(await row('api_token', back))).resolves.toBe('saved after switching back');

    const rowsAfterFirst = await storedRows();
    const second = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(second.rewrapped).toEqual([]);
    expect(await storedRows()).toEqual(rowsAfterFirst);
  });

  it('moves every row of an org larger than one page', async () => {
    const first = await storeApiToken(NORTHWIND, 'secret-0');
    const { dekId } = await row('api_token', first);
    const total = 1201;
    const rest = Array.from({ length: total - 1 }, (_, i) => {
      const sealed = aesEncrypt(MASTER_KEY, Buffer.from(`secret-${i + 1}`));
      return {
        id: `tok_bulk_${String(i).padStart(4, '0')}`,
        orgId: NORTHWIND,
        name: `Strapi bulk ${i}`,
        platform: 'strapi',
        dekId,
        ciphertext: sealed.ciphertext.toString('base64'),
        nonce: sealed.nonce.toString('base64'),
        authTag: sealed.authTag.toString('base64'),
      };
    });
    await db.insert(schema.apiTokenSchema).values(rest);

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));

    expect(report.rewrapped.map(o => o.moved.api_token)).toEqual([total]);
    expect((await storedRows()).filter(r => r.dekId === dekId)).toEqual([]);
    await expect(readThroughKms(await row('api_token', 'tok_bulk_1199'))).resolves.toBe('secret-1200');
  });

  it('reports ids and counts, never a key, ciphertext or plaintext', async () => {
    const id = await storeApiToken(NORTHWIND, 'very-secret-value');
    const before = await row('api_token', id);

    const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn: KEY_ARN }));
    const printed = JSON.stringify(report);
    const after = await row('api_token', id);

    for (const secret of ['very-secret-value', MASTER_KEY.toString('base64'), before.ciphertext, after.ciphertext]) {
      expect(printed).not.toContain(secret);
    }
  });
});
