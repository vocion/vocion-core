/**
 * The line core appends to a turn a surface cut off at its time limit
 * (`ask_workspace`, `workspaceTurn.ts`), the way to take it off again, and the
 * row written when the rest of a cut turn never comes.
 *
 * One definition for both directions, so a reader (`turnReadback.ts`) can
 * never drift from the writer.
 */

const NOTICE_HEAD = '_(cut off at the ';
const NOTICE_TAIL = '-second limit for this surface; the rest of the answer lands in this conversation when the turn finishes.)_';
/** Between the text so far and the notice. */
const SEPARATOR = '\n\n';

/**
 * The notice itself.
 * @param seconds - The surface's limit, in whole seconds.
 */
function cutNotice(seconds: number): string {
  return `${NOTICE_HEAD}${seconds}${NOTICE_TAIL}`;
}

/**
 * What a cut turn stores: the text so far, then the notice.
 * @param text - What the agent had said by the limit; may be empty.
 * @param seconds - The surface's limit, in whole seconds.
 */
export function withCutNotice(text: string, seconds: number): string {
  return text ? `${text}${SEPARATOR}${cutNotice(seconds)}` : cutNotice(seconds);
}

/**
 * A stored cut turn's text without core's notice — the agent's own words only.
 * Content that does not end in the notice is returned as it is.
 * @param content - The stored row's content.
 */
export function withoutCutNotice(content: string): string {
  if (!content.endsWith(NOTICE_TAIL)) {
    return content;
  }
  const head = content.lastIndexOf(NOTICE_HEAD);
  const seconds = head < 0 ? '' : content.slice(head + NOTICE_HEAD.length, content.length - NOTICE_TAIL.length);
  if (!/^\d+$/.test(seconds)) {
    return content;
  }
  const text = content.slice(0, head);
  return text.endsWith(SEPARATOR) ? text.slice(0, -SEPARATOR.length) : text;
}

/** How the row saying a cut turn's rest never came begins: no other row begins this way. */
export const FAILED_AFTER_CUT_HEAD = '_(the turn failed after the cut: ';

/**
 * The `failed` row written when a turn already cut at its limit then throws.
 * @param reason - What the run threw, in its own words.
 */
export function failedAfterCut(reason: string): string {
  return `${FAILED_AFTER_CUT_HEAD}${reason})_`;
}
