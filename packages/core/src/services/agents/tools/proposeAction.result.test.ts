import type { RuntimeContext } from '../types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');
const result = vi.hoisted(() => ({ status: 'failed', error: 'MCP writes require an explicit Review decision.' }));
const EXPLICIT_REVIEW = 'MCP writes require an explicit Review decision.';
/** A connection that has lapsed, which only the generic reading places. */
const REFUSED = 'Ledger write refused: the credential has expired.';
const propose = vi.hoisted(() => vi.fn(async () => ({ runId: 8603, outcome: 'created', result: null, ...result })));
vi.mock('@/services/ActionService', async importOriginal => ({ ...await importOriginal<typeof import('@/services/ActionService')>(), proposeAction: propose }));
vi.mock('../wikiDecision', () => ({ wikiPassagesUnread: async () => null }));
vi.mock('../owedDecision', () => ({ personSaidToDecide: async () => ({ said: true }) }));
const { runProposal } = await import('./proposeAction');
const ctx = { orgId: 'org', agentSlug: 'bookkeeper', userId: 'owner', connectorSources: ['ledger'], sourceKinds: { ledger: 'mcp' }, emit: vi.fn() } as unknown as RuntimeContext;
const req = { actionId: 'mcp.call', input: { sourceSlug: 'ledger' }, confidence: 1, rationale: 'User correction', suggestedDecision: 'approve' as const, suggestedDecisionReason: 'User correction' };
const { registerAction } = await import('@/libs/actions/registry');
const { handoffFailureKind } = await import('@/services/handoff/ticketHandoff');

/**
 * A ticket action that reads its failures the way Zendesk's does, with no
 * connection of its own to check first, so the run reaches the failed branch.
 */
const TICKET_ACTION_ID = 'test.propose_result_ticket';
const ZENDESK_REFUSED = 'Zendesk did not accept this workspace\'s connection (401 invalid_token at northwind.zendesk.example)';
const ZENDESK_BUSY = 'Zendesk could not be reached or was busy, so the ticket may not be open yet: 503 at northwind.zendesk.example';
registerAction({
  id: TICKET_ACTION_ID,
  name: 'Test ticket hand-off',
  description: 'A test-only ticket whose failures are read by the Zendesk hand-off.',
  inputSchema: z.object({ subject: z.string() }),
  grant: 'test_propose_result_ticket',
  external: true,
  failureKind: handoffFailureKind,
  execute: async () => ({ ok: true }),
});
const ticketReq = { actionId: TICKET_ACTION_ID, input: { subject: 'Card charged twice' }, confidence: 1, rationale: 'Person asked', suggestedDecision: 'approve' as const, suggestedDecisionReason: 'Person asked' };

/** The failure line put under the turn, as the person sees it. */
function failedReceiptError(): unknown {
  const sent = vi.mocked(ctx.emit).mock.calls.map(call => call[0] as { type: string; receipt?: { status: string; error?: string } });
  return sent.find(event => event.type === 'receipt' && event.receipt?.status === 'failed')?.receipt?.error;
}

describe('proposal result reported to the model', () => {
  beforeEach(() => {
    propose.mockClear();
    vi.mocked(ctx.emit).mockClear();
    result.status = 'failed';
    result.error = EXPLICIT_REVIEW;
  });

  it('never labels a failed action DONE', async () => {
    const text = await runProposal(ctx, req, { tool: 'propose_action' });

    expect(text).toContain('FAILED');
    expect(text).toContain('explicit Review');
    expect(text).not.toContain('is DONE');
  });

  it('keeps a missing connection\'s own words for the model, so it can still offer the connect', async () => {
    result.error = REFUSED;
    const text = await runProposal(ctx, req, { tool: 'propose_action' });

    // Only a kind the action itself declares hides the words; the generic
    // reading does not, because noteConnectionNeeded reads this text.
    expect(text).toContain('FAILED');
    expect(text).toContain('credential has expired');
  });

  it('tells the model why it failed, that a later ask is a new attempt, and the ways forward when it keeps failing', async () => {
    result.error = REFUSED;
    const text = await runProposal(ctx, req, { tool: 'propose_action' });

    expect(text).toContain('connection is not authorized');
    expect(text).toContain('when the person asks for it again, put it up again');
    expect(text).toContain('try again in a little while, start a new chat, or contact support');
  });

  it('tells a ticket Zendesk refused as a connection an admin must reconnect, with none of Zendesk\'s own words', async () => {
    result.error = ZENDESK_REFUSED;
    const text = await runProposal(ctx, ticketReq, { tool: 'propose_action' });

    expect(text).toContain('FAILED');
    expect(text).toContain('refused this workspace\'s connection');
    expect(text).toContain('a workspace admin has to reconnect it');
    expect(text).toContain('try again in a little while, start a new chat, or contact support');
    expect(text).not.toContain('invalid_token');
    expect(text).not.toContain('northwind.zendesk.example');
    expect(failedReceiptError()).toContain('refused this workspace\'s connection');
    expect(failedReceiptError()).not.toContain('invalid_token');
  });

  it('tells a ticket Zendesk could not take as a busy app worth trying again, with none of Zendesk\'s own words', async () => {
    result.error = ZENDESK_BUSY;
    const text = await runProposal(ctx, ticketReq, { tool: 'propose_action' });

    expect(text).toContain('could not be reached or was busy');
    expect(text).toContain('offer to try again');
    expect(text).not.toContain('503');
    expect(text).not.toContain('northwind.zendesk.example');
    expect(failedReceiptError()).toContain('could not be reached or was busy');
    expect(failedReceiptError()).not.toContain('northwind.zendesk.example');
  });

  it('keeps explicit-Review actions as agent proposals even for an owner correction', async () => {
    result.status = 'pending';
    const text = await runProposal(ctx, req, { tool: 'propose_action' });

    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ principal: expect.objectContaining({ kind: 'agent' }) }));
    expect(text).toContain('PENDING');
  });
});
