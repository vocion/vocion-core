/**
 * Moving an install's stored credentials from the local vault onto AWS KMS.
 *
 * The local vault stores its master key in `source_dek.wrapped_dek` in plain
 * base64 and leaves `kms_key_arn` null; the KMS vault expects a KMS ciphertext
 * blob there. So flipping `VOCION_CREDENTIAL_VAULT` from `local` to `kms` on its
 * own leaves every credential the install already holds unreadable
 * (vocion-core#204). This re-encrypts them under KMS-wrapped data keys first.
 *
 * It cannot be a SQL migration, for the same reason as
 * `ConnectorCredentialBackfill`: every value has to be decrypted and encrypted
 * again by the application.
 *
 * What it does, per org that owns a data key:
 *
 *   - Reads every credential row pointing at one of the org's data keys, in
 *     the three tables that hold a `dek_id` (`libs/crypto/storedCredentials.ts`;
 *     `user_mfa`'s org is the scope `user:<id>`).
 *   - Tries the local keys this install holds on each: every key a local
 *     `source_dek` row stored, and `VOCION_CREDENTIAL_VAULT_KEY` — the key the
 *     local vault actually reads, which differs from a stored one when the
 *     variable changed since that row was written. AES-GCM authenticates, so a
 *     key that does not fit is rejected, never mistaken for one that does.
 *   - A row on a local data key must open; one no key opens is reported. A row
 *     on a KMS data key that a local key opens was sealed by the local vault
 *     after an install went back from kms to local (it stamps the org's newest
 *     data key, whatever its kind), and moves too. A row on a KMS data key no
 *     local key opens was sealed under KMS and is left alone.
 *   - Re-encrypts what opened under the org's KMS DEK for the target key (an
 *     existing one if the org already has one, as an install that already
 *     flipped to `kms` once does; otherwise a new one) and writes back the
 *     ciphertext, nonce, auth tag and `dek_id`.
 *
 * Deliberate choices:
 *
 *   - **One transaction per org.** A failure anywhere leaves that org wholly
 *     on its old keys; the orgs before it stay moved, the ones after it are
 *     still attempted.
 *   - **A row no key opens is reported, never touched.** It is unreadable
 *     under the local vault today too. It stays where it is, and the startup
 *     guard keeps counting it, until someone reconnects that credential.
 *   - **The old `source_dek` rows are left in place**, as the connector
 *     backfill leaves its old row: nothing points at them afterwards, and a
 *     run that turns out wrong is recoverable.
 *   - **Idempotent.** A moved row no longer opens under a local key, so a
 *     second run writes nothing.
 *   - **The report holds counts and internal ids only.** No key, ciphertext or
 *     error text from the database (a constraint error can quote a row).
 *   - **One query at a time** on the org's transaction: a pg client runs one.
 */

import type { EncryptResult } from '@/libs/crypto/credentialVault';
import type { KmsDataKeys } from '@/libs/crypto/kmsVault';
import type { CredentialTable, StoredCredential } from '@/libs/crypto/storedCredentials';
import type { DbTransaction } from '@/libs/DbTransaction';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { and, desc, eq } from 'drizzle-orm';
import { AES_KEY_BYTES, aesEncrypt } from '@/libs/crypto/credentialVault';
import { localVaultKeys, openWithAny, storedCredentialsOn } from '@/libs/crypto/storedCredentials';
import { db } from '@/libs/DB';
import { apiTokenSchema, sourceCredentialSchema, sourceDekSchema, userMfaSchema } from '@/models/Schema';

/** One org whose credentials moved onto KMS. */
export type RewrappedOrg = {
  orgId: string;
  /** The KMS DEK the credentials now point at. */
  dekId: number;
  /** Whether this run created that DEK, or reused one the org already had. */
  createdDek: boolean;
  moved: Record<CredentialTable, number>;
};

/** A credential no key this install holds can open. Left exactly as it was. */
export type UnmovableCredential = {
  orgId: string;
  table: CredentialTable;
  /** The row's primary key: its id, or the user id on `user_mfa`. */
  rowId: string;
  dekId: number;
};

/** An org whose transaction failed and was rolled back. */
export type FailedOrg = {
  orgId: string;
  /** The error's class name only; the message stays in the log. */
  errorName: string;
};

/** What one run did. */
export type RewrapReport = {
  rewrapped: RewrappedOrg[];
  unmovable: UnmovableCredential[];
  failed: FailedOrg[];
  /** Orgs with nothing sealed with a local key left to move. */
  skippedOrgs: number;
};

/**
 * Stop on a `VOCION_CREDENTIAL_VAULT_KEY` that is set but is not a key: it is a
 * configuration mistake, and running on would report its credentials as lost.
 */
function assertEnvKeyUsable(): void {
  const raw = process.env.VOCION_CREDENTIAL_VAULT_KEY;
  if (raw && Buffer.from(raw, 'base64').length !== AES_KEY_BYTES) {
    throw new Error(`VOCION_CREDENTIAL_VAULT_KEY must decode to ${AES_KEY_BYTES} bytes; got ${Buffer.from(raw, 'base64').length}`);
  }
}

/**
 * The org's DEK under the target KMS key, reusing the newest existing one.
 * @param tx - The org's transaction.
 * @param orgId - The org.
 * @param keys - KMS calls under the target key.
 */
async function kmsDekFor(
  tx: DbTransaction,
  orgId: string,
  keys: KmsDataKeys,
): Promise<{ id: number; key: Buffer; created: boolean }> {
  const [existing] = await tx
    .select({ id: sourceDekSchema.id, wrappedDek: sourceDekSchema.wrappedDek })
    .from(sourceDekSchema)
    .where(and(eq(sourceDekSchema.orgId, orgId), eq(sourceDekSchema.kmsKeyArn, keys.keyArn)))
    .orderBy(desc(sourceDekSchema.createdAt))
    .limit(1);
  if (existing) {
    return { id: existing.id, key: await keys.unwrap(existing.wrappedDek), created: false };
  }
  const generated = await keys.generate();
  const [created] = await tx
    .insert(sourceDekSchema)
    .values({ orgId, kmsKeyArn: keys.keyArn, wrappedDek: generated.wrapped, algorithm: 'AES_256_GCM' })
    .returning({ id: sourceDekSchema.id });
  return { id: created!.id, key: generated.plaintext, created: true };
}

/**
 * Write one re-encrypted row. The `dek_id` in the WHERE clause means a row that
 * moved since it was read is not overwritten.
 * @param tx - The org's transaction.
 * @param row - The row as read.
 * @param sealed - Its new ciphertext columns.
 */
async function writeRow(
  tx: DbTransaction,
  row: StoredCredential,
  sealed: EncryptResult,
): Promise<void> {
  if (row.table === 'api_token') {
    await tx.update(apiTokenSchema).set(sealed).where(and(eq(apiTokenSchema.id, row.rowId), eq(apiTokenSchema.dekId, row.dekId)));
  } else if (row.table === 'source_credential') {
    await tx.update(sourceCredentialSchema).set(sealed).where(and(eq(sourceCredentialSchema.id, Number(row.rowId)), eq(sourceCredentialSchema.dekId, row.dekId)));
  } else {
    await tx.update(userMfaSchema).set(sealed).where(and(eq(userMfaSchema.userId, row.rowId), eq(userMfaSchema.dekId, row.dekId)));
  }
}

/**
 * Re-encrypt every credential sealed with a local vault key under a KMS DEK.
 * Safe to run more than once.
 * @param keys - KMS calls under the key the install is moving to.
 */
export async function rewrapLocalCredentialsToKms(keys: KmsDataKeys): Promise<RewrapReport> {
  assertEnvKeyUsable();
  const localKeys = await localVaultKeys(db);
  const deks = await db
    .select({ id: sourceDekSchema.id, orgId: sourceDekSchema.orgId, kmsKeyArn: sourceDekSchema.kmsKeyArn })
    .from(sourceDekSchema)
    .orderBy(sourceDekSchema.orgId, sourceDekSchema.id);

  const localDekIds = new Set(deks.filter(d => d.kmsKeyArn === null).map(d => d.id));
  const dekIdsByOrg = new Map<string, number[]>();
  for (const dek of deks) {
    dekIdsByOrg.set(dek.orgId, [...(dekIdsByOrg.get(dek.orgId) ?? []), dek.id]);
  }

  const report: RewrapReport = { rewrapped: [], unmovable: [], failed: [], skippedOrgs: 0 };

  for (const [orgId, dekIds] of dekIdsByOrg) {
    const unmovable: UnmovableCredential[] = [];
    try {
      const outcome = await db.transaction(async (tx) => {
        let target: { id: number; key: Buffer; created: boolean } | null = null;
        const moved: Record<CredentialTable, number> = { api_token: 0, source_credential: 0, user_mfa: 0 };
        for await (const row of storedCredentialsOn(tx, dekIds)) {
          const plaintext = openWithAny(row, localKeys);
          if (!plaintext) {
            if (localDekIds.has(row.dekId)) {
              unmovable.push({ orgId, table: row.table, rowId: row.rowId, dekId: row.dekId });
            }
            continue;
          }
          target ??= await kmsDekFor(tx, orgId, keys);
          const { ciphertext, nonce, authTag } = aesEncrypt(target.key, plaintext);
          await writeRow(tx, row, {
            ciphertext: ciphertext.toString('base64'),
            nonce: nonce.toString('base64'),
            authTag: authTag.toString('base64'),
            dekId: target.id,
          });
          moved[row.table] += 1;
        }
        return target ? { orgId, dekId: target.id, createdDek: target.created, moved } : null;
      });
      report.unmovable.push(...unmovable);
      if (outcome) {
        report.rewrapped.push(outcome);
      } else if (unmovable.length === 0) {
        report.skippedOrgs += 1;
      }
    } catch (error) {
      // Rolled back: the org is wholly on its old keys. Its unmovable rows are
      // not reported separately — the next run finds them again.
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      console.error('[rewrapLocalCredentialsToKms] org rolled back', { orgId, errorName });
      report.failed.push({ orgId, errorName });
    }
  }

  return report;
}
