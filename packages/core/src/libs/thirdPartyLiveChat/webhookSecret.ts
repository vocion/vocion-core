/**
 * The webhook secret check every third-party live chat provider shares: the secret stored
 * on the source's credential against the one a delivery presents, in constant
 * time.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Whether a presented secret matches the stored one. Both are hashed first, so
 * the comparison takes the same time whatever their lengths, and an empty or
 * missing stored secret accepts nothing.
 * @param stored - The secret on the credential, or anything when it has none.
 * @param presented - The secret the delivery carried, or null when it carried none.
 */
export function webhookSecretsMatch(stored: unknown, presented: string | null): boolean {
  const expected = typeof stored === 'string' ? stored.trim() : '';
  if (expected === '' || !presented) {
    return false;
  }
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(presented).digest();
  return timingSafeEqual(a, b);
}
