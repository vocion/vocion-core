import { describe, expect, it } from 'vitest';
import { mcpConfigSchema } from './sources';

describe('MCP source config', () => {
  it('defaults to one workspace token', () => {
    expect(mcpConfigSchema.parse({ readTools: ['a'] })).toMatchObject({ auth: 'token', writeTools: [] });
  });

  it('takes a per-person source with an HTTPS endpoint and reads only', () => {
    expect(mcpConfigSchema.parse({ auth: 'person', url: 'https://knowledge.example/mcp', readTools: ['a'] })).toMatchObject({ auth: 'person', url: 'https://knowledge.example/mcp' });
  });

  it('refuses a per-person source with no endpoint, a plain-HTTP one, or writes', () => {
    expect(mcpConfigSchema.safeParse({ auth: 'person', readTools: ['a'] }).success).toBe(false);
    expect(mcpConfigSchema.safeParse({ auth: 'person', url: 'http://knowledge.example/mcp' }).success).toBe(false);
    expect(mcpConfigSchema.safeParse({ auth: 'person', url: 'https://knowledge.example/mcp', writeTools: ['b'] }).success).toBe(false);
  });

  it('takes an endUserHeader on a reads-only token source', () => {
    expect(mcpConfigSchema.parse({ endUserHeader: 'x-northwind-user-token', readTools: ['my_orders'] }).endUserHeader).toBe('x-northwind-user-token');
  });

  it('refuses an endUserHeader that is not a header name, or one the credential or the MCP transport sets, in any case', () => {
    for (const endUserHeader of ['x northwind', 'Authorization', 'content-type', 'Mcp-Session-Id', 'mcp-protocol-version', 'Last-Event-ID']) {
      expect(mcpConfigSchema.safeParse({ endUserHeader, readTools: ['a'] }).success).toBe(false);
    }
  });

  it('refuses an endUserHeader beside writes, act tools, an updates tool or a per-person sign-in', () => {
    const base = { endUserHeader: 'x-northwind-user-token', readTools: ['a'] };

    expect(mcpConfigSchema.safeParse({ ...base, writeTools: ['b'] }).success).toBe(false);
    expect(mcpConfigSchema.safeParse({ ...base, actTools: ['b'] }).success).toBe(false);
    expect(mcpConfigSchema.safeParse({ ...base, updatesTool: 'a' }).success).toBe(false);
    expect(mcpConfigSchema.safeParse({ ...base, auth: 'person', url: 'https://knowledge.example/mcp' }).success).toBe(false);
  });
});
