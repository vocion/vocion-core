/**
 * THE PERSON ASKING IS THE OWNER (backlog 044).
 *
 * Conversation 392, turn 2 (2026-09-30): an ask was filed for "the owner" —
 * to the person who owned it and was talking to the agent. The ask tool now
 * answers who holds a decision from the turn, and says so in its result, so
 * nothing is filed "for the owner". Fixtures are fictional (Northwind; Dana
 * Reyes at northwind.example).
 */
import type { AgentEvent, RuntimeContext } from './types';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const saidToDecide = vi.fn(async (): Promise<{ said: boolean; quote: string | null }> => ({ said: false, quote: null }));
vi.mock('./turnJudge', async orig => ({ ...(await orig<object>()), saidToDecide: (...a: unknown[]) => (saidToDecide as (...x: unknown[]) => unknown)(...a), readIntent: async () => ({ changed_record_type: null, asks: 'answer' }) }));

vi.mock('./owedDecision', async orig => ({ ...(await orig<object>()), personMessages: async () => ['pick the export format when you can'] }));

const { db } = await import('@/libs/DB');
const { askSchema, actionRunSchema, userSchema } = await import('@/models/Schema');
const { personIsHere, whoHoldsTheAsk } = await import('./decisionHolder');
const { fileAskTool } = await import('./tools/fileAsk');

const ORG = 'org_decision_holder';

function ctxFor(over: Partial<RuntimeContext> = {}): RuntimeContext & { events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  return {
    orgId: ORG,
    userId: 'user_dana',
    conversationId: 392,
    agentSlug: 'product-manager',
    connectorSources: [],
    objectTypeSlugs: ['report'],
    searchConfig: {},
    harnessConfig: {},
    citationSeq: { current: 0 },
    emit: (e: AgentEvent) => events.push(e),
    events,
    ...over,
  } as RuntimeContext & { events: AgentEvent[] };
}

beforeEach(async () => {
  vi.clearAllMocks();
  saidToDecide.mockResolvedValue({ said: false, quote: null });
  await db.delete(askSchema);
  await db.delete(actionRunSchema);
  await db.delete(userSchema);
  await db.insert(userSchema).values({ id: 'user_dana', name: 'Dana Reyes', email: 'dana@northwind.example' });
});

afterAll(async () => {
  await db.delete(askSchema);
  await db.delete(actionRunSchema);
  await db.delete(userSchema);
});

describe('who is here', () => {
  it('is the person in their own conversation turn — never an agent on its schedule or a token client', () => {
    expect(personIsHere(ctxFor())).toBe(true);
    expect(personIsHere(ctxFor({ missionRunId: 41 }))).toBe(false);
    expect(personIsHere(ctxFor({ conversationId: undefined }))).toBe(false);
    expect(personIsHere(ctxFor({ userId: 'token:42' }))).toBe(false);
  });
});

describe('an ask the person here holds is asked here, never filed for "the owner"', () => {
  it('conversation 392: an ask routed to "the owner" is held by the person in the turn, docked in the app', async () => {
    const out = await whoHoldsTheAsk(ctxFor(), { kind: 'ruling', title: 'Pick the export format: the data owner\'s call', objectRefs: [{ type: 'report', id: 246 }] });

    expect(out).toEqual({ held: 'here', name: 'Dana Reyes', docked: true });
  });

  it('files as before when the person said to put it on the queue (their word runs)', async () => {
    saidToDecide.mockResolvedValueOnce({ said: true, quote: 'put it on the queue' });

    expect(await whoHoldsTheAsk(ctxFor(), { kind: 'ruling', title: 'Pick the export format', objectRefs: [] })).toBeNull();
  });

  it('files a credential ask: a secret never travels through the chat', async () => {
    expect(await whoHoldsTheAsk(ctxFor(), { kind: 'credential', title: 'Paste the Northwind API key' })).toBeNull();
  });

  it('files as before on an agent\'s own schedule, where nobody is here to ask', async () => {
    expect(await whoHoldsTheAsk(ctxFor({ missionRunId: 41, userId: 'scheduled' }), { kind: 'ruling', title: 'Pick the export format', objectRefs: [{ type: 'report', id: 246 }] })).toBeNull();
  });
});

describe('the tools enforce it in their results', () => {
  it('file_ask in the person\'s turn raises a Decision docked in this conversation — no proposal, no Needs you, the turn handed to them', async () => {
    const ctx = ctxFor();
    const out = await fileAskTool(ctx).invoke({ title: 'Pick the export format: the data owner\'s call', kind: 'ruling', options: [{ id: 'csv', label: 'CSV now', recommended: true }, { id: 'wait', label: 'Wait for XLSX' }], object_refs: [{ type: 'report', id: 246 }], confidence: 0.9 });

    expect(out).toContain('Asked Dana Reyes here: decision #');
    expect(out).toContain('do not route it to "the owner"');

    const [ask] = await db.select().from(askSchema);

    expect(ask).toMatchObject({ conversationId: 392, ownerUserId: 'user_dana', agentSlug: 'product-manager', status: 'open', kind: 'ruling' });
    // Nothing went through the action rail: asking the person here is not a trust question.
    expect(await db.select().from(actionRunSchema)).toHaveLength(0);

    const raised = ctx.events.find(e => e.type === 'decision');

    expect(raised?.type === 'decision' && raised.decision).toMatchObject({ id: ask!.id, state: 'open', question: 'Pick the export format: the data owner\'s call', options: [{ id: 'csv', recommended: true }, { id: 'wait' }] });
  });

  it('file_ask in a Slack or email thread asks in words — a thread there cannot show a docked card', async () => {
    const { conversationSchema } = await import('@/models/Schema');
    await db.delete(conversationSchema);
    const [slack] = await db.insert(conversationSchema).values({ orgId: ORG, agentSlug: 'product-manager', title: 'Export formats', surface: 'slack' } as never).returning();
    const out = await fileAskTool(ctxFor({ conversationId: slack!.id })).invoke({ title: 'Pick the export format', kind: 'ruling', options: ['CSV', 'XLSX'], confidence: 0.9 });

    expect(out).toContain('Not filed: Dana Reyes is in this conversation');
    expect(out).toContain('Ask them here, in one line, with your recommendation, numbering the choices.');
    expect(await db.select().from(askSchema)).toHaveLength(0);

    await db.delete(conversationSchema);
  });

  it('file_ask stores an option\'s effect as the action it runs', async () => {
    await fileAskTool(ctxFor()).invoke({ title: 'Which repo should the build run in?', kind: 'ruling', options: [{ id: 'api', label: 'Northwind API', effect: { action_id: 'objects.update_meta', input: { objectId: 246, fields: { repo: 'northwind/api' } } } }, 'Northwind Portal'], confidence: 0.9 });
    const [ask] = await db.select().from(askSchema);

    expect(ask!.options).toEqual([
      { id: 'api', label: 'Northwind API', action: { id: 'objects.update_meta', input: { objectId: 246, fields: { repo: 'northwind/api' } } } },
      { id: 'northwind-portal', label: 'Northwind Portal' },
    ]);
  });
});
