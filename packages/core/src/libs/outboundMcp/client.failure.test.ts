import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ transportFailure: false, refused: false, requestInit: undefined as RequestInit | undefined }));
const sdk = vi.hoisted(() => ({
  StreamableHTTPError: class extends Error {
    constructor(readonly code: number | undefined, message: string | undefined) {
      super(message);
    }
  },
}));
vi.mock('@/libs/net/publicUrl', () => ({ resolvesPublicly: async () => ({ ok: true }) }));
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: class {
    constructor(_url: URL, opts: { requestInit?: RequestInit }) {
      state.requestInit = opts.requestInit;
    }
  },
  StreamableHTTPError: sdk.StreamableHTTPError,
}));
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    async connect() {
      if (state.transportFailure) {
        throw new Error('Bearer secret-provider-response');
      }
      if (state.refused) {
        throw new sdk.StreamableHTTPError(401, 'Bearer secret-provider-response');
      }
    }

    async close() {}

    async callTool() {
      return { isError: true, content: [{ type: 'text', text: 'secret-provider-response' }] };
    }
  },
}));
const { withMcp, callMcpTool, McpUnauthorized } = await import('./client');

it('preserves a known tool failure instead of claiming transport uncertainty', async () => {
  state.transportFailure = false;

  await expect(withMcp({ baseUrl: 'https://example.com/mcp', token: 'test' }, client => callMcpTool(client, { name: 'write', inputSchema: { type: 'object' } }, {}))).rejects.toThrow('This execution is not pending');
});

describe('transport failures', () => {
  it('keeps raw provider responses out of errors', async () => {
    state.transportFailure = true;

    await expect(withMcp({ baseUrl: 'https://example.com/mcp', token: 'test' }, async () => null)).rejects.toThrow('MCP request failed. A submitted write may have succeeded; inspect provider state before retrying.');

    state.transportFailure = false;
  });

  it('says a refused credential is refused, without the provider words', async () => {
    state.refused = true;

    const refused = withMcp({ baseUrl: 'https://example.com/mcp', token: 'test' }, async () => null);

    await expect(refused).rejects.toBeInstanceOf(McpUnauthorized);
    await expect(refused).rejects.not.toThrow('secret');

    state.refused = false;
  });
});

describe('extra headers', () => {
  it('sends one beside the bearer, keyed lowercase, and never lets one replace the bearer', async () => {
    await withMcp({ baseUrl: 'https://example.com/mcp', token: 'test' }, async () => null, { 'X-Northwind-User-Token': 'end-user-1', 'authorization': 'Bearer forged' });

    expect(state.requestInit).toEqual({ headers: { 'x-northwind-user-token': 'end-user-1', 'Authorization': 'Bearer test' }, redirect: 'error' });
  });

  it('sends only the bearer when there are none', async () => {
    await withMcp({ baseUrl: 'https://example.com/mcp', token: 'test' }, async () => null);

    expect(state.requestInit).toEqual({ headers: { Authorization: 'Bearer test' }, redirect: 'error' });
  });
});
