/**
 * The check that the vault this process selected can read the keys stored.
 *
 * `local` and `kms` disagree about what `source_dek.wrapped_dek` holds: the
 * local vault stores its master key there in plain base64, the KMS vault a KMS
 * ciphertext blob. Neither can read the other's rows, and neither notices. An
 * install switched from `local` to `kms` kept writing new credentials happily
 * while every credential it already held failed to decrypt, one request at a
 * time, with an error that named neither cause nor fix (vocion-core#204).
 *
 * So the first use of the vault asks the database which kind of key the stored
 * credentials hang off, and refuses to go on when it is the other kind:
 *
 *   - `kms` selected, credentials still on a local DEK: run the re-wrap
 *     migration first. Every credential table is counted, revoked rows
 *     included, because a revoked login is still decrypted when two personal
 *     workspaces are merged.
 *   - `local` selected, any KMS DEK present: refused outright. The local vault
 *     cannot unwrap a KMS DEK, and it writes new credentials against the
 *     newest DEK row of an org whatever its kind, so carrying on would also
 *     point fresh credentials at a key they were not sealed with. There is no
 *     KMS-to-local migration: going back to a key kept in the same database
 *     is not a direction an install holding real credentials should take.
 *
 * A fresh install has no DEK rows and passes either way, as does a healthy
 * install of either kind.
 */

import { count, eq, isNotNull, isNull } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { apiTokenSchema, sourceCredentialSchema, sourceDekSchema, userMfaSchema } from '@/models/Schema';
import { CredentialVaultMismatchError } from './credentialVault';

/** The command that moves a local install's credentials onto KMS. */
export const REWRAP_COMMAND = 'npm run vault:rewrap-to-kms';

/** How many stored credentials still hang off a local (unwrapped) DEK, per table. */
export async function countCredentialsOnLocalDeks(): Promise<number> {
  const [apiTokens, sourceCredentials, mfaSecrets] = await Promise.all([
    db.select({ n: count() })
      .from(apiTokenSchema)
      .innerJoin(sourceDekSchema, eq(sourceDekSchema.id, apiTokenSchema.dekId))
      .where(isNull(sourceDekSchema.kmsKeyArn)),
    db.select({ n: count() })
      .from(sourceCredentialSchema)
      .innerJoin(sourceDekSchema, eq(sourceDekSchema.id, sourceCredentialSchema.dekId))
      .where(isNull(sourceDekSchema.kmsKeyArn)),
    db.select({ n: count() })
      .from(userMfaSchema)
      .innerJoin(sourceDekSchema, eq(sourceDekSchema.id, userMfaSchema.dekId))
      .where(isNull(sourceDekSchema.kmsKeyArn)),
  ]);
  return (apiTokens[0]?.n ?? 0) + (sourceCredentials[0]?.n ?? 0) + (mfaSecrets[0]?.n ?? 0);
}

/**
 * Throw a `CredentialVaultMismatchError` when the stored DEKs are of the other
 * kind than `kind`; resolve quietly otherwise.
 * @param kind - The vault this process selected.
 */
export async function assertVaultMatchesStoredKeys(kind: 'kms' | 'local'): Promise<void> {
  if (kind === 'kms') {
    const onLocal = await countCredentialsOnLocalDeks();
    if (onLocal > 0) {
      throw new CredentialVaultMismatchError(
        `VOCION_CREDENTIAL_VAULT=kms, but ${onLocal} stored credential(s) are still encrypted under `
        + 'the local vault key, which KMS cannot read. Set VOCION_CREDENTIAL_VAULT back to local, '
        + `run the re-wrap migration (${REWRAP_COMMAND}, with VOCION_KMS_KEY_ARN set), then switch `
        + 'to kms again.',
      );
    }
    return;
  }
  const [kmsDeks] = await db
    .select({ n: count() })
    .from(sourceDekSchema)
    .where(isNotNull(sourceDekSchema.kmsKeyArn));
  if ((kmsDeks?.n ?? 0) > 0) {
    throw new CredentialVaultMismatchError(
      'VOCION_CREDENTIAL_VAULT is local, but this database holds data keys wrapped by AWS KMS, which '
      + 'the local vault cannot read. Moving from kms back to local is not supported: set '
      + 'VOCION_CREDENTIAL_VAULT=kms and VOCION_KMS_KEY_ARN to the key these were wrapped with.',
    );
  }
}
