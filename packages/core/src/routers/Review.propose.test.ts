/**
 * What the in-app propose route carries into the proposal envelope.
 *
 * This is the door a surface inside Vocion uses to put an agent's suggestion
 * in the queue, and it is the one boundary where a field can go missing
 * silently: the route validates its own input, so anything it does not name is
 * dropped without an error. The recommendation and the sentence explaining it
 * have to arrive together or the queue shows a verdict nobody can check.
 *
 * Calling the procedure directly runs its handler, not its input schema, so
 * the vocabulary guard — that only the three recommendations are accepted —
 * is asserted where it actually runs: over HTTP, in
 * `e2e/reviews-suggested-decision`, and in `writeApi.test.ts` for the public
 * endpoint.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

vi.mock('./AuthGuards', () => ({
  guardAuth: vi.fn(),
  guardRole: vi.fn(),
  loadProject: vi.fn(),
}));

// Review.ts pulls the workflow stack in at module load; mocked wholesale the
// way the sibling router tests do, so this file imports in the unit
// environment.
vi.mock('@/services/WorkflowService', async () => {
  const actual = await vi.importActual<typeof import('@/services/WorkflowService')>('@/services/WorkflowService');
  return {
    resumeWorkflow: vi.fn(),
    cancelWorkflow: vi.fn(),
    getWorkflowRun: vi.fn(),
    listWorkflowRuns: vi.fn(),
    submitWorkflowRunFeedback: vi.fn(),
    WorkflowRunNotResumableError: actual.WorkflowRunNotResumableError,
  };
});

vi.mock('@/services/ActionService', () => {
  class ActionError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'ActionError';
      this.code = code;
    }
  }
  return {
    ActionError,
    proposeAction: vi.fn(async () => ({ runId: 7, status: 'pending', outcome: 'created' })),
  };
});

const { guardAuth } = await import('./AuthGuards');
const { ActionError, proposeAction } = await import('@/services/ActionService');
const { proposeFromRecommendationRoute } = await import('./Review');

const ORG = 'org_propose_route';

/**
 * Call an oRPC procedure directly, bypassing the HTTP layer.
 * @param route - The exported procedure.
 * @param input - The validated input payload.
 */
function call<T = unknown>(route: unknown, input: unknown): Promise<T> {
  const procedure = route as { '~orpc': { handler: (opts: { input: unknown; context: object }) => Promise<T> } };
  return procedure['~orpc'].handler({ input, context: {} });
}

/**
 * Run a payload through the procedure's own input schema, which calling the
 * handler directly skips.
 * @param route - The exported procedure.
 * @param input - The payload a caller sent.
 */
function validate(route: unknown, input: unknown): { success: boolean; error?: { issues: Array<{ message: string }> } } {
  const procedure = route as { '~orpc': { inputSchema: { safeParse: (value: unknown) => { success: boolean; error?: { issues: Array<{ message: string }> } } } } };
  return procedure['~orpc'].inputSchema.safeParse(input);
}

/**
 * The envelope the route handed `proposeAction` on its last call.
 */
function lastProposal(): Record<string, unknown> {
  const [first] = vi.mocked(proposeAction).mock.calls.at(-1) ?? [];
  return (first as { proposal?: Record<string, unknown> })?.proposal ?? {};
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(guardAuth).mockResolvedValue({ orgId: ORG, userId: 'usr_chris' } as never);
});

describe('proposeFromRecommendationRoute', () => {
  it('carries the recommendation and its reason into the envelope', async () => {
    await call(proposeFromRecommendationRoute, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      agentSlug: 'listing-scout',
      confidence: 0.9,
      suggestedDecision: 'reject',
      suggestedDecisionReason: 'Third listing of this same show this week.',
    });

    expect(lastProposal()).toMatchObject({
      suggestedDecision: 'reject',
      suggestedDecisionReason: 'Third listing of this same show this week.',
    });
  });

  it('trims the reason rather than storing the padding a caller sent', async () => {
    await call(proposeFromRecommendationRoute, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      suggestedDecision: 'snooze',
      suggestedDecisionReason: '   The venue has not confirmed the date.   ',
    });

    expect(lastProposal().suggestedDecisionReason).toBe('The venue has not confirmed the date.');
  });

  it('trims the reason it stores, so the card never renders padding', async () => {
    // A whitespace-only reason cannot get this far — the input schema trims
    // and requires at least one character, and that guard is asserted over
    // HTTP in `e2e/reviews-suggested-decision`, because calling a procedure
    // through `~orpc.handler` skips input validation.
    await call(proposeFromRecommendationRoute, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      suggestedDecision: 'approve',
      suggestedDecisionReason: '  Fits the listing rules.  ',
    });

    expect(lastProposal().suggestedDecisionReason).toBe('Fits the listing rules.');
  });

  it.each([
    [{ suggestedDecision: 'approve', suggestedDecisionReason: null }, 'a verdict with no sentence a reviewer could check'],
    [{ suggestedDecision: null, suggestedDecisionReason: 'It is time.' }, 'a sentence arguing for an outcome the card never names'],
  ])('refuses %j — %s', (advice, _why: string) => {
    // Both halves travel together or neither does. Half a pair reaches the
    // queue as a badge with nothing under it, and it is counted in the
    // agreement rate all the same.
    const checked = validate(proposeFromRecommendationRoute, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      ...advice,
    });

    expect(checked.success).toBe(false);
    expect(checked.error?.issues.some(issue => /both be given or both be null/.test(issue.message))).toBe(true);
  });

  it('accepts the null pair a caller sends when nothing judged the card', () => {
    const checked = validate(proposeFromRecommendationRoute, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      suggestedDecision: null,
      suggestedDecisionReason: null,
    });

    expect(checked.success).toBe(true);
  });

  it('answers a payload the action refuses with the reason, as a 400 — never a 500', async () => {
    vi.mocked(proposeAction).mockRejectedValueOnce(Object.assign(new Error('route: Invalid option: expected one of "generate"|"confirm"|"drop"'), { code: 'VALIDATION_FAILED' }));

    await expect(call(proposeFromRecommendationRoute, {
      actionId: 'discovery.review_proposal',
      input: {},
      suggestedDecision: null,
      suggestedDecisionReason: null,
    })).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('Invalid option') });

    vi.mocked(proposeAction).mockRejectedValueOnce(new Error('the database is away'));

    await expect(call(proposeFromRecommendationRoute, {
      actionId: 'objects.propose_candidate',
      input: { id: 1 },
      suggestedDecision: null,
      suggestedDecisionReason: null,
    })).rejects.toThrow('the database is away');
  });
});

describe('proposeFromRecommendationRoute when a deny list refuses the action', () => {
  it('answers FORBIDDEN 403 with the sentence naming the entry and the list', async () => {
    const sentence = 'Not allowed to run gmail.send_email: "gmail" is on the workspace\'s deny list (defaults.grants.deny in workspace.yaml), which blocks it for every agent, workflow, API token and person.';
    vi.mocked(proposeAction).mockRejectedValueOnce(new ActionError('FORBIDDEN', sentence));

    const err = await call(proposeFromRecommendationRoute, { actionId: 'gmail.send_email', input: {}, agentSlug: 'listing-scout' }).catch(e => e);

    expect(err).toMatchObject({ code: 'FORBIDDEN', status: 403, message: sentence });
  });

  it('still rethrows an error that is not a refusal', async () => {
    vi.mocked(proposeAction).mockRejectedValueOnce(new ActionError('SOMETHING_ELSE', 'boom'));

    await expect(call(proposeFromRecommendationRoute, { actionId: 'objects.propose_candidate', input: { id: 1 } })).rejects.toMatchObject({ code: 'SOMETHING_ELSE' });
  });
});
