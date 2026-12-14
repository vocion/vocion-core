/**
 * The check that the vault this process selected can read the credentials
 * stored.
 *
 * `local` and `kms` disagree about what `source_dek.wrapped_dek` holds: the
 * local vault stores its master key there in plain base64, the KMS vault a KMS
 * ciphertext blob. Neither can read the other's credentials, and neither
 * notices. An install switched from `local` to `kms` kept writing new
 * credentials happily while every credential it already held failed to
 * decrypt, one request at a time, with an error that named neither cause nor
 * fix (vocion-core#204).
 *
 * So the vault asks the database how the stored credentials were sealed, and
 * refuses to go on when the vault this process selected cannot read them. It
 * asks once at boot, which only reports (`instrumentation.ts`), and on the
 * first use of the vault, which refuses:
 *
 *   - `kms` selected: refused while any credential is sealed with a local key —
 *     one pointing at a local data key, or one the local vault sealed but
 *     stamped with a KMS data key (it does that once an org's newest data key is
 *     a KMS one, on an install switched back from kms). Every table counts,
 *     revoked rows included, because a revoked login is still decrypted when
 *     two personal workspaces are merged. The way out is the re-wrap migration.
 *   - `local` selected: refused while any credential points at a KMS data key
 *     and no local key opens it, i.e. it was sealed under KMS. There is no
 *     KMS-to-local migration: going back to a key kept in the same database is
 *     not a direction an install holding real credentials should take. A KMS
 *     data key with only locally sealed credentials on it is not refused: that
 *     install reads everything it holds today.
 *
 * A fresh install has no data keys and passes either way, as does a healthy
 * install of either kind. The only scan is over credentials on KMS data keys,
 * and only when a local key exists to try (a stored local data key, or
 * `VOCION_CREDENTIAL_VAULT_KEY` still set): a kms install that holds neither,
 * and a local install that never ran kms, read no ciphertext here.
 */

import type { StoredCredential } from './storedCredentials';
import { count, inArray } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { apiTokenSchema, sourceCredentialSchema, sourceDekSchema, userMfaSchema } from '@/models/Schema';
import { CredentialVaultMismatchError } from './credentialVault';
import { localVaultKeys, openWithAny, storedCredentialsOn } from './storedCredentials';

/** The command that moves a local install's credentials onto KMS. */
export const REWRAP_COMMAND = 'npm run vault:rewrap-to-kms';

/** The migration and what it needs, said the same way in both refusals. */
const MIGRATION = `the re-wrap migration (${REWRAP_COMMAND}, with VOCION_KMS_KEY_ARN set and `
  + 'VOCION_CREDENTIAL_VAULT_KEY at the value the app last ran local with)';

/**
 * How many credentials point at one of `dekIds`, all three tables counted.
 * @param dekIds - The data keys.
 */
async function countCredentialsOn(dekIds: number[]): Promise<number> {
  if (dekIds.length === 0) {
    return 0;
  }
  // One query at a time: the same pattern as on a transaction's client.
  const [tokens] = await db.select({ n: count() }).from(apiTokenSchema).where(inArray(apiTokenSchema.dekId, dekIds));
  const [sources] = await db.select({ n: count() }).from(sourceCredentialSchema).where(inArray(sourceCredentialSchema.dekId, dekIds));
  const [mfa] = await db.select({ n: count() }).from(userMfaSchema).where(inArray(userMfaSchema.dekId, dekIds));
  return (tokens?.n ?? 0) + (sources?.n ?? 0) + (mfa?.n ?? 0);
}

/**
 * How many credentials on `dekIds` a local key does (`opens: true`) or does
 * not open.
 * @param dekIds - The KMS data keys.
 * @param opens - Which side to count.
 */
async function countByLocalKey(dekIds: number[], opens: boolean): Promise<number> {
  const keys = await localVaultKeys(db);
  if (keys.length === 0) {
    // No local key to try, so nothing opens: no ciphertext needs reading.
    return opens ? 0 : countCredentialsOn(dekIds);
  }
  const matches = (row: StoredCredential): boolean => (openWithAny(row, keys) !== null) === opens;
  let n = 0;
  for await (const row of storedCredentialsOn(db, dekIds)) {
    if (matches(row)) {
      n += 1;
    }
  }
  return n;
}

/**
 * Throw a `CredentialVaultMismatchError` when the stored credentials cannot be
 * read by the `kind` of vault; resolve quietly otherwise.
 * @param kind - The vault this process selected.
 */
export async function assertVaultMatchesStoredKeys(kind: 'kms' | 'local'): Promise<void> {
  const deks = await db.select({ id: sourceDekSchema.id, kmsKeyArn: sourceDekSchema.kmsKeyArn }).from(sourceDekSchema);
  const localIds = deks.filter(d => d.kmsKeyArn === null).map(d => d.id);
  const kmsIds = deks.filter(d => d.kmsKeyArn !== null).map(d => d.id);

  if (kind === 'kms') {
    const onLocal = (await countCredentialsOn(localIds)) + (kmsIds.length > 0 ? await countByLocalKey(kmsIds, true) : 0);
    if (onLocal > 0) {
      throw new CredentialVaultMismatchError(
        `VOCION_CREDENTIAL_VAULT=kms, but ${onLocal} stored credential(s) are still sealed with the local `
        + `vault key, which KMS cannot read. To move them onto KMS, stop the app, run ${MIGRATION}, then `
        + 'start it again with VOCION_CREDENTIAL_VAULT=kms.',
      );
    }
    return;
  }

  if (kmsIds.length === 0) {
    return;
  }
  const sealedByKms = await countByLocalKey(kmsIds, false);
  if (sealedByKms > 0) {
    throw new CredentialVaultMismatchError(
      `VOCION_CREDENTIAL_VAULT is local, but ${sealedByKms} stored credential(s) are sealed under AWS KMS, `
      + 'which the local vault cannot read. Moving from kms back to local is not supported. '
      + `Stop the app, run ${MIGRATION} for anything saved while the vault was local, then start it `
      + 'with VOCION_CREDENTIAL_VAULT=kms and VOCION_KMS_KEY_ARN set to the key the others were wrapped with.',
    );
  }
}
