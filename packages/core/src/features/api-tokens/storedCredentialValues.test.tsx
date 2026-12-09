/**
 * The stored-values load behind both edit forms (`useStoredCredentialValues`),
 * tested on its own for the one rule neither form can reach: values loaded
 * for one credential are never handed out as another's.
 *
 * Both forms only ever switch credential through a closed edit (the API
 * credentials form remounts per row, and the source dialog closes its edit
 * when another credential is picked), so the hook is driven directly here,
 * from one credential straight to the next.
 */

import { beforeEach, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';

const revealStoredCredentialValues = vi.fn();

vi.mock('./revealCredential', () => ({
  revealStoredCredentialValues: (tokenId: string) => revealStoredCredentialValues(tokenId),
}));

const { useStoredCredentialValues } = await import('./storedCredentialValues');

/** What every render of {@link LoadProbe} saw, as `<tokenId>:<status>:<token value>`. */
const seen: string[] = [];

/**
 * Renders nothing, and records what the hook answered on every render.
 * @param props - Component props.
 * @param props.tokenId - The credential whose values to load.
 */
function LoadProbe({ tokenId }: { tokenId: string }) {
  const load = useStoredCredentialValues(tokenId);
  seen.push(`${tokenId}:${load.status}:${load.status === 'ready' ? load.values.token : ''}`);
  return null;
}

beforeEach(() => {
  seen.length = 0;
  revealStoredCredentialValues.mockReset();
});

it('never answers one credential with the values loaded for another', async () => {
  revealStoredCredentialValues.mockResolvedValueOnce({ status: 'ok', values: { token: 'northwind-token' } });
  // The second credential's values stay on their way, so every render after
  // the switch is one where they have not arrived.
  revealStoredCredentialValues.mockReturnValueOnce(new Promise(() => {}));
  const view = await render(<LoadProbe tokenId="cred_northwind" />);
  await vi.waitFor(() => expect(seen).toContain('cred_northwind:ready:northwind-token'));

  await view.rerender(<LoadProbe tokenId="cred_kestrel" />);
  await vi.waitFor(() => expect(revealStoredCredentialValues).toHaveBeenCalledWith('cred_kestrel'));

  expect(seen.filter(entry => entry.startsWith('cred_kestrel:'))).not.toContain('cred_kestrel:ready:northwind-token');
  expect(seen.at(-1)).toBe('cred_kestrel:loading:');
});
