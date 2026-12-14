/**
 * The vault ciphertext the database holds, read the way the startup check
 * (`vaultConsistency.ts`) and the re-wrap migration
 * (`services/CredentialVaultRewrap.ts`) both need it.
 *
 * A row's `dek_id` does not say which key sealed it. The local vault encrypts
 * with `VOCION_CREDENTIAL_VAULT_KEY` and stamps the row with the org's NEWEST
 * data key of either kind, so an install that went local -> kms -> local holds
 * rows sealed with the local key that point at a KMS-wrapped data key. The
 * only reliable answer is to try the local keys: AES-GCM authenticates, so a
 * key that does not fit is rejected, never mistaken for one that does.
 *
 * Three tables hold vault ciphertext with a `dek_id`: `api_token`,
 * `source_credential` and `user_mfa`. A new one must be added here.
 */

import type { db } from '@/libs/DB';
import type { DbTransaction } from '@/libs/DbTransaction';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { and, asc, gt, inArray, isNull } from 'drizzle-orm';
import { apiTokenSchema, sourceCredentialSchema, sourceDekSchema, userMfaSchema } from '@/models/Schema';
import { AES_KEY_BYTES, aesDecrypt } from './credentialVault';

/** The database, or a transaction on it. */
export type Executor = typeof db | DbTransaction;

/** The tables a credential can live in. */
export type CredentialTable = 'api_token' | 'source_credential' | 'user_mfa';

/** One stored credential's ciphertext and the data key it points at. */
export type StoredCredential = {
  table: CredentialTable;
  /** The row's primary key: its id, or the user id on `user_mfa`. */
  rowId: string;
  dekId: number;
  ciphertext: string;
  nonce: string;
  authTag: string;
};

/** Rows read per query, so no read is unbounded. */
const PAGE_SIZE = 500;

/**
 * Every credential pointing at one of `dekIds`, a page at a time, one query
 * at a time — a transaction's client runs one query at once.
 * @param ex - The database or transaction.
 * @param dekIds - The data keys whose credentials to read.
 * @yields {StoredCredential} Each credential row, `api_token` first, then `source_credential`, then `user_mfa`.
 */
export async function* storedCredentialsOn(ex: Executor, dekIds: number[]): AsyncGenerator<StoredCredential> {
  if (dekIds.length === 0) {
    return;
  }
  for (let after: string | null = null; ;) {
    const page = await ex
      .select({
        rowId: apiTokenSchema.id,
        dekId: apiTokenSchema.dekId,
        ciphertext: apiTokenSchema.ciphertext,
        nonce: apiTokenSchema.nonce,
        authTag: apiTokenSchema.authTag,
      })
      .from(apiTokenSchema)
      .where(and(inArray(apiTokenSchema.dekId, dekIds), after === null ? undefined : gt(apiTokenSchema.id, after)))
      .orderBy(asc(apiTokenSchema.id))
      .limit(PAGE_SIZE);
    for (const t of page) {
      // `api_token_shape_ck` guarantees a row with a dek_id carries all three
      // cipher columns; the check is for the type, not the data.
      if (t.dekId !== null && t.ciphertext !== null && t.nonce !== null && t.authTag !== null) {
        yield { table: 'api_token', rowId: t.rowId, dekId: t.dekId, ciphertext: t.ciphertext, nonce: t.nonce, authTag: t.authTag };
      }
    }
    if (page.length < PAGE_SIZE) {
      break;
    }
    after = page.at(-1)!.rowId;
  }
  for (let after: number | null = null; ;) {
    const page = await ex
      .select({
        rowId: sourceCredentialSchema.id,
        dekId: sourceCredentialSchema.dekId,
        ciphertext: sourceCredentialSchema.ciphertext,
        nonce: sourceCredentialSchema.nonce,
        authTag: sourceCredentialSchema.authTag,
      })
      .from(sourceCredentialSchema)
      .where(and(inArray(sourceCredentialSchema.dekId, dekIds), after === null ? undefined : gt(sourceCredentialSchema.id, after)))
      .orderBy(asc(sourceCredentialSchema.id))
      .limit(PAGE_SIZE);
    for (const c of page) {
      yield { ...c, table: 'source_credential', rowId: String(c.rowId) };
    }
    if (page.length < PAGE_SIZE) {
      break;
    }
    after = page.at(-1)!.rowId;
  }
  for (let after: string | null = null; ;) {
    const page = await ex
      .select({
        rowId: userMfaSchema.userId,
        dekId: userMfaSchema.dekId,
        ciphertext: userMfaSchema.ciphertext,
        nonce: userMfaSchema.nonce,
        authTag: userMfaSchema.authTag,
      })
      .from(userMfaSchema)
      .where(and(inArray(userMfaSchema.dekId, dekIds), after === null ? undefined : gt(userMfaSchema.userId, after)))
      .orderBy(asc(userMfaSchema.userId))
      .limit(PAGE_SIZE);
    for (const m of page) {
      yield { ...m, table: 'user_mfa' };
    }
    if (page.length < PAGE_SIZE) {
      break;
    }
    after = page.at(-1)!.rowId;
  }
}

/**
 * `VOCION_CREDENTIAL_VAULT_KEY` as a key, or null when it is unset or does not
 * decode to a key.
 */
function envVaultKey(): Buffer | null {
  const raw = process.env.VOCION_CREDENTIAL_VAULT_KEY;
  if (!raw) {
    return null;
  }
  const key = Buffer.from(raw, 'base64');
  return key.length === AES_KEY_BYTES ? key : null;
}

/**
 * Every key the local vault has sealed with that this install still holds:
 * the distinct keys local `source_dek` rows stored (each the value of
 * `VOCION_CREDENTIAL_VAULT_KEY` when it was written), and the variable's
 * current value. Empty on an install that never ran the local vault.
 * @param ex - The database or transaction.
 */
export async function localVaultKeys(ex: Executor): Promise<Buffer[]> {
  const stored = await ex
    .selectDistinct({ wrappedDek: sourceDekSchema.wrappedDek })
    .from(sourceDekSchema)
    .where(isNull(sourceDekSchema.kmsKeyArn));
  const keys = new Map<string, Buffer>();
  for (const { wrappedDek } of stored) {
    const key = Buffer.from(wrappedDek, 'base64');
    if (key.length === AES_KEY_BYTES) {
      keys.set(key.toString('base64'), key);
    }
  }
  const env = envVaultKey();
  if (env) {
    keys.set(env.toString('base64'), env);
  }
  return [...keys.values()];
}

/**
 * The plaintext under the first key that authenticates it, or null.
 * @param row - The stored credential.
 * @param keys - Keys to try, in order.
 */
export function openWithAny(row: StoredCredential, keys: Buffer[]): Buffer | null {
  for (const key of keys) {
    try {
      return aesDecrypt(
        key,
        Buffer.from(row.ciphertext, 'base64'),
        Buffer.from(row.nonce, 'base64'),
        Buffer.from(row.authTag, 'base64'),
      );
    } catch {
      // Not this key; GCM's tag check is what tells.
    }
  }
  return null;
}
