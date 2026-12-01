/**
 * Reading decided reviews back over the write API, end to end on PGlite:
 * candidates are proposed with a recommendation and a confidence, people
 * decide them through `/reviews/decide`, and this route returns each decision
 * beside what the agent had advised. Auth stubbed at the door.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));
vi.mock('@/services/adoption/attribution', () => ({ trackReviewDecision: vi.fn(async () => {}), trackReviewSnooze: vi.fn(async () => {}), agentSlugFromPrincipal: (id: string) => (id.startsWith('agent:') ? id.slice(6) : null) }));
vi.mock('@/services/FeedbackWorkerService', () => ({ enqueue: vi.fn(async () => ({ id: 1 })) }));
vi.mock('@/services/MissionService', () => ({ cancelMission: vi.fn(), resumeMission: vi.fn(), listMissionRuns: vi.fn(async () => []) }));
vi.mock('@/services/WorkflowService', () => ({ resumeWorkflow: vi.fn(), cancelWorkflow: vi.fn(), getWorkflowRun: vi.fn(), listWorkflowRuns: vi.fn(async () => []), submitWorkflowRunFeedback: vi.fn(), WorkflowRunNotResumableError: class extends Error {} }));

const { db } = await import('@/libs/DB');
const { actionRunSchema, businessObjectSchema, businessObjectTypeSchema, decisionAlignmentSchema, reviewAssignmentSchema } = await import('@/models/Schema');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { forgetCachedObjectTypes } = await import('@/libs/actions/objects-propose-candidate');
const { GET: DECIDED } = await import('./route');
const { POST: DECIDE } = await import('../decide/route');
const { POST: PROPOSE } = await import('../propose/route');
const { POST: REOPEN } = await import('../reopen/route');
const { and, eq } = await import('drizzle-orm');

const ORG = 'org_reviews_decided';
const OTHER_ORG = 'org_someone_else';
const CANDIDATE_KEY = 'objects.propose_candidate.event_candidate';

type Item = {
  id: number;
  runId: number;
  subjectKey: string;
  agentSlug: string | null;
  recommended: string | null;
  decision: string;
  agreed: boolean | null;
  confidence: number | null;
  autoExecuted: boolean;
  decidedBy: string | null;
  decidedAt: string;
  runStatus: string | null;
  rejectionReason: string | null;
};
type Page = { items: Item[]; total: number; limit: number; offset: number };

function tokenPrincipal(orgId: string) {
  return { orgId, tokenId: 't1', principal: { kind: 'user' as const, id: 'token:t1', role: 'owner' as const, scope: { orgId }, grants: ['*'] } };
}

function post(path: string, body: unknown): Request {
  return new Request(`https://vocion.test${path}`, {
    method: 'POST',
    headers: { 'authorization': 'Bearer vcn_live_fake_token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function propose(title: string, suggestedDecision: 'approve' | 'reject', confidence: number): Promise<number> {
  const res = await PROPOSE(post('/api/v1/reviews/propose', {
    actionId: 'objects.propose_candidate',
    input: {
      objectType: 'event_candidate',
      title,
      fields: { title, start: '2026-12-05T19:30', venue: 'Bellwater Hall' },
      dedupOn: ['title', 'start', 'venue'],
    },
    agentSlug: 'ingestion-lead',
    confidence,
    suggestedDecision,
    suggestedDecisionReason: 'as listed',
  }));

  expect(res.status).toBe(200);

  return (await res.json()).runId;
}

const decide = (id: number, body: Record<string, unknown>) => DECIDE(post('/api/v1/reviews/decide', { kind: 'action', id, learn: false, ...body }));
const approve = (id: number, extra: Record<string, unknown> = {}) => decide(id, { action: 'approve', externalRef: { system: 'panel', id: String(id) }, ...extra });
const reject = (id: number, reason: string) => decide(id, { action: 'reject', reason });

async function decided(query = ''): Promise<Page> {
  const res = await DECIDED(new Request(`https://vocion.test/api/v1/reviews/decided${query}`, { headers: { authorization: 'Bearer vcn_live_fake_token' } }));

  expect(res.status).toBe(200);

  return res.json();
}

// Move one run's ledger rows to a known moment, so a window can be cut between decisions.
async function decidedOn(runId: number, at: string) {
  await db.update(decisionAlignmentSchema).set({ decidedAt: new Date(at) }).where(and(eq(decisionAlignmentSchema.orgId, ORG), eq(decisionAlignmentSchema.subjectId, runId)));
}

async function clean() {
  await db.delete(decisionAlignmentSchema);
  await db.delete(reviewAssignmentSchema);
  await db.delete(businessObjectSchema);
  await db.delete(businessObjectTypeSchema);
  await db.delete(actionRunSchema);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(clerkAuth).mockResolvedValue({ userId: null, orgId: null, accountId: null, projectId: null, role: null, has: () => false } as never);
  vi.mocked(authenticateBearer).mockResolvedValue(tokenPrincipal(ORG) as never);
  await clean();
  forgetCachedObjectTypes();
  await db.insert(businessObjectTypeSchema).values({
    orgId: ORG,
    slug: 'event_candidate',
    label: 'Event candidate',
    schema: { type: 'object', properties: { title: { type: 'string' }, start: { type: 'string' }, venue: { type: 'string' } } },
  });
});

afterAll(clean);

describe('reading decided reviews', () => {
  it('returns each decision beside the recommendation and confidence it was made against', async () => {
    const agreedApprove = await propose('Winter Lantern Walk', 'approve', 0.92);
    const overruled = await propose('Ice Harvest Supper', 'approve', 0.74);
    const agreedReject = await propose('Staff Meeting', 'reject', 0.61);
    await approve(agreedApprove);
    await reject(overruled, 'not open to the public');
    await reject(agreedReject, 'internal meeting');
    await decidedOn(agreedApprove, '2026-11-01T10:00:00Z');
    await decidedOn(overruled, '2026-11-02T10:00:00Z');
    await decidedOn(agreedReject, '2026-11-03T10:00:00Z');

    const page = await decided();

    expect(page).toMatchObject({ total: 3, limit: 50, offset: 0 });
    expect(page.items).toMatchObject([
      { runId: agreedApprove, subjectKey: CANDIDATE_KEY, agentSlug: 'ingestion-lead', recommended: 'approve', decision: 'approved', agreed: true, autoExecuted: false, decidedBy: 'token:t1', decidedAt: '2026-11-01T10:00:00.000Z', runStatus: 'done', rejectionReason: null },
      { runId: overruled, recommended: 'approve', decision: 'rejected', agreed: false, decidedAt: '2026-11-02T10:00:00.000Z', runStatus: 'rejected', rejectionReason: 'not open to the public' },
      { runId: agreedReject, recommended: 'reject', decision: 'rejected', agreed: true, decidedAt: '2026-11-03T10:00:00.000Z', runStatus: 'rejected', rejectionReason: 'internal meeting' },
    ]);
    expect(page.items.map(i => i.confidence)).toEqual([expect.closeTo(0.92, 5), expect.closeTo(0.74, 5), expect.closeTo(0.61, 5)]);
  });

  it('tells an approve that corrected the record apart from one taken as proposed', async () => {
    const runId = await propose('Barn Dance', 'approve', 0.88);
    await approve(runId, {
      editedInput: {
        objectType: 'event_candidate',
        title: 'Barn Dance',
        fields: { title: 'Barn Dance', start: '2026-12-06T19:30', venue: 'Bellwater Hall' },
        dedupOn: ['title', 'start', 'venue'],
      },
    });

    expect((await decided()).items).toMatchObject([{ runId, recommended: 'approve', decision: 'edited', agreed: true, runStatus: 'done' }]);
  });

  it('keeps a decision the agent gave no view on outside agreement, and a decision whose run is gone', async () => {
    // Proposals must state a recommendation now; a row without one is a run
    // decided before that was required, and its run may no longer exist.
    await db.insert(decisionAlignmentSchema).values({
      orgId: ORG,
      subjectKind: 'action',
      subjectKey: CANDIDATE_KEY,
      subjectId: 987654,
      agentSlug: 'ingestion-lead',
      decision: 'approved',
      recommended: null,
      agreed: null,
      decidedBy: 'user_reviewer',
    });

    expect((await decided()).items).toMatchObject([
      { runId: 987654, recommended: null, decision: 'approved', agreed: null, confidence: null, runStatus: null, rejectionReason: null },
    ]);
  });

  it('shows both decisions of a run that was rejected, reopened and approved, and which one stands', async () => {
    const runId = await propose('Cider Pressing', 'approve', 0.81);
    await reject(runId, 'wrong date');
    await decidedOn(runId, '2026-11-01T10:00:00Z');

    expect((await REOPEN(post('/api/v1/reviews/reopen', { kind: 'action', id: runId }))).status).toBe(200);
    expect((await decided()).items).toMatchObject([{ runId, decision: 'rejected', runStatus: 'pending', rejectionReason: null }]);

    await approve(runId);

    expect((await decided()).items).toMatchObject([
      { runId, decision: 'rejected', agreed: false, runStatus: 'done', rejectionReason: null },
      { runId, decision: 'approved', agreed: true, runStatus: 'done', rejectionReason: null },
    ]);
  });

  it('cuts the window with `since`, and refuses a `since` that is not a date', async () => {
    const older = await propose('Winter Lantern Walk', 'approve', 0.9);
    const newer = await propose('Ice Harvest Supper', 'approve', 0.9);
    await approve(older);
    await approve(newer);
    await decidedOn(older, '2026-10-31T23:59:59Z');
    await decidedOn(newer, '2026-11-01T00:00:00Z');

    const page = await decided('?since=2026-11-01T00:00:00Z');

    expect(page.total).toBe(1);
    expect(page.items.map(i => i.runId)).toEqual([newer]);

    for (const bad of ['last-week', '']) {
      const res = await DECIDED(new Request(`https://vocion.test/api/v1/reviews/decided?since=${bad}`, { headers: { authorization: 'Bearer vcn_live_fake_token' } }));

      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('narrows to one subject key', async () => {
    const runId = await propose('Winter Lantern Walk', 'approve', 0.9);
    await approve(runId);

    expect((await decided(`?subjectKey=${CANDIDATE_KEY}`)).items.map(i => i.runId)).toEqual([runId]);
    expect(await decided('?subjectKey=objects.propose_candidate.venue_candidate')).toMatchObject({ items: [], total: 0 });
  });

  it('pages oldest first with the real total', async () => {
    const runs: number[] = [];
    for (const [index, title] of ['Winter Lantern Walk', 'Ice Harvest Supper', 'Barn Dance'].entries()) {
      const runId = await propose(title, 'approve', 0.9);
      await approve(runId);
      await decidedOn(runId, `2026-11-0${index + 1}T10:00:00Z`);
      runs.push(runId);
    }

    const first = await decided('?limit=2');
    const second = await decided('?limit=2&offset=2');

    expect(first).toMatchObject({ total: 3, limit: 2, offset: 0 });
    expect(first.items.map(i => i.runId)).toEqual(runs.slice(0, 2));
    expect(second.items.map(i => i.runId)).toEqual(runs.slice(2));
  });

  it('never returns another workspace\'s decisions', async () => {
    await approve(await propose('Winter Lantern Walk', 'approve', 0.9));
    vi.mocked(authenticateBearer).mockResolvedValue(tokenPrincipal(OTHER_ORG) as never);

    expect(await decided()).toMatchObject({ items: [], total: 0 });
  });

  it('is refused without a token or a session', async () => {
    const res = await DECIDED(new Request('https://vocion.test/api/v1/reviews/decided'));

    expect(res.status).toBe(401);
  });
});
