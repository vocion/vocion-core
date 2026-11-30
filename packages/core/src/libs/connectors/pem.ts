/**
 * A PEM private key, put back together however it was pasted.
 *
 * A key reaches the vault the way a browser or a JSON file handed it over: an
 * Apple `.p8` pasted into a one-line input arrives with its line breaks
 * removed, a Google `private_key` copied out of the JSON carries literal `\n`
 * sequences, and a key copied from a chat may have spaces where the breaks
 * were. Node's key parser takes none of those, so every reader of a pasted key
 * rebuilds it here: the BEGIN line, the base64 body in 64-character lines,
 * the END line.
 */

const PEM = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/;

/**
 * The key as a well-formed PEM block, or null when there is no PEM block in it.
 * @param raw - The key as stored.
 */
export function pemKey(raw: string): string | null {
  const match = PEM.exec(raw.replace(/\\n/g, '\n'));
  if (!match) {
    return null;
  }
  const label = match[1]!;
  const body = match[2]!.replace(/\s+/g, '');
  if (!body || !/^[A-Z0-9+/]+={0,2}$/i.test(body)) {
    return null;
  }
  const lines = body.match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}
