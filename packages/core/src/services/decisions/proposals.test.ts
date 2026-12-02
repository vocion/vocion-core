/**
 * A PROPOSAL IS ITS OWN APPROVAL DECISION, answered through Review's own
 * decide path, as the person. And what waits on a person elsewhere queues in
 * the dock, answered where it lives. Scoped to the workspace and the
 * conversation. Fixtures are fictional (Northwind).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));
vi.mock('@/services/FeedbackWorkerService', () => ({ enqueue: vi.fn(async () => ({ id: 1 })) }));
vi.mock('@/services/EventService', () => ({ ASK_DECIDED: 'ask.decided', emitEvent: vi.fn(async () => ({ eventId: 1, deduped: false, triggered: [] })) }));
const decide = vi.fn(async (_item: unknown, verb: string) => ({ execution: { status: verb === 'approve' ? 'done' : 'rejected' } }));
const snooze = vi.fn(async () => {});
vi.mock('@/services/ReviewService', () => ({ decide: (...a: unknown[]) => (decide as (...x: unknown[]) => unknown)(...a), snooze: (...a: unknown[]) => (snooze as (...x: unknown[]) => unknown)(...a) }));

const { db } = await import('@/libs/DB');
const { actionRunSchema, askSchema } = await import('@/models/Schema');
const { answerProposal, proposalDecisionView } = await import('./proposals');
const { answerDecision, answerElsewhere, openDecisions, raiseDecision, waitingElsewhere } = await import('./DecisionService');

const ORG = 'org_proposals';
const DANA = 'usr-dana';

async function pending(over: Partial<typeof actionRunSchema.$inferInsert> = {}) {
  const [run] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'hubspot.update', input: { objectType: 'deal', id: '4410', properties: { dealstage: 'negotiation' } }, status: 'pending', invokedBy: 'agent:revenue-lead', proposal: { rationale: 'They signed the LOI.', suggestedDecision: 'approve', origin: { conversationId: 392 } }, ...over }).returning();
  return run!;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(askSchema);
  await db.delete(actionRunSchema);
});

describe('a proposal read as a Decision', () => {
  it('is a permission prompt: the proposer\'s reason, the exact change, Allow once (with whether it can be undone) and Deny, its own conversation', async () => {
    const run = await pending();
    const view = await proposalDecisionView(run);

    expect(view).toMatchObject({ id: run.id, subject: 'proposal', kind: 'approval', state: 'open', agentSlug: 'revenue-lead', conversationId: 392, body: 'They signed the LOI.', href: `/dashboard/inbox/proposal-${run.id}` });
    expect(view.options.map(o => [o.id, o.label])).toEqual([['approve', 'Allow once'], ['reject', 'Deny']]);
    expect(view.options[0]).toMatchObject({ recommended: true });
    expect(view.options[0]!.consequence).toContain('with Undo');
    expect(view.preview).toContain('negotiation');
  });

  it('docks in the conversation it was filed from, beside that conversation\'s questions, oldest first', async () => {
    const run = await pending();
    const { view: ask } = await raiseDecision({ orgId: ORG, conversationId: 392, ownerUserId: DANA, agentSlug: 'revenue-lead', kind: 'input', question: 'Which stage name?' });
    await pending({ proposal: { origin: { conversationId: 999 } } });

    expect((await openDecisions(ORG, 392)).map(d => [d.subject, d.id])).toEqual([['proposal', run.id], ['ask', ask.id]]);
  });
});

describe('answering a proposal', () => {
  it('Approve decides the run as the person through Review\'s own path — the effect is the run, Undo where real', async () => {
    const run = await pending();
    const out = await answerDecision({ orgId: ORG, conversationId: 392, id: run.id, subject: 'proposal', answer: { kind: 'option', optionIds: ['approve'] }, by: DANA, via: 'card' });

    expect(decide).toHaveBeenCalledWith({ kind: 'action', id: run.id }, 'approve', ORG, { reviewedBy: DANA });
    expect(out.effect).toMatchObject({ runId: run.id, actionId: 'hubspot.update', status: 'done', undoable: true });
  });

  it('their own words reject it with their note, for the proposer to revise', async () => {
    const run = await pending();
    await answerDecision({ orgId: ORG, conversationId: 392, id: run.id, subject: 'proposal', answer: { kind: 'free_text', text: 'Use Closed won instead' }, by: DANA, via: 'composer' });

    expect(decide).toHaveBeenCalledWith({ kind: 'action', id: run.id }, 'reject', ORG, { reviewedBy: DANA, note: 'Use Closed won instead', reason: 'Use Closed won instead' });
  });

  it('Skip is "not now": snoozed back to Review, nothing decided', async () => {
    const run = await pending();
    const out = await answerDecision({ orgId: ORG, conversationId: 392, id: run.id, subject: 'proposal', answer: { kind: 'skip' }, by: DANA, via: 'card' });

    expect(snooze).toHaveBeenCalledWith(ORG, { kind: 'action', id: run.id }, expect.any(Date), DANA, { note: 'Skipped from chat' });
    expect(decide).not.toHaveBeenCalled();
    expect(out.view.state).toBe('skipped');
  });

  it('is not found from another conversation or workspace, and a decided one is a conflict', async () => {
    const run = await pending();

    await expect(answerProposal({ orgId: ORG, id: run.id, conversationId: 7, answer: { kind: 'skip' }, by: DANA })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(answerProposal({ orgId: 'org_someone_else', id: run.id, conversationId: null, answer: { kind: 'skip' }, by: DANA })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await db.update(actionRunSchema).set({ status: 'done' });

    await expect(answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA })).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('what waits on a person elsewhere', () => {
  it('queues Needs you questions (theirs or anyone\'s) and proposals from no conversation — never another person\'s, a credential, or another conversation\'s', async () => {
    const { upsertAsk } = await import('@/services/AskService');
    const { ask: mine } = await upsertAsk({ orgId: ORG, ask: { kind: 'ruling', title: 'Archive the Q3 board?', ownerUserId: DANA } });
    const { ask: anyone } = await upsertAsk({ orgId: ORG, ask: { kind: 'input', title: 'Which region is Northwind in?' } });
    await upsertAsk({ orgId: ORG, ask: { kind: 'input', title: 'Not yours', ownerUserId: 'usr-pat' } });
    await upsertAsk({ orgId: ORG, ask: { kind: 'credential', title: 'Paste the API key' } });
    await raiseDecision({ orgId: ORG, conversationId: 392, ownerUserId: DANA, agentSlug: 'revenue-lead', kind: 'input', question: 'In a conversation' });
    const loose = await pending({ proposal: { rationale: 'From a sweep.' } });
    await pending();

    const waiting = await waitingElsewhere(ORG, DANA);

    expect(waiting.map(d => [d.subject, d.id])).toEqual([['ask', mine.id], ['ask', anyone.id], ['proposal', loose.id]]);
  });

  it('is answered where it lives, with no conversation and no turn', async () => {
    const { upsertAsk } = await import('@/services/AskService');
    const { ask } = await upsertAsk({ orgId: ORG, ask: { kind: 'ruling', title: 'Archive the Q3 board?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] } });
    const out = await answerElsewhere({ orgId: ORG, subject: 'ask', id: ask.id, answer: { kind: 'option', optionIds: ['no'] }, by: DANA });

    expect(out.view.answer).toMatchObject({ optionIds: ['no'], via: 'needs_you' });

    const { view: here } = await raiseDecision({ orgId: ORG, conversationId: 392, ownerUserId: DANA, agentSlug: 'revenue-lead', kind: 'input', question: 'Docked here' });

    await expect(answerElsewhere({ orgId: ORG, subject: 'ask', id: here.id, answer: { kind: 'skip' }, by: DANA })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

it('keeps an approved execution failure distinct from a human rejection', async () => {
  const run = await pending({ status: 'failed', decidedBy: DANA });
  const view = await proposalDecisionView(run);

  expect(view.answer?.optionIds).toEqual(['approve']);
});

it('passes the execution error back with the approval effect', async () => {
  const run = await pending();
  decide.mockResolvedValueOnce({ execution: { status: 'failed', error: 'MCP tool reported failure' } } as never);
  const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

  expect(out.effect).toMatchObject({ status: 'failed', error: 'MCP tool reported failure', undoable: false });
});

it('tells the agent a failed run was a refused connection, so the person hears who fixes it', async () => {
  const run = await pending();
  decide.mockResolvedValueOnce({ execution: { status: 'failed', error: 'No HubSpot source is connected in this workspace.' } } as never);
  const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

  // A missing connection is not a kind the action declares, so its words stay:
  // the agent needs them to offer the connect.
  expect(out.effect).toMatchObject({ status: 'failed', failureKind: 'not_authorized', error: 'No HubSpot source is connected in this workspace.' });
});

it('gives a failure nobody can place no kind, so nobody is sent to reconnect', async () => {
  const run = await pending();
  decide.mockResolvedValueOnce({ execution: { status: 'failed', error: 'MCP tool reported failure' } } as never);
  const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

  expect(out.effect).not.toHaveProperty('failureKind');
});

describe('connected action approval context', () => {
  it('names the change and preserves the exact successful arguments for a later reversal', async () => {
    const input = { sourceSlug: 'ledger', tool: 'recategorize', input: { expense_id: '42', expected_account_id: '64', to_account_id: '41', expected_sync_token: '2' }, summary: 'Move Northwind $80 on Oct 2 from Payroll to Benefits' };
    const run = await pending({ actionId: 'mcp.call', input });
    const view = await proposalDecisionView(run);

    expect(view.question).toBe(input.summary);

    const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

    expect(out.effect?.executedInput).toEqual(input);

    const { decisionForModel } = await import('@/libs/decisions/decision');

    expect(decisionForModel(view, out.answer, out.effect)).toContain('"expected_account_id":"64"');
  });
});

// 2026-10-23: "approve" on a bulk decline was reported as "Done. Cleared 100"
// from a bare "done". The effect now carries the action's own line and how
// many records it changed, which Auto reads for the reporting turn.
it('drops the outside app\'s own words when the action itself names the kind, since they can name its account', async () => {
  await import('@/libs/actions/zendesk-create-ticket');
  const run = await pending({ actionId: 'zendesk.create_ticket', input: { subject: 'Card charged twice' } });
  decide.mockResolvedValueOnce({ execution: { status: 'failed', error: 'Zendesk did not accept this workspace\'s connection (401 invalid_token at northwind.zendesk.example).' } } as never);
  const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

  expect(out.effect).toMatchObject({ status: 'failed', failureKind: 'not_authorized', error: null });
});

it('carries the action\'s own result line and its record count on the effect', async () => {
  const input = { refs: ['ask:7', 'proposal:12', 'learning:5'], selection: 'Open decisions waiting 7 days or more' };
  const run = await pending({ actionId: 'review.decline', input });
  decide.mockResolvedValueOnce({ execution: { status: 'done', error: null, result: { line: 'Declined 3 of the 3 on the card. Nothing in that selection is still open.' } } } as never);

  const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

  expect(out.effect).toMatchObject({ status: 'done', resultLine: 'Declined 3 of the 3 on the card. Nothing in that selection is still open.', records: 3 });
});

it('shows an editable domain profile with its evidence, business verbs and no automatic approval countdown', async () => {
  const run = await pending({ actionId: 'seo.save_profile', input: {
    project_id: 8,
    project_title: 'Northwind',
    profile: { website: 'https://example.com', goals: ['organic_leads'], offering: 'Accounting services', evidence: { offering: 'https://example.com/services' } },
  } });
  const view = await proposalDecisionView(run, { deadline: { at: '2027-01-01T00:00:00Z', defaultLabel: 'Approve' } });

  expect(view.presentation).toBe('review');
  expect(view.question).toBe('Save the SEO profile: Northwind');
  expect(view.preview).toContain('Accounting services');
  expect(view.preview).toContain('https://example.com/services');
  expect(view.options[0]?.label).toBe('Save the profile');
  expect(view.hrefLabel).toBe('Review and edit');
  expect(view.deadline).toBeUndefined();
});

it('hands the actual saved profile to the continuation instead of the pre-edit proposal', async () => {
  const run = await pending({ actionId: 'seo.save_profile', input: { project_id: 8, profile: { goals: ['rankings'] } } });
  decide.mockResolvedValueOnce({ execution: { status: 'done', result: { savedProfile: { goals: ['organic_leads'], offering: 'Reviewed offering' } } } } as never);
  const out = await answerProposal({ orgId: ORG, id: run.id, conversationId: 392, answer: { kind: 'option', optionIds: ['approve'] }, by: DANA });

  expect(out.effect?.resultContext).toContain('Organic leads');
  expect(out.effect?.resultContext).toContain('Reviewed offering');
  expect(out.effect?.resultContext).not.toContain('Rankings');
});
