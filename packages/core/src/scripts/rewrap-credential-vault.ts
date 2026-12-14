#!/usr/bin/env tsx
/**
 * Move every stored credential off the local vault's key and onto AWS KMS,
 * before switching `VOCION_CREDENTIAL_VAULT` from `local` to `kms`.
 *
 * The work lives in `services/CredentialVaultRewrap` so it can be tested; this
 * is the command that runs it and prints what happened — counts and internal
 * ids, never a key or a ciphertext.
 *
 * Needs `VOCION_KMS_KEY_ARN` (the key to move to), AWS credentials allowed
 * `kms:GenerateDataKey` and `kms:Decrypt` on it, and the database the app uses.
 * Keep `VOCION_CREDENTIAL_VAULT_KEY` set to the value the app runs with, so a
 * credential saved after that value last changed is still found.
 *
 * Idempotent: re-running moves only what is still on a local key.
 *
 * Usage: npm run vault:rewrap-to-kms
 */
import process from 'node:process';
import { kmsDataKeys } from '@/libs/crypto/kmsVault';
import { rewrapLocalCredentialsToKms } from '@/services/CredentialVaultRewrap';

async function main(): Promise<void> {
  const kmsKeyArn = process.env.VOCION_KMS_KEY_ARN;
  if (!kmsKeyArn) {
    console.error('VOCION_KMS_KEY_ARN is not set: name the KMS key the credentials should move to.');
    process.exit(1);
  }

  const report = await rewrapLocalCredentialsToKms(kmsDataKeys({ kmsKeyArn }));

  for (const org of report.rewrapped) {
    const { api_token: tokens, source_credential: sources, user_mfa: mfa } = org.moved;
    console.warn(
      `✓ org ${org.orgId} → KMS data key ${org.dekId}${org.createdDek ? ' (new)' : ''}: `
      + `${tokens} api_token, ${sources} source_credential, ${mfa} user_mfa`,
    );
  }
  for (const row of report.unmovable) {
    console.warn(`• left ${row.table} ${row.rowId} (org ${row.orgId}, data key ${row.dekId}): no key this install holds opens it; reconnect that credential`);
  }
  for (const org of report.failed) {
    console.warn(`✗ org ${org.orgId}: rolled back (${org.errorName}), still on its local key`);
  }
  console.warn(
    `Moved ${report.rewrapped.length} org(s); ${report.skippedOrgs} had nothing left to move; `
    + `${report.unmovable.length} credential(s) left; ${report.failed.length} org(s) failed.`,
  );

  // Anything left behind keeps the kms startup check refusing, so the exit
  // code says "not ready to switch" without hiding what did move.
  process.exit(report.failed.length > 0 || report.unmovable.length > 0 ? 2 : 0);
}

// Only failures before any org is touched reach here (a bad
// VOCION_CREDENTIAL_VAULT_KEY, no database); a failure inside an org is
// rolled back and reported above by class name.
main().catch((error) => {
  console.error('Credential vault re-wrap failed before moving anything:', error instanceof Error ? error.message : error);
  process.exit(1);
});
