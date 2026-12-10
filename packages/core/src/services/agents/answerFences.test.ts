/**
 * The fence strip a skill turn runs on every answer: the same output as the
 * regular expression it replaced, in time linear in the answer.
 */
import { describe, expect, it } from 'vitest';
import { stripAnswerFences } from './answerFences';

/**
 * What the executor ran before, kept here as the reference the strip must match.
 * @param raw - An answer.
 */
function previousStrip(raw: string): string {
  return raw.replace(/^```(?:json)?\s*|\s*```$/gm, '').trim();
}

describe('stripAnswerFences', () => {
  it('leaves plain JSON as it is', () => {
    expect(stripAnswerFences('{"ok":true}')).toBe('{"ok":true}');
  });

  it('strips a ```json fence and a bare ``` fence', () => {
    expect(stripAnswerFences('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(stripAnswerFences('```\n{"ok":true}\n```')).toBe('{"ok":true}');
  });

  it('trims whitespace around the answer and around its fences', () => {
    expect(stripAnswerFences('  \n {"ok":true} \n\t')).toBe('{"ok":true}');
    expect(stripAnswerFences('\n```json  \n  {"ok":true}  \n```  \n')).toBe('{"ok":true}');
  });

  it('strips a fence followed by a trailing newline', () => {
    expect(stripAnswerFences('```json\n{"a":[1,2]}\n```\n')).toBe('{"a":[1,2]}');
    expect(stripAnswerFences('```json\r\n{"a":1}\r\n```\r\n')).toBe('{"a":1}');
  });

  it('matches the previous expression on every answer of a small alphabet', () => {
    // Every fence, tag, whitespace and line-ending case the expression knows,
    // over generated answers: a fixed seed, so a failure reproduces.
    const alphabet = ['`', '`', '`', '```', 'json', 'js', 'x', '{', '}', ' ', '\t', '\n', '\r', '\u2028', '\u00A0', '\uFEFF'];
    let seed = 0x5EED;
    const next = () => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return seed >>> 8;
    };
    for (let i = 0; i < 20_000; i++) {
      const parts = Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]!);
      const raw = parts.join('');

      expect(stripAnswerFences(raw), JSON.stringify(raw)).toBe(previousStrip(raw));
    }
  });

  it('runs in linear time on a long whitespace run, which took the expression seconds', () => {
    for (const raw of [' '.repeat(64_000), '\n'.repeat(64_000), `${' '.repeat(64_000)}x`, `\`\`\`json${' '.repeat(64_000)}{}${' '.repeat(64_000)}\`\`\``]) {
      const started = performance.now();
      stripAnswerFences(raw);

      expect(performance.now() - started).toBeLessThan(20);
    }
  });
});
