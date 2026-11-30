/**
 * A CARD NAMES A RECORD BY THE ID ITS ACTION RESOLVED, never by a number the
 * model typed into its label.
 *
 * Matrix run s1 (2026-09-29): a card's label carried "(record 207)" where
 * 207 was a different record; the label put the wrong reference on the
 * person's screen and into the new record's title.
 *
 * The rule is mechanical. A reference in the label — `record 207`,
 * `incident #12`, `(record 134)` — is kept when it is the card's own record,
 * rewritten to the card's own id when the card has a record of that kind,
 * and removed otherwise. The kinds are `record` and the card's own type
 * (`incident` for `objectType: incident`). What the card is about comes from
 * its payload (`objectType` + `id`), which the action validates.
 */

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The records a card's payload is about, by type.
 * @param input - The card's action payload.
 */
export function ownRecordsOf(input: Record<string, unknown> | null | undefined): Map<string, number> {
  const own = new Map<string, number>();
  if (input && typeof input.objectType === 'string' && input.objectType && num(input.id) !== null) {
    own.set(input.objectType, num(input.id)!);
  }
  return own;
}

/**
 * The words a label may name a record by, and the type each means: `record`
 * for whichever one the card has, and each of the card's own types.
 * @param own - The card's records.
 */
function nounTypes(own: Map<string, number>): Record<string, string> {
  const out: Record<string, string> = { record: '*' };
  for (const type of own.keys()) {
    out[type.replace(/_/g, ' ').toLowerCase()] = type;
  }
  return out;
}

function ownIdFor(noun: string, nouns: Record<string, string>, own: Map<string, number>): number | null {
  const type = nouns[noun.toLowerCase()];
  if (type === '*') {
    return own.size === 1 ? [...own.values()][0]! : null;
  }
  return type ? own.get(type) ?? null : null;
}

const escape = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The label with every record reference resolved against the card's own
 * records: kept, rewritten to the card's id, or removed.
 * @param label - The label as the model wrote it.
 * @param input - The card's action payload.
 */
export function labelWithResolvedRefs(label: string, input: Record<string, unknown> | null | undefined): string {
  const own = ownRecordsOf(input);
  const nouns = nounTypes(own);
  const words = Object.keys(nouns).map(escape).join('|');
  /** `(record 207)` / `(incident #12)` — a parenthesised reference, removed whole when it is not the card's. */
  const parenRef = new RegExp(`\\s*\\(\\s*(${words})(?:\\s*#\\s*|\\s+)(\\d+)\\s*\\)`, 'gi');
  /** `record 207` / `incident #207` in running text. */
  const bareRef = new RegExp(`\\b(${words})(\\s*#\\s*|\\s+)(\\d+)\\b`, 'gi');
  const out = label
    .replace(parenRef, (whole, noun: string, n: string) => {
      const id = ownIdFor(noun, nouns, own);
      if (id === null) {
        return '';
      }
      return Number(n) === id ? whole : whole.replace(n, String(id));
    })
    .replace(bareRef, (whole, noun: string, sep: string, n: string) => {
      const id = ownIdFor(noun, nouns, own);
      if (id === null) {
        return noun;
      }
      return Number(n) === id ? whole : `${noun}${sep}${id}`;
    });
  return out.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim() || label.trim();
}
