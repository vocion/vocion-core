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
 * What it does, per org that owns a local DEK:
 *
 *   - Finds every credential row pointing at one of the org's local DEKs, in
 *     the three tables that hold a `dek_id`: `api_token`, `source_credential`
 *     and `user_mfa` (whose org is the scope `user:<id>`).
 *   - Decrypts each with the key its DEK row stored, or failing that with
 *     `VOCION_CREDENTIAL_VAULT_KEY` — the key the local vault actually reads
 *     today, which differs from the stored one when the variable has changed
 *     since the DEK row was written. AES-GCM authenticates, so a key that does
 *     not fit is rejected, never mistaken for one that does.
 *   - Re-encrypts each under the org's KMS DEK for the target key (an existing
 *     one if the org already has one, as an install that already flipped to
 *     `kms` once does; otherwise a new one) and writes back the ciphertext,
 *     nonce, auth tag and `dek_id`.
 *
 * Deliberate choices:
 *
 *   - **One transaction per org.** A failure anywhere leaves that org wholly
 *     on its old DEK; the orgs before it stay moved, the ones after it are
 *     still attempted.
 *   - **A row no key opens is reported, never touched.** It is unreadable
 *     under the local vault today too. It stays where it is, and the startup
 *     guard keeps counting it, until someone reconnects that credential.
 *   - **The old `source_dek` rows are left in place**, as the connector
 *     backfill leaves its old row: nothing points at them afterwards, and a
 *     run that turns out wrong is recoverable.
 *   - **Idempotent.** An org with no credential left on a local DEK is
 *     skipped, so a second run writes nothing.
 *   - **The report holds counts and internal ids only.** No key, ciphertext or
 *     error text from the database (a constraint error can quote a row).
 */

import type { EncryptResult } from '@/libs/crypto/credentialVault';
import type { KmsDataKeys } from '@/libs/crypto/kmsVault';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { AES_KEY_BYTES, aesDecrypt, aesEncrypt } from '@/libs/crypto/credentialVault';
import { db } from '@/libs/DB';
import { apiTokenSchema, sourceCredentialSchema, sourceDekSchema, userMfaSchema } from '@/models/Schema';

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The tables a credential can live in. */
export type CredentialTable = 'api_token' | 'source_credential' | 'user_mfa';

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
  /** Orgs with local DEKs but no credential left on them. */
  skippedOrgs: number;
};

/** A stored credential pointing at a local DEK. */
type LocalRow = {
  table: CredentialTable;
  rowId: string;
  dekId: number;
  ciphertext: string;
  nonce: string;
  authTag: string;
};

/**
 * The key an env value decodes to, or null when unset. A set value of the
 * wrong length is a configuration mistake and stops the run.
 */
function envMasterKey(): Buffer | null {
  const raw = process.env.VOCION_CREDENTIAL_VAULT_KEY;
  if (!raw) {
    return null;
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== AES_KEY_BYTES) {
    throw new Error(`VOCION_CREDENTIAL_VAULT_KEY must decode to ${AES_KEY_BYTES} bytes; got ${key.length}`);
  }
  return key;
}

/**
 * The plaintext under the first key that authenticates it, or null.
 * @param row - The stored credential.
 * @param keys - Keys to try, in order.
 */
function openWithAny(row: LocalRow, keys: Buffer[]): Buffer | null {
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

/**
 * Every credential row pointing at one of `dekIds`.
 * @param tx - The org's transaction.
 * @param dekIds - The org's local DEK ids.
 */
async function rowsOnDeks(tx: DbTransaction, dekIds: number[]): Promise<LocalRow[]> {
  const [tokens, credentials, mfa] = await Promise.all([
    tx.select({
      rowId: apiTokenSchema.id,
      dekId: apiTokenSchema.dekId,
      ciphertext: apiTokenSchema.ciphertext,
      nonce: apiTokenSchema.nonce,
      authTag: apiTokenSchema.authTag,
    }).from(apiTokenSchema).where(inArray(apiTokenSchema.dekId, dekIds)),
    tx.select({
      rowId: sourceCredentialSchema.id,
      dekId: sourceCredentialSchema.dekId,
      ciphertext: sourceCredentialSchema.ciphertext,
      nonce: sourceCredentialSchema.nonce,
      authTag: sourceCredentialSchema.authTag,
    }).from(sourceCredentialSchema).where(inArray(sourceCredentialSchema.dekId, dekIds)),
    tx.select({
      rowId: userMfaSchema.userId,
      dekId: userMfaSchema.dekId,
      ciphertext: userMfaSchema.ciphertext,
      nonce: userMfaSchema.nonce,
      authTag: userMfaSchema.authTag,
    }).from(userMfaSchema).where(inArray(userMfaSchema.dekId, dekIds)),
  ]);
  const rows: LocalRow[] = [];
  // `api_token_shape_ck` guarantees a row with a dek_id carries all three
  // cipher columns; the check here is for the type, not the data.
  for (const t of tokens) {
    if (t.dekId !== null && t.ciphertext !== null && t.nonce !== null && t.authTag !== null) {
      rows.push({ table: 'api_token', rowId: t.rowId, dekId: t.dekId, ciphertext: t.ciphertext, nonce: t.nonce, authTag: t.authTag });
    }
  }
  for (const c of credentials) {
    rows.push({ ...c, table: 'source_credential', rowId: String(c.rowId) });
  }
  for (const m of mfa) {
    rows.push({ ...m, table: 'user_mfa' });
  }
  return rows;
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
  row: LocalRow,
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
 * Re-encrypt every credential stored under a local DEK under a KMS DEK.
 * Safe to run more than once.
 * @param keys - KMS calls under the key the install is moving to.
 */
export async function rewrapLocalCredentialsToKms(keys: KmsDataKeys): Promise<RewrapReport> {
  const envKey = envMasterKey();
  const localDeks = await db
    .select({ id: sourceDekSchema.id, orgId: sourceDekSchema.orgId, wrappedDek: sourceDekSchema.wrappedDek })
    .from(sourceDekSchema)
    .where(isNull(sourceDekSchema.kmsKeyArn))
    .orderBy(sourceDekSchema.orgId, sourceDekSchema.id);

  const dekKeys = new Map<number, Buffer>();
  const dekIdsByOrg = new Map<string, number[]>();
  for (const dek of localDeks) {
    const stored = Buffer.from(dek.wrappedDek, 'base64');
    if (stored.length === AES_KEY_BYTES) {
      dekKeys.set(dek.id, stored);
    }
    dekIdsByOrg.set(dek.orgId, [...(dekIdsByOrg.get(dek.orgId) ?? []), dek.id]);
  }

  const report: RewrapReport = { rewrapped: [], unmovable: [], failed: [], skippedOrgs: 0 };

  for (const [orgId, dekIds] of dekIdsByOrg) {
    const unmovable: UnmovableCredential[] = [];
    try {
      const outcome = await db.transaction(async (tx) => {
        const rows = await rowsOnDeks(tx, dekIds);
        const opened: Array<{ row: LocalRow; plaintext: Buffer }> = [];
        for (const row of rows) {
          const candidates = [dekKeys.get(row.dekId), envKey].filter((k): k is Buffer => k !== undefined && k !== null);
          const plaintext = openWithAny(row, candidates);
          if (plaintext) {
            opened.push({ row, plaintext });
          } else {
            unmovable.push({ orgId, table: row.table, rowId: row.rowId, dekId: row.dekId });
          }
        }
        if (opened.length === 0) {
          return null;
        }
        const target = await kmsDekFor(tx, orgId, keys);
        const moved: Record<CredentialTable, number> = { api_token: 0, source_credential: 0, user_mfa: 0 };
        for (const { row, plaintext } of opened) {
          const { ciphertext, nonce, authTag } = aesEncrypt(target.key, plaintext);
          await writeRow(tx, row, {
            ciphertext: ciphertext.toString('base64'),
            nonce: nonce.toString('base64'),
            authTag: authTag.toString('base64'),
            dekId: target.id,
          });
          moved[row.table] += 1;
        }
        return { orgId, dekId: target.id, createdDek: target.created, moved };
      });
      report.unmovable.push(...unmovable);
      if (outcome) {
        report.rewrapped.push(outcome);
      } else if (unmovable.length === 0) {
        report.skippedOrgs += 1;
      }
    } catch (error) {
      // Rolled back: the org is wholly on its old DEK. Its unmovable rows are
      // not reported separately — the next run finds them again.
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      console.error('[rewrapLocalCredentialsToKms] org rolled back', { orgId, errorName });
      report.failed.push({ orgId, errorName });
    }
  }

  return report;
}
