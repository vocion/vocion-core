/**
 * The adopted rules rendered into the extraction prompt stop at the block's
 * caps (`RULES_MAX` rules, `RULES_CHAR_CAP` characters), and a rule left out is
 * never left out silently: it comes back in `dropped`, and one warning names
 * the dropped rules by id — never by their text, which can carry page content.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/adoption/track', () => ({ track: vi.fn() }));

const { db } = await import('@/libs/DB');
const { memoryNamespaceSchema, memorySchema } = await import('@/models/Schema');
const { addRule, namespaceFilePrefix } = await import('@/services/MemoryService');
const { renderLearnings } = await import('./learnings');
const { RULES_CHAR_CAP, RULES_MAX } = await import('./prompt');

const ORG = 'proj-render-learnings';
const STEP = 'moderation';

/**
 * A rule of exactly `chars` characters, pseudo-random letters seeded by `i`,
 * so no two rules read as near-duplicates of each other.
 * @param i - The seed.
 * @param chars - The exact length wanted.
 */
function rule(i: number, chars: number): string {
  let state = (i + 1) >>> 0;
  let out = '';
  while (out.length < chars) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out += String.fromCharCode(97 + ((state >>> 16) % 26));
  }
  return out;
}

async function seed(texts: string[]) {
  for (const [i, text] of texts.entries()) {
    const added = await addRule({ orgId: ORG, stepName: STEP, ruleText: text, key: `${namespaceFilePrefix(`workspace/${STEP}`)}r${String(i).padStart(3, '0')}.md`, lengthLimit: 'exempt' });

    expect(added.ok).toBe(true);
  }
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await db.delete(memorySchema);
  await db.delete(memoryNamespaceSchema);
  await db.insert(memoryNamespaceSchema).values({ orgId: ORG, name: STEP, path: `workspace/${STEP}`, title: 'Moderation', description: 'Rules' });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

describe('renderLearnings', () => {
  it('renders every rule and warns about nothing when they all fit', async () => {
    await seed([rule(1, 600), rule(2, 600)]);

    const out = await renderLearnings(ORG, [STEP]);

    expect(out.ids).toHaveLength(2);
    expect(out.dropped).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('drops the rules past the character cap, names them by id in one warning, and never logs their text', async () => {
    // Four 5,000-character rules: three fit under 20,000 with their prefixes, the fourth does not.
    const texts = [rule(1, 5000), rule(2, 5000), rule(3, 5000), rule(4, 5000)];
    await seed(texts);

    const out = await renderLearnings(ORG, [STEP]);

    expect(out.ids).toHaveLength(3);
    expect(out.text.length).toBeLessThanOrEqual(RULES_CHAR_CAP);
    expect(out.dropped).toHaveLength(1);
    expect(out.dropped[0]).toMatch(new RegExp(`^${STEP}#r\\d{3}$`));
    expect(out.ids).not.toContain(out.dropped[0]);
    expect(warn).toHaveBeenCalledTimes(1);

    const [message, fields] = warn.mock.calls[0]!;

    expect(message).toBe('[candidateExtractor] adopted learning rules left out of the extraction prompt');
    expect(fields).toEqual({ orgId: ORG, dropped: 1, droppedIds: out.dropped, rendered: 3, charCap: RULES_CHAR_CAP, maxRules: RULES_MAX });

    const logged = JSON.stringify(warn.mock.calls);
    for (const text of texts) {
      expect(logged).not.toContain(text.slice(0, 40));
    }
  });

  it('drops the rules past the rule-count cap too', async () => {
    await seed(Array.from({ length: RULES_MAX + 2 }, (_, i) => rule(i, 60)));

    const out = await renderLearnings(ORG, [STEP]);

    expect(out.ids).toHaveLength(RULES_MAX);
    expect(out.dropped).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
