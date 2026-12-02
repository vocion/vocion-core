/**
 * "go" KEEPS THE THREAD (conversation 360, 2026-09-29).
 *
 * The person asked for a copy-link button, the PM filed request #224 and put
 * up two build cards; both ran on the trust bar (5016, 5018). The person said
 * "go". The replay told the second turn each card was "on the person's
 * screen" to decide — two undecided duplicates — and the recommend_action
 * tool's own row replayed one of them a second time. The PM tried to withdraw
 * #5016 (it had started the build) and then said it had no context.
 *
 * Now a card replays as ONE call, as what its proposal is when the history is
 * assembled: ran (and what it did), failed, turned down, or still waiting.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { actionRunSchema } = await import('@/models/Schema');
const { historyMessages, outcomeOf, toolsMarker, withLiveCardState } = await import('./historyTools');

const ORG = 'org_live_cards';

// The stored turn, shaped like conversation 360's second assistant row.
const turn = {
  role: 'assistant' as const,
  id: 1001,
  content: 'Filed as request #224, and the build card is below.',
  runs: [
    { type: 'tool', name: 'recommend_action', input: { label: 'Start the build', action_id: 'factory.dispatch_task' }, output: '{"ok":false,"error":"action_input for factory.dispatch_task is invalid — requestId: Too small"}' },
    { type: 'tool', name: 'file_request', input: { title: 'Add a copy-link button' }, output: 'objects.propose_candidate is DONE: filed as request #224' },
    { type: 'tool', name: 'recommend_action', input: { label: 'Start the build — copy-link', action_id: 'factory.dispatch_task' }, output: 'Surfaced a one-tap recommendation to the user: "Start the build — copy-link".' },
    { type: 'card', label: 'Start the build — copy-link', actionId: 'factory.dispatch_task', input: { requestId: 224 }, runId: 5016, state: 'decided' },
  ],
};

function cardResults(messages: ReturnType<typeof historyMessages>): string[] {
  return messages.filter(m => m.role === 'tool' && m.name === 'recommend_action').map(m => (m as { content: string }).content);
}

afterAll(async () => {
  await db.delete(actionRunSchema);
});

describe('a card replays once, as what it became', () => {
  it('drops the tool\'s own "Surfaced" row beside the card it became, and keeps a refused call', () => {
    const calls = historyMessages(turn)[0] as { toolCalls: Array<{ name: string }> };

    expect(calls.toolCalls.map(c => c.name)).toEqual(['recommend_action', 'file_request', 'recommend_action']);
    expect(cardResults(historyMessages(turn))[0]).toMatch(/^Error: |"ok":false/);
  });

  it('a stored card that ran on the spot says it ran, and not to put it up, start it again or withdraw it', () => {
    const [, card] = cardResults(historyMessages(turn));

    expect(card).toMatch(/ran \(proposal #5016 executed\)/);
    expect(card).toMatch(/do not put it up again, start it a second time or withdraw it/);
    expect(card).not.toMatch(/on the person's screen/);
  });

  it('a card still waiting binds "go" to itself', () => {
    const waiting = { ...turn, runs: [{ type: 'card', label: 'Start the build', actionId: 'factory.dispatch_task', runId: 5015 }] };

    expect(cardResults(historyMessages(waiting))[0]).toMatch(/"go"/);
    expect(cardResults(historyMessages(waiting))[0]).toMatch(/decide_proposal 5015/);
  });

  it('says what a start did: planning first, or the build run it queued', () => {
    expect(outcomeOf({ planning: true, requestId: 224, why: 'the paths span 3 packages' })).toBe('it started request #224 by planning first (the paths span 3 packages); the build starts when the plan is approved');
    expect(outcomeOf({ workerRunId: 409, requestId: 130 })).toBe('it started build run #409 for request #130');
    expect(outcomeOf({ objectId: 224, objectType: 'request' })).toBe('it wrote request #224');
    expect(outcomeOf(null)).toBeUndefined();
  });
});

describe('withLiveCardState — the proposal as it stands when the history is assembled', () => {
  it('reads each card\'s run: a card stored "filed" that has since run replays as run, with what it did', async () => {
    const [done] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'factory.dispatch_task', input: { requestId: 224 }, status: 'done', result: { planning: true, requestId: 224, why: 'the paths span 3 packages' } }).returning({ id: actionRunSchema.id });
    const [failed] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'factory.dispatch_task', input: { requestId: 224 }, status: 'failed', error: `already building: run #${done!.id}` }).returning({ id: actionRunSchema.id });
    const stored = [
      { role: 'user' as const, content: 'Add a copy-link button.' },
      { ...turn, runs: [
        { type: 'card', label: 'Start the build', actionId: 'factory.dispatch_task', runId: done!.id, state: 'filed' },
        { type: 'card', label: 'Approve build', actionId: 'factory.dispatch_task', runId: failed!.id, state: 'filed' },
      ] },
    ];

    const live = await withLiveCardState(ORG, stored);
    const results = cardResults(historyMessages(live![1]!));

    expect(results[0]).toMatch(new RegExp(`ran \\(proposal #${done!.id} executed\\): it started request #224 by planning first`));
    expect(results[1]).toMatch(/was approved and failed .*already building/);
    expect(toolsMarker(live![1]!.runs)).toMatch(/ran: it started request #224/);
  });

  it('replays a refused connection as its kind, never the outside app\'s own words', async () => {
    const vendorWords = 'Zendesk did not accept this workspace\'s connection: Zendesk refused the OAuth token: invalid_token at northwind.zendesk.example';
    const [refused] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'zendesk.create_ticket', input: {}, status: 'failed', error: vendorWords }).returning({ id: actionRunSchema.id });
    const stored = [
      { role: 'user' as const, content: 'Open a ticket about my card.' },
      { ...turn, runs: [{ type: 'card', label: 'Create a ticket', actionId: 'zendesk.create_ticket', runId: refused!.id, state: 'filed' }] },
    ];

    const results = cardResults(historyMessages((await withLiveCardState(ORG, stored))![1]!));

    expect(results[0]).toContain('refused this workspace\'s connection');
    expect(results[0]).not.toContain('invalid_token');
    expect(results[0]).not.toContain('northwind.zendesk.example');
  });

  it('tells the next turn a failed card can go up again, why it failed, and the ways forward when it keeps failing', async () => {
    const [refused] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'zendesk.create_ticket', input: {}, status: 'failed', error: 'Zendesk did not accept this workspace\'s connection (401 invalid_token at northwind.zendesk.example)' }).returning({ id: actionRunSchema.id });
    const [busy] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'zendesk.create_ticket', input: {}, status: 'failed', error: 'Zendesk could not be reached or was busy, so the ticket may not be open yet: 503 at northwind.zendesk.example' }).returning({ id: actionRunSchema.id });
    const stored = [
      { role: 'user' as const, content: 'Open a ticket about my card.' },
      { ...turn, runs: [
        { type: 'card', label: 'Create a ticket', actionId: 'zendesk.create_ticket', runId: refused!.id, state: 'filed' },
        { type: 'card', label: 'Create a ticket', actionId: 'zendesk.create_ticket', runId: busy!.id, state: 'filed' },
      ] },
    ];

    const [refusedResult, busyResult] = cardResults(historyMessages((await withLiveCardState(ORG, stored))![1]!));

    for (const result of [refusedResult, busyResult]) {
      expect(result).toContain('when the person asks for it again, put it up again');
      expect(result).toContain('try again in a little while, start a new chat, or contact support');
      expect(result).not.toContain('northwind.zendesk.example');
    }

    expect(refusedResult).toContain('the connection is not authorized');
    expect(busyResult).toContain('offer to try again');
    expect(busyResult).not.toContain('the connection is not authorized');
  });

  it('leaves a history with no cards, or another workspace\'s runs, as it was', async () => {
    const plain = [{ role: 'assistant' as const, content: 'Hello.' }];

    expect(await withLiveCardState(ORG, plain)).toBe(plain);

    const [other] = await db.insert(actionRunSchema).values({ orgId: 'org_else', actionId: 'factory.dispatch_task', input: {}, status: 'done' }).returning({ id: actionRunSchema.id });
    const stored = [{ ...turn, runs: [{ type: 'card', label: 'X', actionId: 'factory.dispatch_task', runId: other!.id }] }];
    const live = await withLiveCardState(ORG, stored);

    expect((live![0]!.runs as Array<{ status?: string }>)[0]!.status).toBeUndefined();
  });
});

/**
 * A FAILED RUN IS NOT DONE (AG-3612). A ticket that ran on the person's word
 * and failed left a failed receipt on its turn, and the next turn read that
 * receipt as "It is done — do not run it again", so asking again in the same
 * chat was refused.
 */
describe('a failed receipt replays as failed, never as done', () => {
  const FAILED_OUTPUT = 'zendesk.create_ticket FAILED (action #7001): nothing changed, and nothing is queued or waiting for approval.';
  const GO_AGAIN = 'when the person asks for it again, put it up again';
  const WAYS_FORWARD = 'try again in a little while, start a new chat, or contact support';

  function ticketTurn(receipt: Record<string, unknown>, output = FAILED_OUTPUT) {
    return {
      role: 'assistant' as const,
      id: 2001,
      content: 'The ticket did not go through.',
      runs: [
        { type: 'tool', name: 'propose_action', input: { action_id: 'zendesk.create_ticket' }, output, state: 'done' },
        { type: 'receipt', receipt: { actionId: 'zendesk.create_ticket', label: 'Create ticket', undoable: false, ...receipt } },
      ],
    };
  }

  function replayed(turn: Parameters<typeof historyMessages>[0]): string {
    const results = historyMessages(turn).filter(m => m.role === 'tool').map(m => (m as { content: string }).content);
    return results.join('\n');
  }

  it('tells the next turn the run failed and can go up again, never that it is done', () => {
    const text = replayed(ticketTurn({ runId: 7001, status: 'failed', error: 'the app it writes to refused this workspace\'s connection' }));

    expect(text).toContain('Did not run, as run #7001');
    expect(text).toContain(GO_AGAIN);
    expect(text).toContain(WAYS_FORWARD);
    expect(text).not.toContain('It is done');
    expect(text).not.toContain('do not run it again');
  });

  it('still tells the next turn a run that went through is done and not to run it again', () => {
    const text = replayed(ticketTurn({ runId: 7002, status: 'done' }));

    expect(text).toContain('It is done');
    expect(text).toContain('do not run it again');
    expect(text).not.toContain(GO_AGAIN);
  });

  it('keeps the guidance when the call\'s own result is cut for length', () => {
    const longOutput = `${FAILED_OUTPUT} Error: ${'the ledger said no. '.repeat(120)}`;
    const text = replayed(ticketTurn({ runId: 7003, status: 'failed', error: 'the ledger said no.' }, longOutput));

    expect(text).toContain('[cut on replay');
    expect(text).toContain(GO_AGAIN);
    expect(text).toContain(WAYS_FORWARD);
  });

  it('reads a refused connection\'s kind from the run, so the next turn says an admin must reconnect, with none of Zendesk\'s words', async () => {
    const [run] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'zendesk.create_ticket', input: {}, status: 'failed', error: 'Zendesk did not accept this workspace\'s connection (401 invalid_token at northwind.zendesk.example)' }).returning({ id: actionRunSchema.id });
    const stored = [ticketTurn({ runId: run!.id, status: 'failed', error: 'the app it writes to refused this workspace\'s connection' })];

    const text = replayed((await withLiveCardState(ORG, stored))![0]!);

    expect(text).toContain('the connection is not authorized');
    expect(text).toContain(GO_AGAIN);
    expect(text).not.toContain('invalid_token');
    expect(text).not.toContain('northwind.zendesk.example');
  });

  it('reads a busy app\'s kind from the run, so the next turn offers to try again', async () => {
    const [run] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'zendesk.create_ticket', input: {}, status: 'failed', error: 'Zendesk could not be reached or was busy, so the ticket may not be open yet: 503 at northwind.zendesk.example' }).returning({ id: actionRunSchema.id });
    const stored = [ticketTurn({ runId: run!.id, status: 'failed', error: 'the app it writes to could not be reached or was busy' })];

    const text = replayed((await withLiveCardState(ORG, stored))![0]!);

    expect(text).toContain('offer to try again');
    expect(text).not.toContain('the connection is not authorized');
    expect(text).toContain(GO_AGAIN);
  });

  it('gives the general guidance, and no kind, for a failed receipt whose run is in another workspace', async () => {
    const [run] = await db.insert(actionRunSchema).values({ orgId: 'org_else', actionId: 'zendesk.create_ticket', input: {}, status: 'failed', error: 'Zendesk did not accept this workspace\'s connection (401 invalid_token at northwind.zendesk.example)' }).returning({ id: actionRunSchema.id });
    const stored = [ticketTurn({ runId: run!.id, status: 'failed' })];

    const live = await withLiveCardState(ORG, stored);
    const text = replayed(live![0]!);

    expect((live![0]!.runs as Array<{ receipt?: { failureKind?: string } }>)[1]!.receipt!.failureKind).toBeUndefined();
    expect(text).toContain(GO_AGAIN);
    expect(text).not.toContain('the connection is not authorized');
  });
});
