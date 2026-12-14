/**
 * CredentialVault — encrypted-at-rest storage for source connector
 * credentials.
 *
 * Two implementations:
 *
 *   - `kmsVault`   — production. AWS KMS wraps a per-tenant data
 *                    encryption key (DEK); the DEK encrypts each
 *                    credential blob with AES-256-GCM. KMS unwrap
 *                    happens once per tenant per cache window
 *                    (15 minutes default); the DEK is held in
 *                    process memory only.
 *
 *   - `localVault` — dev. Uses a single master key from the env
 *                    var VOCION_CREDENTIAL_VAULT_KEY (base64, 32
 *                    bytes). Each `source_dek` row stores that key
 *                    directly. Loud warning if NODE_ENV=production
 *                    and KMS isn't configured, and it throws outright
 *                    if VOCION_CREDENTIAL_VAULT_KEY is also unset — an ephemeral
 *                    per-process key would silently orphan every
 *                    credential stored under the previous one.
 *
 * Factory `buildCredentialVault()` chooses based on
 * `VOCION_CREDENTIAL_VAULT`:
 *   - `kms` → kmsVault (requires `VOCION_KMS_KEY_ARN`)
 *   - anything else / unset → localVault
 * and refuses to use either while the database holds credentials it cannot
 * read because the other kind sealed them (`vaultConsistency.ts`). Moving
 * local → kms is the re-wrap migration (`services/CredentialVaultRewrap.ts`);
 * kms → local is refused.
 *
 * Crypto choice: AES-256-GCM. 12-byte random nonce per encryption;
 * 16-byte auth tag stored separately. Nonces are never reused (we
 * generate from `crypto.randomBytes`).
 */

import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import process from 'node:process';
import { kmsVault } from './kmsVault';
import { localVault } from './localVault';
import { assertVaultMatchesStoredKeys } from './vaultConsistency';

export type EncryptResult = {
  ciphertext: string; // base64
  nonce: string; // base64, 12 bytes
  authTag: string; // base64, 16 bytes
  dekId: number;
};

export type CredentialVault = {
  /**
   * Encrypt `plaintext` for the given org. Returns the ciphertext
   * components + the dekId used (caller persists into source_credential).
   */
  encrypt: (orgId: string, plaintext: Buffer) => Promise<EncryptResult>;
  /** Reverse encrypt; pulls the DEK from source_dek by id. */
  decrypt: (orgId: string, ciphertext: string, nonce: string, authTag: string, dekId: number) => Promise<Buffer>;
  /** Hook for tests / dev — force-rotate the active DEK. Returns the new dek row id. */
  rotateDek?: (orgId: string) => Promise<number>;
  /** Identifier exposed for telemetry / audit; either `kms` or `local`. */
  readonly kind: 'kms' | 'local';
};

/**
 * A decryption failure whose message was written to be read by a person.
 *
 * The reveal and sync paths flatten every vault error into a fixed sentence,
 * because a raw one can carry a constraint detail, a connection string or KMS
 * output. That rule costs nothing until the vault has something genuinely
 * useful to say — "the key that encrypted this is not the key you are holding,
 * here is how to get it back" — and then it throws away the only sentence that
 * would have saved the reader a trip through container logs.
 *
 * Throwing this type is a promise about the message inside it: it names a cause
 * and a fix, and it contains no secret, no ciphertext and no infrastructure
 * detail. Callers may show it as-is. Anything that cannot make that promise
 * stays an ordinary `Error` and stays opaque on screen.
 *
 * The underlying failure belongs in `cause`, never in the message. Node's own
 * wording is useful to whoever reads the log and useless to whoever is looking
 * at the dashboard, and a message that quotes an error nobody vetted is one
 * library upgrade away from breaking the promise above.
 */
export class VaultDecryptionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VaultDecryptionError';
  }
}

/**
 * The vault this process selected cannot read the credentials the database
 * holds: `kms` with credentials still sealed with a local key, or `local` with
 * credentials sealed under KMS (`vaultConsistency.ts`).
 *
 * A `VaultDecryptionError` because it keeps the same promise: the message names
 * the variables and the command that fix it, and no secret, ciphertext or
 * infrastructure detail, so the screen that hit it can say why.
 */
export class CredentialVaultMismatchError extends VaultDecryptionError {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialVaultMismatchError';
  }
}

/** Stable AES-256-GCM parameters. */
export const AES_ALGORITHM = 'aes-256-gcm';
export const AES_KEY_BYTES = 32;
export const AES_NONCE_BYTES = 12;
export const AES_TAG_BYTES = 16;

/**
 * Low-level AES-GCM helper shared by both vault implementations.
 * `key` MUST be 32 bytes; throws otherwise.
 * @param key - The 32-byte data key.
 * @param plaintext - The bytes to seal.
 */
export function aesEncrypt(key: Buffer, plaintext: Buffer): { ciphertext: Buffer; nonce: Buffer; authTag: Buffer } {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error(`AES-256-GCM requires a ${AES_KEY_BYTES}-byte key; got ${key.length}`);
  }
  const nonce = randomBytes(AES_NONCE_BYTES);
  const cipher = createCipheriv(AES_ALGORITHM, key, nonce);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext: enc, nonce, authTag: cipher.getAuthTag() };
}

export function aesDecrypt(key: Buffer, ciphertext: Buffer, nonce: Buffer, authTag: Buffer): Buffer {
  if (key.length !== AES_KEY_BYTES) {
    throw new Error(`AES-256-GCM requires a ${AES_KEY_BYTES}-byte key; got ${key.length}`);
  }
  if (nonce.length !== AES_NONCE_BYTES) {
    throw new Error(`AES-256-GCM nonce must be ${AES_NONCE_BYTES} bytes`);
  }
  if (authTag.length !== AES_TAG_BYTES) {
    throw new Error(`AES-256-GCM auth tag must be ${AES_TAG_BYTES} bytes`);
  }
  const decipher = createDecipheriv(AES_ALGORITHM, key, nonce);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/* ------------------------------------------------------------------ */
/* Factory                                                             */
/* ------------------------------------------------------------------ */

let _vault: CredentialVault | null = null;

/**
 * The KMS vault, built on first use.
 *
 * It used to be a synchronous require of the module. kmsVault imports the
 * database module, which Turbopack bundles as an ASYNC module, and a
 * synchronous require of an async module hands back a pending namespace, so
 * `kmsVault` destructured to undefined and every decrypt on a KMS install
 * threw "t is not a function" — calendar_events, source sync, every
 * connector tool that reads a credential. It is a static ESM import now,
 * which the bundler awaits like `localVault`'s. A dynamic `import()` fixed
 * the crash too, but it made Turbopack emit two different chunks to one path
 * ("Two or more assets with different content were emitted to the same output
 * path") and failed every production build on main (2026-10-09).
 * @param kmsKeyArn - The key that wraps each tenant's data keys.
 */
export function lazyKmsVault(kmsKeyArn: string): CredentialVault {
  let inner: Promise<CredentialVault> | null = null;
  const load = (): Promise<CredentialVault> => {
    if (!inner) {
      inner = Promise.resolve().then(() => {
        if (typeof kmsVault !== 'function') {
          throw new TypeError('kmsVault module did not export a kmsVault factory');
        }
        return kmsVault({ kmsKeyArn });
      });
      // A failed load is retried on the next call rather than cached forever.
      inner.catch(() => {
        inner = null;
      });
    }
    return inner;
  };
  return {
    kind: 'kms',
    encrypt: async (orgId, plaintext) => (await load()).encrypt(orgId, plaintext),
    decrypt: async (orgId, ciphertext, nonce, authTag, dekId) =>
      (await load()).decrypt(orgId, ciphertext, nonce, authTag, dekId),
    rotateDek: async (orgId) => {
      const v = await load();
      if (!v.rotateDek) {
        throw new Error('This vault cannot rotate data keys');
      }
      return v.rotateDek(orgId);
    },
  };
}

/** The selected vault's check, shared by boot and first use. */
let _check: (() => Promise<void>) | null = null;

/**
 * `vault`, refusing every call until the stored keys are known to be of its
 * kind (`assertVaultMatchesStoredKeys`).
 *
 * The refusal comes before any credential is read or written. Boot runs the
 * same check once to report a mismatch early (`reportVaultMismatchAtBoot`),
 * and its pass counts here. A pass is remembered for the life of the process. A refusal is not, so a
 * process left running while the operator runs the migration recovers on its
 * next call instead of needing a restart.
 * @param vault - The vault the environment selected.
 */
function checkedOnFirstUse(vault: CredentialVault): CredentialVault {
  let passed: Promise<void> | null = null;
  const ready = (): Promise<void> => {
    if (!passed) {
      passed = assertVaultMatchesStoredKeys(vault.kind);
      passed.catch((error: unknown) => {
        passed = null;
        if (error instanceof CredentialVaultMismatchError) {
          console.error(`[vault] ${error.message}`);
        }
      });
    }
    return passed;
  };
  _check = ready;
  return {
    kind: vault.kind,
    encrypt: async (orgId, plaintext) => {
      await ready();
      return vault.encrypt(orgId, plaintext);
    },
    decrypt: async (orgId, ciphertext, nonce, authTag, dekId) => {
      await ready();
      return vault.decrypt(orgId, ciphertext, nonce, authTag, dekId);
    },
    ...(vault.rotateDek
      ? {
          rotateDek: async (orgId: string) => {
            await ready();
            return vault.rotateDek!(orgId);
          },
        }
      : {}),
  };
}

/**
 * Run the vault check once at boot, so a vault that cannot read the stored
 * credentials is named in the startup log, not on the first request that
 * needs one (vocion-core#204). It only reports: the process still starts, and
 * the same check refuses every vault call until it passes.
 */
export async function reportVaultMismatchAtBoot(): Promise<void> {
  // The build has no real database or environment to check.
  if (process.env.NEXT_PHASE === 'phase-production-build') {
    return;
  }
  try {
    buildCredentialVault();
  } catch (error) {
    // A vault that cannot be built at all: kms selected without its key ARN.
    console.error(`[vault] ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  // A mismatch is logged by the check itself. Any other failure is a database
  // not answering yet, and the first use of the vault runs the check again.
  await _check?.().catch(() => {});
}

export function buildCredentialVault(): CredentialVault {
  if (_vault) {
    return _vault;
  }
  const kind = (process.env.VOCION_CREDENTIAL_VAULT ?? '').toLowerCase();
  if (kind === 'kms') {
    if (!process.env.VOCION_KMS_KEY_ARN) {
      throw new Error('VOCION_CREDENTIAL_VAULT=kms requires VOCION_KMS_KEY_ARN to be set');
    }
    _vault = checkedOnFirstUse(lazyKmsVault(process.env.VOCION_KMS_KEY_ARN));
    return _vault;
  }
  // Default to localVault. Warn in production.
  if (process.env.NODE_ENV === 'production') {
    console.warn(
      '[vault] WARNING: running in production without KMS. Set VOCION_CREDENTIAL_VAULT=kms + VOCION_KMS_KEY_ARN to use AWS KMS.',
    );
  }
  // Static import — a lazy `require()` here resolves to a namespace-wrapped
  // module under Turbopack's ESM server bundle ("localVault is not a
  // function"). localVault is dependency-light so eager loading is free;
  // only the KMS path (heavy AWS SDK) stays lazy.
  _vault = checkedOnFirstUse(localVault());
  return _vault;
}

/** Test escape hatch. */
export function resetCredentialVault(): void {
  _vault = null;
  _check = null;
}
