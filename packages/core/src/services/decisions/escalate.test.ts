/**
 * THE ESCALATION RULE, IN ONE PLACE: every producer that used to put a card
 * in front of a person reaches them as the Decision it is, or — inside the
 * trust bar — as a Done receipt. Fixtures are fictional (Northwind, Kestrel
 * Capital).
 */
import type { AgentEvent } from '@/services/agents/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { actionRunSchema, askSchema } = await import('@/models/Schema');
const { escalate } = await import('./escalate');

const ORG = 'org_escalate';
const turn = { orgId: ORG, conversationId: 392, userId: 'usr-dana', agentSlug: 'revenue-lead' };

function decisionOf(out: AgentEvent[] | null) {
  const e = (out ?? []).find(x => x.type === 'decision');
  return e && e.type === 'decision' ? e.decision : null;
}

beforeEach(async () => {
  await db.delete(askSchema);
  await db.delete(actionRunSchema);
});

describe('an action only an end user\'s tap can run', () => {
  it('raises no approval for it, since Allow once could only fail, and says why on the turn', async () => {
    const chat = { type: 'recommended_action' as const, recommendation: { actionId: 'third_party_live_chat.start', input: {}, label: 'Chat with a rep', agentSlug: 'revenue-lead', suggestedDecision: 'approve' as const } };
    const out = await escalate(chat, turn);

    expect(out).toEqual([{ type: 'tool_error', tool: 'decision', message: expect.stringContaining('runs only when an end user taps it') }]);
    expect(await db.select().from(askSchema)).toEqual([]);
    expect(await db.select().from(actionRunSchema)).toEqual([]);
  });
});

describe('a revision replaces the draft it revises (2026-10-23)', () => {
  const rec = (label: string, body: string, extra: Record<string, unknown> = {}) => ({ type: 'recommended_action' as const, recommendation: { actionId: 'hubspot.update', input: { objectType: 'deal', id: '4410', properties: { description: body } }, label, agentSlug: 'revenue-lead', suggestedDecision: 'approve' as const, ...extra } });

  it('the same action on the same record: the old ask is withdrawn and the new card says it revises it', async () => {
    const first = decisionOf(await escalate(rec('Update the Northwind deal note', 'Lead with the price.'), turn))!;
    const out = await escalate(rec('Update the Northwind deal note, leading with the talks offer', 'Lead with the talks offer.'), turn);

    const events = (out ?? []).filter(e => e.type === 'decision').map(e => (e.type === 'decision' ? e.decision : null)!);

    expect(events.map(d => [d.id === first.id, d.state])).toEqual([[true, 'withdrawn'], [false, 'open']]);
    expect(events[1]!.revises).toBe(first.id);

    const rows = await db.select().from(askSchema);

    expect(rows.map(r => r.status).sort()).toEqual(['open', 'superseded']);
    expect(rows.find(r => r.status === 'superseded')!.decisionNote).toContain('Revised: Update the Northwind deal note, leading with the talks offer');
  });

  it('the agent\'s own link wins, even with no record named', async () => {
    const send = (label: string, extra: Record<string, unknown> = {}) => ({ type: 'recommended_action' as const, recommendation: { actionId: 'gmail.send', input: { to: 'dana@northwind.example', subject: label, body: 'Hi', draft: true }, label, agentSlug: 'revenue-lead', suggestedDecision: 'approve' as const, ...extra } });
    const first = decisionOf(await escalate(send('Draft the intro ask'), turn))!;
    const out = await escalate(send('Draft the softer intro ask', { supersedes: first.id }), turn);
    const revised = (out ?? []).map(e => (e.type === 'decision' ? e.decision : null)).find(d => d?.state === 'open')!;

    expect(revised.revises).toBe(first.id);
    expect((await db.select().from(askSchema)).filter(r => r.status === 'open').map(r => r.id)).toEqual([revised.id]);
  });

  it('a different action stays its own decision: both wait', async () => {
    await escalate(rec('Update the Northwind deal note', 'Lead with the price.'), turn);
    const other = decisionOf(await escalate({ type: 'recommended_action', recommendation: { actionId: 'gmail.send', input: { to: 'pat@northwind.example' }, label: 'Send the price list', suggestedDecision: 'approve' } }, turn))!;

    expect(other.revises).toBeUndefined();
    expect((await db.select().from(askSchema)).filter(r => r.status === 'open')).toHaveLength(2);
  });
});

describe('outside trust: an approval', () => {
  it('a recommendation is an approval docked in the conversation, Approve running the action as the person', async () => {
    const out = await escalate({ type: 'recommended_action', recommendation: { actionId: 'hubspot.update', input: { objectType: 'deal', id: '4410', properties: { dealstage: 'negotiation' } }, label: 'Move Northwind to Negotiation', rationale: 'They signed the LOI.', agentSlug: 'revenue-lead', suggestedDecision: 'approve' } }, turn);
    const d = decisionOf(out);

    expect(d).toMatchObject({ kind: 'approval', question: 'Move Northwind to Negotiation', body: 'They signed the LOI.', conversationId: 392, ownerUserId: 'usr-dana', agentSlug: 'revenue-lead', state: 'open' });
    expect(d!.options.map(o => [o.id, o.recommended ?? false, o.hasEffect ?? false])).toEqual([['approve', true, true], ['reject', false, false]]);

    const [ask] = await db.select().from(askSchema);

    expect(ask!.options[0]!.action).toEqual({ id: 'hubspot.update', input: { objectType: 'deal', id: '4410', properties: { dealstage: 'negotiation' } } });
    // A permission prompt: Allow once / Deny, the exact change previewed.
    expect(d!.options.map(o => o.label)).toEqual(['Allow once', 'Deny']);
    expect(d!.preview).toBe('deal #4410\ndealstage → negotiation');
  });

  it('the agent\'s own "reject" puts Reject first', async () => {
    const d = decisionOf(await escalate({ type: 'recommended_action', recommendation: { actionId: 'gmail.send', input: { to: 'pat@northwind.example' }, label: 'Send the price list', suggestedDecision: 'reject' } }, turn));

    expect(d!.options.map(o => o.id)).toEqual(['reject', 'approve']);
  });

  it('a proposal waiting on approval is its own approval Decision — no second row', async () => {
    const [run] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'gmail.send', input: { to: 'pat@northwind.example', subject: 'Renewal' }, status: 'pending', proposal: { rationale: 'Renewal is 11 days out.', suggestedDecision: 'approve', origin: { conversationId: 392 } } }).returning();
    const d = decisionOf(await escalate({ type: 'card', card: { id: 'card_1', kind: 'action', title: 'Send renewal', actions: [{ label: 'Approve', actionId: 'gmail.send', input: {}, style: 'primary' }], source: {}, runId: run!.id, state: 'filed' } }, turn));

    expect(d).toMatchObject({ id: run!.id, subject: 'proposal', kind: 'approval', state: 'open', conversationId: 392 });
    expect(d!.options.find(o => o.id === 'approve')!.consequence).toContain('no automatic undo');
    expect(await db.select().from(askSchema)).toHaveLength(0);
  });

  it('the approval gate is a gate Decision, its payload one move away', async () => {
    const d = decisionOf(await escalate({ type: 'hitl_gate', gate: { name: 'send-followup', question: 'Send this follow-up to Kestrel Capital?', payload: { to: 'ops@kestrel.example' } } }, turn));

    expect(d).toMatchObject({ kind: 'approval', question: 'Send this follow-up to Kestrel Capital?', options: [{ id: 'approve' }, { id: 'reject' }] });

    const [ask] = await db.select().from(askSchema);

    expect(ask!.kind).toBe('gate');
    expect(ask!.contextMd).toContain('ops@kestrel.example');
  });
});

describe('inside trust: it ran', () => {
  it('a recommendation the thread files on its trust bar and that ran is a Done receipt — Undo only where real', async () => {
    const file = vi.fn(async () => ({ runId: 88, status: 'done' }));
    const out = await escalate({ type: 'recommended_action', recommendation: { actionId: 'hubspot.update', input: {}, label: 'Move Northwind to Negotiation' } }, { ...turn, file });

    expect(out).toEqual([{ type: 'receipt', receipt: { runId: 88, actionId: 'hubspot.update', label: 'Move Northwind to Negotiation', undoable: true } }]);
    expect(await db.select().from(askSchema)).toHaveLength(0);
  });

  it('the Done receipt carries the link the run says it made, so the person can open it in one move', async () => {
    const made = { text: 'Ticket opened', href: 'https://help.example.com/hc/en-us/requests/71', linkLabel: 'Ticket #71' };
    const [run] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'zendesk.create_ticket', input: {}, status: 'done', result: { ticketId: 71, receipt: made } }).returning();
    const file = vi.fn(async () => ({ runId: run!.id, status: 'done' }));

    const out = await escalate({ type: 'recommended_action', recommendation: { actionId: 'zendesk.create_ticket', input: {}, label: 'Create a ticket' } }, { ...turn, file });

    expect(out).toHaveLength(1);
    expect(out![0]).toMatchObject({ type: 'receipt', receipt: { runId: run!.id, label: 'Create a ticket', outcome: made } });
  });

  it('…and one left pending is the proposal\'s own approval', async () => {
    const [run] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'hubspot.update', input: {}, status: 'pending', proposal: { origin: { conversationId: 392 } } }).returning();
    const d = decisionOf(await escalate({ type: 'recommended_action', recommendation: { actionId: 'hubspot.update', input: {}, label: 'Move Northwind' } }, { ...turn, file: async () => ({ runId: run!.id, status: 'pending' }) }));

    expect(d).toMatchObject({ subject: 'proposal', id: run!.id });
  });
});

describe('an unclear instruction, several paths, a setup step', () => {
  it('Draft needed is one question — draft it here first — never filed as it stands', async () => {
    const d = decisionOf(await escalate({ type: 'recommended_action', recommendation: { actionId: 'objects.propose_candidate', input: { objectType: 'request', title: 'Export the viewer list' }, label: 'File "Export the viewer list" as a request', draft: { prompt: 'Draft the full request…', missing: 'story, acceptance' } } }, turn));

    expect(d).toMatchObject({ kind: 'question', question: 'File "Export the viewer list" as a request', body: 'Not filed yet: story, acceptance', options: [{ id: 'draft', label: 'Draft it here', recommended: true }] });
  });

  it('a ruling is a choice, each option keeping what it runs', async () => {
    const d = decisionOf(await escalate({ type: 'recommended_action', recommendation: { actionId: 'ask.file', label: 'Rule: copy-link on locked rows?', input: { title: 'Copy-link on locked rows?', kind: 'ruling', options: [{ id: 'hide', label: 'Hide on locked rows', recommended: true }, { id: 'upsell', label: 'Show with upsell', action: { id: 'objects.update_meta', input: { objectId: 7 } } }] } } }, turn));

    expect(d).toMatchObject({ kind: 'choice', question: 'Copy-link on locked rows?' });
    expect(d!.options.map(o => [o.id, o.hasEffect ?? false])).toEqual([['hide', false], ['upsell', true]]);
  });

  it('a connect card is a setup step whose options open the login or the token form, named for the connector', async () => {
    const d = decisionOf(await escalate({ type: 'card', card: { id: 'card_9', kind: 'link', title: 'Connect GitHub', actions: [], source: {}, href: '/api/connect/github/start?connector=github&returnTo=%2Fdashboard%2Fchat%3Fconversation%3D392', hrefLabel: 'Connect GitHub', secondaryHref: '/dashboard/connectors?add=github&paste=1', secondaryHrefLabel: 'Paste a token', state: 'proposed' } }, turn));

    expect(d).toMatchObject({ kind: 'setup', question: 'Connect GitHub' });
    expect(d!.options).toEqual([
      expect.objectContaining({ id: 'connect:github', href: '/api/connect/github/start?connector=github&returnTo=%2Fdashboard%2Fchat%3Fconversation%3D392', recommended: true }),
      expect.objectContaining({ id: 'paste:github', href: '/dashboard/connectors?add=github&paste=1' }),
    ]);
  });

  it('a connect card raised at a publish step carries the Project it is about onto the Decision', async () => {
    const d = decisionOf(await escalate({ type: 'card', card: { id: 'card_p', kind: 'link', title: 'Connect GitHub', actions: [], source: {}, href: '/api/connect/github/start?connector=github', hrefLabel: 'Log in with GitHub', about: [{ type: 'data_room', id: '12' }], state: 'proposed' } }, turn));

    expect(d!.refs).toEqual([expect.objectContaining({ type: 'data_room', id: '12' })]);
  });

  it('a recommendation with nothing to press, or a card it does not know, is no Decision', async () => {
    expect(await escalate({ type: 'recommended_action', recommendation: { actionId: '', input: {}, label: 'Talk to Pat' } }, turn)).toEqual([]);
    expect(await escalate({ type: 'card', card: { id: 'c', kind: 'record', title: 'Request #4', actions: [], source: {}, state: 'proposed' } }, turn)).toEqual([]);
    expect(await escalate({ type: 'response_delta', delta: 'hi' }, turn)).toBeNull();
  });

  it('a step whose effect has a picture (the kind says so) carries that look on the option that runs it, and its link is the other way to take it', async () => {
    const d = decisionOf(await escalate({ type: 'card', card: { id: 'card_b', kind: 'brand', title: 'Make it yours: Northwind', body: 'Read from northwind.example.', fields: [{ label: 'Note', value: 'No dark logo found.' }], actions: [{ label: 'Use this brand', actionId: 'org.brand_apply', input: { name: 'Northwind', accent: '#1f6feb' }, style: 'primary' }], source: {}, href: '/dashboard/brand?draft=x', hrefLabel: 'Adjust', state: 'proposed' } }, turn));

    expect(d).toMatchObject({ kind: 'setup', question: 'Make it yours: Northwind', body: 'Read from northwind.example. No dark logo found.' });
    expect(d!.options).toEqual([
      expect.objectContaining({ id: 'do', label: 'Use this brand', recommended: true, hasEffect: true, look: { renderer: 'brand', data: { name: 'Northwind', accent: '#1f6feb' } } }),
      expect.objectContaining({ id: 'adjust', label: 'Adjust', href: '/dashboard/brand?draft=x' }),
    ]);
  });
});

describe('a suggestion is never a Decision card (founder, 2026-10-09: "doesn\'t trap them in cards")', () => {
  it('raises nothing for the follow-ups a turn ended with', async () => {
    const out = await escalate({ type: 'suggestions', items: [{ label: 'Draft the reply to Dana', prompt: 'Draft the reply to Dana' }] }, turn);

    expect(decisionOf(out)).toBeNull();
    expect(await db.select().from(askSchema)).toHaveLength(0);
  });
});
