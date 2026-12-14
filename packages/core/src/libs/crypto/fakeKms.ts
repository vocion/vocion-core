/**
 * Test double for `@aws-sdk/client-kms`: the two commands the vault sends,
 * answered in memory. No test may call real KMS.
 *
 *   vi.mock('@aws-sdk/client-kms', () => import('@/libs/crypto/fakeKms'));
 *
 * GenerateDataKey hands out a random 32-byte key and an opaque blob; Decrypt
 * returns the key only for a blob this fake issued under the same key ARN, and
 * throws `InvalidCiphertextException` for anything else — which is what real
 * KMS does with a local vault's raw master key, the failure behind #204.
 */

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

type GenerateInput = { KeyId: string; KeySpec: string };
type DecryptInput = { CiphertextBlob: Uint8Array; KeyId?: string };

export class GenerateDataKeyCommand {
  constructor(readonly input: GenerateInput) {}
}

export class DecryptCommand {
  constructor(readonly input: DecryptInput) {}
}

const issued = new Map<string, { keyArn: string; plaintext: Buffer }>();

export class KMSClient {
  constructor(_config: { region?: string }) {}

  async send(command: GenerateDataKeyCommand | DecryptCommand): Promise<{ Plaintext?: Uint8Array; CiphertextBlob?: Uint8Array }> {
    if (command instanceof GenerateDataKeyCommand) {
      const plaintext = randomBytes(32);
      const blob = Buffer.concat([Buffer.from('fake-kms:'), randomBytes(24)]);
      issued.set(blob.toString('base64'), { keyArn: command.input.KeyId, plaintext });
      return { Plaintext: Uint8Array.from(plaintext), CiphertextBlob: Uint8Array.from(blob) };
    }
    const found = issued.get(Buffer.from(command.input.CiphertextBlob).toString('base64'));
    if (!found || (command.input.KeyId !== undefined && command.input.KeyId !== found.keyArn)) {
      const error = new Error('The ciphertext refers to a customer master key that does not exist or is invalid.');
      error.name = 'InvalidCiphertextException';
      throw error;
    }
    return { Plaintext: Uint8Array.from(found.plaintext) };
  }
}

/** How many data keys this fake has issued since the last reset. */
export function fakeKmsIssuedCount(): number {
  return issued.size;
}

/** Forget every issued data key. */
export function resetFakeKms(): void {
  issued.clear();
}
