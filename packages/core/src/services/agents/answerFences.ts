/**
 * A skill turn's answer with its code fences removed, in time linear in the
 * answer.
 *
 * It does exactly what `raw.replace(/^```(?:json)?\s*|\s*```$/gm, '').trim()`
 * did, which the executor used before: that expression retried `\s*` from
 * every position of a whitespace run, so a model answer of 64 000 spaces took
 * about two seconds of the process every workspace shares, on every attempt.
 * Here the end of each whitespace run is found once, so each position is
 * looked at a fixed number of times. `answerFences.test.ts` holds the two to
 * the same output on generated answers.
 */

/**
 * Whether a UTF-16 code unit is one JavaScript's `\s` matches.
 * @param code - The code unit.
 */
function isRegexSpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0D)
    || code === 0x20
    || code === 0xA0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200A)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202F
    || code === 0x205F
    || code === 0x3000
    || code === 0xFEFF;
}

/**
 * Whether a code unit ends a line, where a multiline `^` and `$` match.
 * @param code - The code unit.
 */
function isLineTerminator(code: number): boolean {
  return code === 0x0A || code === 0x0D || code === 0x2028 || code === 0x2029;
}

const FENCE = '```';

/**
 * Strip a model answer's code fences: a fence (``` or ```json, with the
 * whitespace after it) that starts a line, and a fence (with the whitespace
 * before it) that ends a line; then trim.
 * @param raw - The model's answer text.
 */
export function stripAnswerFences(raw: string): string {
  const length = raw.length;
  // runEnd[i]: the first index at or after i that is not whitespace.
  const runEnd = new Int32Array(length + 1);
  runEnd[length] = length;
  for (let i = length - 1; i >= 0; i--) {
    runEnd[i] = isRegexSpace(raw.charCodeAt(i)) ? runEnd[i + 1]! : i;
  }
  const endsLine = (at: number) => at === length || isLineTerminator(raw.charCodeAt(at));
  const startsLine = (at: number) => at === 0 || isLineTerminator(raw.charCodeAt(at - 1));

  let out = '';
  let kept = 0;
  let at = 0;
  while (at < length) {
    let matchEnd = -1;
    if (startsLine(at) && raw.startsWith(FENCE, at)) {
      // ``` then an optional `json`, then every whitespace character after it.
      const afterTag = raw.startsWith('json', at + FENCE.length) ? at + FENCE.length + 4 : at + FENCE.length;
      matchEnd = runEnd[afterTag]!;
    } else {
      // Whitespace (possibly none) then ``` at the end of a line. The
      // whitespace is greedy and a fence is not whitespace, so the fence can
      // only start where the run ends.
      const fenceAt = runEnd[at]!;
      if (raw.startsWith(FENCE, fenceAt) && endsLine(fenceAt + FENCE.length)) {
        matchEnd = fenceAt + FENCE.length;
      }
    }
    if (matchEnd === -1) {
      at += 1;
      continue;
    }
    out += raw.slice(kept, at);
    kept = matchEnd;
    at = matchEnd;
  }
  out += raw.slice(kept);
  return out.trim();
}
