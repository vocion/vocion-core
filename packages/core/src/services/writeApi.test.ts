import type { Principal } from '@/services/authz';
import type { ApiCaller } from '@/services/writeApi';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateBearer } from '@/services/ApiTokenService';
import * as ReviewService from '@/services/ReviewService';
import {
  apiAssignReview,
  apiDecideReview,
  apiGetReview,
  apiListAutoExecuted,
  apiListReviews,
  apiProposeReview,
  apiRecordSignal,
  apiRewriteDraft,
  apiSnoozeReview,
  callerFromBearer,
  WriteApiError,
} from '@/services/writeApi';

vi.mock('@/services/ApiTokenService', () => ({
  authenticateBearer: vi.fn(),
}));
vi.mock('@/services/ReviewService', () => ({
  listPending: vi.fn(),
  listPendingPage: vi.fn(),
  getReviewDetail: vi.fn(),
  listAutoExecuted: vi.fn(),
  decide: vi.fn(),
  assign: vi.fn(),
  snooze: vi.fn(),
  recordActionSignal: vi.fn(),
  rewriteDraft: vi.fn(),
  UnknownAssigneeError: class UnknownAssigneeError extends Error {},
}));

const proposeAction = vi.fn();
/** The real error's shape (`code` + message), so writeApi's `instanceof ActionError` mapping runs. */
const { ActionError } = vi.hoisted(() => ({
  ActionError: class ActionError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));
vi.mock('@/services/ActionService', () => ({
  ActionError,
  proposeAction: (...args: unknown[]) => proposeAction(...args),
}));

const ownerPrincipal: Principal = { kind: 'user', id: 'token:t1', role: 'admin', scope: { orgId: 'org1' }, grants: ['*'] };
// A caller narrower than any role: a token holding `draft` and nothing else.
// Both workspace roles carry `['*']`, so a restricted caller is one with
// explicit grants and NO role — which is what a scoped API token is.
const restrictedPrincipal: Principal = { kind: 'user', id: 'token:t2', scope: { orgId: 'org1' }, grants: ['draft'] };

/**
 * A resolved caller, the way a route hands one to the write API.
 * @param principal
 */
function callerFor(principal: Principal): ApiCaller {
  return {
    orgId: 'org1',
    actorId: principal.id,
    principal,
    source: 'token',
  };
}

const owner = callerFor(ownerPrincipal);
const restricted = callerFor(restrictedPrincipal);

const mockAuth = vi.mocked(authenticateBearer);
const mockList = vi.mocked(ReviewService.listPending);
const mockListPage = vi.mocked(ReviewService.listPendingPage);
const mockDetail = vi.mocked(ReviewService.getReviewDetail);
const mockAutoExecuted = vi.mocked(ReviewService.listAutoExecuted);
const mockDecide = vi.mocked(ReviewService.decide);
const mockAssign = vi.mocked(ReviewService.assign);
const mockSnooze = vi.mocked(ReviewService.snooze);
const mockSignal = vi.mocked(ReviewService.recordActionSignal);
const mockRewrite = vi.mocked(ReviewService.rewriteDraft);

const emptyPage = { items: [], total: 0, limit: 50, offset: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  mockList.mockResolvedValue([]);
  mockListPage.mockResolvedValue(emptyPage);
});

describe('callerFromBearer', () => {
  it('throws 401 without a valid bearer token', async () => {
    mockAuth.mockResolvedValue(null);

    await expect(callerFromBearer('Bearer nope')).rejects.toBeInstanceOf(WriteApiError);
    await expect(callerFromBearer('Bearer nope')).rejects.toMatchObject({ status: 401 });
  });

  it('resolves a valid token to a token-sourced caller', async () => {
    mockAuth.mockResolvedValue({ orgId: 'org1', tokenId: 't1', principal: ownerPrincipal });

    await expect(callerFromBearer('Bearer ok')).resolves.toEqual({
      orgId: 'org1',
      actorId: 'token:t1',
      principal: ownerPrincipal,
      source: 'token',
    });
  });
});

describe('apiListReviews', () => {
  it('lists the pending queue for the caller org', async () => {
    mockListPage.mockResolvedValue({
      items: [{ kind: 'mission', id: 1, orgId: 'org1', title: 'M', status: 'awaiting_review' }],
      total: 1,
      limit: 50,
      offset: 0,
    });

    const out = await apiListReviews(owner);

    expect(out.items).toHaveLength(1);
    expect(out.total).toBe(1);
  });

  it('filters to a person, and maps "unassigned" to the null queue', async () => {
    await apiListReviews(owner, { assignedTo: 'u_andrew' });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ assignedTo: 'u_andrew' }));

    await apiListReviews(owner, { assignedTo: 'unassigned' });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ assignedTo: null }));
  });

  it('passes kind, snooze and the page window straight through', async () => {
    await apiListReviews(owner, { kind: 'action', includeSnoozed: true, limit: 5, offset: 10 });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({
      kind: 'action',
      includeSnoozed: true,
      limit: 5,
      offset: 10,
    }));
  });

  it('rejects an unknown kind', async () => {
    await expect(apiListReviews(owner, { kind: 'bogus' })).rejects.toMatchObject({ status: 400 });
  });

  it('passes a recommendation filter through to the queue', async () => {
    await apiListReviews(owner, { suggestedDecision: 'reject' });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ suggestedDecision: 'reject' }));
  });

  it('refuses a recommendation filter it does not recognise', async () => {
    // A misspelled filter reading as "no filter" would hand back the whole
    // queue and look like every item carried the recommendation asked for.
    await expect(apiListReviews(owner, { suggestedDecision: 'rejected' })).rejects.toMatchObject({ status: 400 });
    expect(mockListPage).not.toHaveBeenCalled();
  });

  it('reads the approval-actor filter as three states, not as a boolean', async () => {
    await apiListReviews(owner, { approvedByAgent: 'true' });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ approvedByAgent: true }));

    await apiListReviews(owner, { approvedByAgent: 'false' });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ approvedByAgent: false }));

    // The one a `Boolean(raw)` coercion would get wrong: asking for the
    // undecided rows is a filter, and the string 'false' is truthy.
    await apiListReviews(owner, { approvedByAgent: 'null' });

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ approvedByAgent: null }));
  });

  it('leaves the filter off entirely when the caller does not send it', async () => {
    await apiListReviews(owner);

    expect(mockListPage).toHaveBeenCalledWith('org1', expect.objectContaining({ approvedByAgent: undefined }));
  });

  it('refuses an approval-actor filter it does not recognise', async () => {
    // Same failure as the recommendation filter above: falling through as "no
    // filter" would hand back the whole queue looking like every row in it was
    // approved by an agent.
    await expect(apiListReviews(owner, { approvedByAgent: '1' })).rejects.toMatchObject({ status: 400 });
    expect(mockListPage).not.toHaveBeenCalled();
  });
});

describe('apiGetReview', () => {
  it('returns the full record', async () => {
    mockDetail.mockResolvedValue({
      kind: 'action',
      id: 7,
      orgId: 'org1',
      title: 'Action · crm.update',
      status: 'pending',
      input: { field: 'value' },
      proposal: { confidence: 0.8, rationale: 'because' },
      card: null,
      record: {},
    });

    const out = await apiGetReview(owner, 'action', 7);

    expect(out.proposal).toEqual({ confidence: 0.8, rationale: 'because' });
    expect(mockDetail).toHaveBeenCalledWith('org1', 'action', 7);
  });

  it('is a 404 when the org does not own the item', async () => {
    mockDetail.mockResolvedValue(null);

    await expect(apiGetReview(owner, 'action', 7)).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a non-integer id', async () => {
    await expect(apiGetReview(owner, 'action', Number.NaN)).rejects.toMatchObject({ status: 400 });
    expect(mockDetail).not.toHaveBeenCalled();
  });
});

describe('apiListAutoExecuted', () => {
  it('reads the auto-executed audit list for the caller org', async () => {
    mockAutoExecuted.mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 });

    await apiListAutoExecuted(owner, { limit: 10, offset: 0 });

    expect(mockAutoExecuted).toHaveBeenCalledWith('org1', { limit: 10, offset: 0 });
  });
});

describe('apiDecideReview', () => {
  it('dispatches an approval and stamps the caller', async () => {
    const out = await apiDecideReview(owner, { kind: 'mission', id: 7, action: 'approve' });

    expect(mockDecide).toHaveBeenCalledWith(
      { kind: 'mission', id: 7 },
      'approve',
      'org1',
      expect.objectContaining({ reviewedBy: 'token:t1' }),
    );
    expect(out.ok).toBe(true);
  });

  it('passes editedInput through on approve', async () => {
    await apiDecideReview(owner, { kind: 'action', id: 7, action: 'approve', editedInput: { subject: 'edited' } });

    expect(mockDecide).toHaveBeenCalledWith(
      { kind: 'action', id: 7 },
      'approve',
      'org1',
      expect.objectContaining({ editedInput: { subject: 'edited' } }),
    );
  });

  it('drops editedInput on reject — a rejection changes nothing', async () => {
    await apiDecideReview(owner, { kind: 'action', id: 7, action: 'reject', editedInput: { subject: 'edited' } });

    expect(mockDecide).toHaveBeenCalledWith(
      { kind: 'action', id: 7 },
      'reject',
      'org1',
      expect.objectContaining({ editedInput: undefined }),
    );
  });

  it('forbids a caller without the grant, and does not dispatch', async () => {
    await expect(apiDecideReview(restricted, { kind: 'mission', id: 7, action: 'approve' }))
      .rejects
      .toMatchObject({ status: 403 });
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('validates the review kind', async () => {
    await expect(apiDecideReview(owner, { kind: 'bogus' as 'mission', id: 1, action: 'approve' }))
      .rejects
      .toMatchObject({ status: 400 });
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('validates the action', async () => {
    await expect(apiDecideReview(owner, { kind: 'mission', id: 1, action: 'maybe' as 'approve' }))
      .rejects
      .toMatchObject({ status: 400 });
    expect(mockDecide).not.toHaveBeenCalled();
  });
});

describe('apiAssignReview', () => {
  it('routes an item and returns the refreshed queue', async () => {
    const out = await apiAssignReview(owner, { kind: 'mission', id: 7, assignedTo: 'u_andrew', note: 'SDR follow-up' });

    expect(mockAssign).toHaveBeenCalledWith(
      'org1',
      { kind: 'mission', id: 7 },
      expect.objectContaining({ assignedTo: 'u_andrew', assignedBy: 'token:t1' }),
    );
    expect(out.ok).toBe(true);
  });

  it('forbids a caller without the grant from routing', async () => {
    await expect(apiAssignReview(restricted, { kind: 'mission', id: 7, assignedTo: 'u_andrew' }))
      .rejects
      .toMatchObject({ status: 403 });
    expect(mockAssign).not.toHaveBeenCalled();
  });

  it('turns an assignee who is not a member into a 400, not a database fault', async () => {
    mockAssign.mockRejectedValueOnce(new ReviewService.UnknownAssigneeError('u_nobody'));

    await expect(apiAssignReview(owner, { kind: 'mission', id: 7, assignedTo: 'u_nobody' }))
      .rejects
      .toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
  });

  it('lets an unrelated failure through', async () => {
    mockAssign.mockRejectedValueOnce(new Error('connection reset'));

    await expect(apiAssignReview(owner, { kind: 'mission', id: 7, assignedTo: 'u_andrew' }))
      .rejects
      .toThrow('connection reset');
  });
});

describe('apiSnoozeReview', () => {
  it('delays an item until the given timestamp', async () => {
    await apiSnoozeReview(owner, { kind: 'action', id: 3, until: '2030-01-01T00:00:00.000Z' });

    expect(mockSnooze).toHaveBeenCalledWith(
      'org1',
      { kind: 'action', id: 3 },
      new Date('2030-01-01T00:00:00.000Z'),
      'token:t1',
    );
  });

  it('rejects an unparseable timestamp', async () => {
    await expect(apiSnoozeReview(owner, { kind: 'action', id: 3, until: 'next tuesday' }))
      .rejects
      .toMatchObject({ status: 400 });
    expect(mockSnooze).not.toHaveBeenCalled();
  });
});

describe('apiRecordSignal', () => {
  it('records a triage signal without touching queue state', async () => {
    await apiRecordSignal(owner, { id: 12, signal: 'save' });

    expect(mockSignal).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org1',
      runId: 12,
      signal: 'save',
      userId: 'token:t1',
    }));
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('rejects a signal it does not know', async () => {
    await expect(apiRecordSignal(owner, { id: 12, signal: 'shrug' })).rejects.toMatchObject({ status: 400 });
    expect(mockSignal).not.toHaveBeenCalled();
  });

  it('forbids a caller without the grant', async () => {
    await expect(apiRecordSignal(restricted, { id: 12, signal: 'save' })).rejects.toMatchObject({ status: 403 });
    expect(mockSignal).not.toHaveBeenCalled();
  });
});

describe('apiRewriteDraft', () => {
  it('returns the rewrite without saving it', async () => {
    mockRewrite.mockResolvedValue({ input: { body: 'new' }, body: 'new', prior: 'old' });

    const out = await apiRewriteDraft(owner, { id: 5, hint: 'shorter' });

    expect(out.body).toBe('new');
    expect(mockRewrite).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org1', runId: 5, hint: 'shorter' }));
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it('forbids a caller without the grant', async () => {
    await expect(apiRewriteDraft(restricted, { id: 5 })).rejects.toMatchObject({ status: 403 });
    expect(mockRewrite).not.toHaveBeenCalled();
  });
});

/**
 * The recommendation every proposal has to carry now. Spread into the calls
 * whose subject is something else, so a test about capability or expiry fails
 * on the thing it names rather than on the missing advice.
 */
const ADVICE = { suggestedDecision: 'approve', suggestedDecisionReason: 'Fits the operator rules.' };

describe('apiProposeReview', () => {
  it('proposes with an agent principal so the item lands pending', async () => {
    proposeAction.mockResolvedValue({ runId: 42, status: 'pending' });

    const out = await apiProposeReview(owner, { ...ADVICE, actionId: 'crm.update', input: { id: 1 }, agentSlug: 'sweeper' });

    expect(out).toEqual({ runId: 42, status: 'pending' });
    expect(proposeAction).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org1',
      actionId: 'crm.update',
      invokedBy: 'token:t1',
      principal: expect.objectContaining({ kind: 'agent', id: 'agent:sweeper' }),
    }));
  });

  it('hands the caller the proposal outcome, not just the run', async () => {
    // The HTTP body is this object verbatim. A caller re-posting a listing
    // page has to be able to tell "already decided" from a new queue item,
    // so nothing here may narrow the result back down to runId + status.
    proposeAction.mockResolvedValue({ runId: 42, status: 'rejected', outcome: 'already_decided', decidedAt: new Date('2026-09-01T00:00:00Z') });

    const out = await apiProposeReview(owner, { ...ADVICE, actionId: 'objects.propose_candidate', input: { id: 1 } });

    expect(out).toMatchObject({ runId: 42, status: 'rejected', outcome: 'already_decided' });
    expect((out as { decidedAt: Date }).decidedAt).toEqual(new Date('2026-09-01T00:00:00Z'));
  });

  it('requires an actionId', async () => {
    await expect(apiProposeReview(owner, { ...ADVICE, actionId: '', input: {} })).rejects.toMatchObject({ status: 400 });
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('carries the agent recommendation into the proposal envelope', async () => {
    proposeAction.mockResolvedValue({ runId: 7, status: 'pending' });

    await apiProposeReview(owner, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      agentSlug: 'screener',
      suggestedDecision: 'reject',
      suggestedDecisionReason: 'Third listing of this same show this week.',
      suggestedSnoozeUntil: '2026-10-01T00:00:00.000Z',
    });

    expect(proposeAction).toHaveBeenCalledWith(expect.objectContaining({
      proposal: expect.objectContaining({
        agentSlug: 'screener',
        suggestedDecision: 'reject',
        suggestedDecisionReason: 'Third listing of this same show this week.',
        suggestedSnoozeUntil: '2026-10-01T00:00:00.000Z',
      }),
    }));
  });

  it('refuses a recommendation outside the three it can be', async () => {
    // Dropping the field instead would store a run that looks as though the
    // agent had no opinion, and the agreement metric would quietly count
    // nothing for that agent.
    await expect(apiProposeReview(owner, {
      actionId: 'objects.propose_candidate',
      input: {},
      suggestedDecision: 'rejected',
      suggestedDecisionReason: 'Third listing of this same show this week.',
    })).rejects.toMatchObject({ status: 400 });
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('rejects a confidence outside 0–1', async () => {
    await expect(apiProposeReview(owner, { ...ADVICE, actionId: 'crm.update', input: {}, confidence: 1.5 }))
      .rejects
      .toMatchObject({ status: 400 });
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('rejects an expiry beyond the cap', async () => {
    await expect(apiProposeReview(owner, { ...ADVICE, actionId: 'crm.update', input: {}, expiresInDays: 365 }))
      .rejects
      .toMatchObject({ status: 400 });
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('turns an unknown action into a 400, not a 500', async () => {
    proposeAction.mockRejectedValue(new Error('No registered action: nope'));

    await expect(apiProposeReview(owner, { ...ADVICE, actionId: 'nope', input: {} })).rejects.toMatchObject({ status: 400 });
  });

  it('forbids a caller without the grant', async () => {
    await expect(apiProposeReview(restricted, { ...ADVICE, actionId: 'crm.update', input: {} }))
      .rejects
      .toMatchObject({ status: 403 });
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('refuses a proposal that recommends nothing', async () => {
    // The rule the whole change exists for: a card with no recommendation
    // cannot be compared against the decision a person then takes, so the
    // queue must never accept one rather than storing a blind spot.
    await expect(apiProposeReview(owner, { actionId: 'objects.propose_candidate', input: { id: 1 } } as never))
      .rejects
      .toMatchObject({ status: 400 });
    expect(proposeAction).not.toHaveBeenCalled();
  });

  it('refuses a recommendation that comes with no reason', async () => {
    // A verdict a reviewer cannot check is one they can only take on faith,
    // and a blank sentence is the same as none.
    await expect(apiProposeReview(owner, { actionId: 'objects.propose_candidate', input: { id: 1 }, suggestedDecision: 'reject', suggestedDecisionReason: '   ' }))
      .rejects
      .toMatchObject({ status: 400 });
    expect(proposeAction).not.toHaveBeenCalled();
  });
});

describe('a grants deny list refusal reaches the caller as a 403 with the sentence', () => {
  const SENTENCE = 'Not allowed to run gmail.send: "gmail" is on the workspace\'s deny list (defaults.grants.deny in workspace.yaml), which blocks it for every agent, workflow, API token and person.';

  it('propose: FORBIDDEN from ActionService is a 403 FORBIDDEN carrying the message, not a 400 or a 500', async () => {
    proposeAction.mockRejectedValue(new ActionError('FORBIDDEN', SENTENCE));

    const refused = await apiProposeReview(owner, { ...ADVICE, actionId: 'gmail.send', input: { to: 'ops@kestrel.example' }, agentSlug: 'sweeper' }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(WriteApiError);
    expect(refused).toMatchObject({ status: 403, code: 'FORBIDDEN', message: SENTENCE });
  });

  it('propose: other ActionError codes keep their own mapping (a bad payload is still not a 403)', async () => {
    proposeAction.mockRejectedValue(new ActionError('VALIDATION_FAILED', 'to: Required'));

    const refused = await apiProposeReview(owner, { ...ADVICE, actionId: 'gmail.send', input: {}, agentSlug: 'sweeper' }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(WriteApiError);
    expect((refused as WriteApiError).status).not.toBe(403);
  });

  it('decide: FORBIDDEN from the approval is a 403 FORBIDDEN carrying the message', async () => {
    mockDecide.mockRejectedValueOnce(new ActionError('FORBIDDEN', SENTENCE));

    const refused = await apiDecideReview(owner, { kind: 'action', id: 9, action: 'approve' }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(WriteApiError);
    expect(refused).toMatchObject({ status: 403, code: 'FORBIDDEN', message: SENTENCE });
  });

  it('decide: INVALID_STATE is still a 409, so the 403 mapping did not swallow it', async () => {
    mockDecide.mockRejectedValueOnce(new ActionError('INVALID_STATE', 'action_run 9 is done'));

    await expect(apiDecideReview(owner, { kind: 'action', id: 9, action: 'approve' })).rejects.toMatchObject({ status: 409, code: 'INVALID_STATE' });
  });
});
