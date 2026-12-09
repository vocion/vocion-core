/**
 * The cut-off notice comes off exactly as it went on, and nothing else does.
 */
import { describe, expect, it } from 'vitest';
import { withCutNotice, withoutCutNotice } from './cutNotice';

describe('cut-off notice', () => {
  it('round-trips the text before the cut, whatever the limit', () => {
    for (const seconds of [1, 120, 3600]) {
      expect(withoutCutNotice(withCutNotice('Three events fit Music.', seconds))).toBe('Three events fit Music.');
    }
  });

  it('keeps the text\'s own trailing paragraphs and markdown', () => {
    const text = 'Line one.\n\n- a bullet\n\n';

    expect(withoutCutNotice(withCutNotice(text, 120))).toBe(text);
  });

  it('reads a turn cut before it said anything as empty', () => {
    expect(withCutNotice('', 120)).toMatch(/^_\(cut off at the 120-second limit/);
    expect(withoutCutNotice(withCutNotice('', 120))).toBe('');
  });

  it('leaves text without the notice alone, including look-alikes', () => {
    expect(withoutCutNotice('An ordinary answer.')).toBe('An ordinary answer.');

    const quoted = 'It said _(cut off at the many-second limit for this surface; the rest of the answer lands in this conversation when the turn finishes.)_';

    expect(withoutCutNotice(quoted)).toBe(quoted);
  });
});
