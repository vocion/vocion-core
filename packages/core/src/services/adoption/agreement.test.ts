/**
 * Agreement on the adoption dashboard — what the agent recommended against
 * what the person decided, read from the decision record.
 *
 * The dashboard used to count this from the activity stream, and the two
 * disagreed: the stream leaves out decisions taken over an API token and
 * holds snoozes and rewrites that decide nothing. Every decision here goes
 * through the real write path (`ReviewService.decide`, `snooze`,
 * `recordActionSignal`), so both tables fill exactly as they do in use.
 * PGlite; the other dispatch services are stubbed.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');
vi.mock('@/services/MissionService', () => ({ cancelMission: vi.fn(), resumeMission: vi.fn() }));
vi.mock('@/services/SkillService', () => ({ approveSkillRun: vi.fn(), rejectSkillRun: vi.fn() }));
vi.mock('@/services/WorkflowService', () => ({ cancelWorkflow: vi.fn(), resumeWorkflow: vi.fn() }));
vi.mock('@/services/FeedbackWorkerService', () => ({ enqueue: vi.fn(async () => ({ id: 1 })) }));

const { db } = await import('@/libs/DB');
const { actionRunSchema, autonomyPolicySchema, decisionAlignmentSchema, reviewAssignmentSchema, trustRuleSchema, userActivityEventSchema } = await import('@/models/Schema');
const { registerAction } = await import('@/libs/actions/registry');
const { decide, recordActionSignal, snooze } = await import('@/services/ReviewService');
const { actionAgreementByAgent, recordAskAlignment, recordDecision } = await import('@/services/alignment/AlignmentService');
const { getAgentDetail, getAgentRows } = await import('./AdoptionService');
const { eq, sql } = await import('drizzle-orm');

registerAction({
  id: 'test.agreement',
  name: 'Test agreement',
  description: 'test',
  inputSchema: z.object({ value: z.string() }),
  grant: 'test_write',
  external: true,
  execute: async () => ({ ok: true }),
});

const ORG = 'org_agreement';
const OTHER_ORG = 'org_agreement_other';
const SCREENER = 'applicant-screener';
const REVIEWER = 'usr_reviewer';
const TOKEN = 'token:t1';

async function seedRun(proposal: Record<string, unknown> | null, opts: { orgId?: string; agentSlug?: string } = {}): Promise<number> {
  const [row] = await db
    .insert(actionRunSchema)
    .values({
      orgId: opts.orgId ?? ORG,
      actionId: 'test.agreement',
      input: { value: 'x' },
      status: 'pending',
      invokedBy: `agent:${opts.agentSlug ?? SCREENER}`,
      proposal: proposal as never,
    })
    .returning({ id: actionRunSchema.id });
  return row!.id;
}

/**
 * Move one run's decision `days` back in time, on both sides: the decision
 * record's `decided_at` and the activity event's `created_at`.
 * @param runId - The decided run.
 * @param days - How far back.
 */
async function ageDecision(runId: number, days: number): Promise<void> {
  const at = new Date(Date.now() - days * 86_400_000);
  await db.update(decisionAlignmentSchema).set({ decidedAt: at }).where(eq(decisionAlignmentSchema.subjectId, runId));
  await db.update(userActivityEventSchema).set({ createdAt: at }).where(sql`${userActivityEventSchema.resourceId} = ${String(runId)}`);
}

async function dashboardRow(days: 7 | 30 | 90, agentSlug = SCREENER) {
  return (await getAgentRows(ORG, days)).find(a => a.agentSlug === agentSlug);
}

async function wipe() {
  await db.delete(decisionAlignmentSchema);
  await db.delete(userActivityEventSchema);
  await db.delete(autonomyPolicySchema);
  await db.delete(trustRuleSchema);
  await db.delete(reviewAssignmentSchema);
  await db.delete(actionRunSchema);
}

beforeEach(wipe);

afterAll(wipe);

describe('the dashboard\'s agreement', () => {
  it('counts a rejection the agent also recommended as agreement', async () => {
    // Under the approval rate this reads as a disagreement.
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'reject' }) }, 'reject', ORG, { reviewedBy: REVIEWER });

    expect((await dashboardRow(30))!.agreement).toEqual({ decided: 1, agreed: 1, agreementRate: 1 });
  });

  it('counts a rejection the agent wanted approved as disagreement', async () => {
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'approve' }) }, 'reject', ORG, { reviewedBy: REVIEWER });

    expect((await dashboardRow(30))!.agreement).toEqual({ decided: 1, agreed: 0, agreementRate: 0 });
  });

  it('counts an approval the reviewer edited as agreeing with a recommended approve', async () => {
    // Whether the payload survived untouched is the approval rate's question.
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'approve' }) }, 'approve', ORG, { reviewedBy: REVIEWER, editedInput: { value: 'y' } });

    expect((await dashboardRow(30))!.agreement).toEqual({ decided: 1, agreed: 1, agreementRate: 1 });
  });

  it('does not count a snooze or a rewrite, which decide nothing', async () => {
    // The old event-based count scored both: a snooze the agent asked for as
    // agreement, a rewrite of a recommended approve as agreement too.
    await snooze(ORG, { kind: 'action', id: await seedRun({ suggestedDecision: 'snooze' }) }, new Date(Date.now() + 86_400_000), REVIEWER);
    await recordActionSignal({ orgId: ORG, runId: await seedRun({ suggestedDecision: 'approve' }), signal: 'rewrite', userId: REVIEWER });

    const row = await dashboardRow(30);

    // The row is there, from the activity those two left behind.
    expect(row!.snoozes).toBe(1);
    expect(row!.agreement).toEqual({ decided: 0, agreed: 0, agreementRate: null });
  });

  it('leaves out decisions on items the agent had no view on', async () => {
    await decide({ kind: 'action', id: await seedRun({ confidence: 0.9 }) }, 'approve', ORG, { reviewedBy: REVIEWER });

    const row = await dashboardRow(30);

    expect(row!.approvals).toBe(1);
    expect(row!.agreement.agreementRate).toBeNull();
  });

  it('leaves the old implicit-approve rows out of the rate', async () => {
    await recordDecision({ orgId: ORG, subjectKind: 'action', subjectKey: 'test.agreement', subjectId: 9001, agentSlug: SCREENER, decision: 'rejected', recommended: 'approve', implicit: true, outcome: 'reject' });
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'approve' }) }, 'approve', ORG, { reviewedBy: REVIEWER });

    expect((await dashboardRow(30))!.agreement).toEqual({ decided: 1, agreed: 1, agreementRate: 1 });
  });

  it('counts a decision taken over an API token, which the activity stream never sees', async () => {
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'approve' }) }, 'reject', ORG, { reviewedBy: TOKEN });

    const row = await dashboardRow(30);

    // A row of its own: no human activity, which is true, and the agreement.
    expect(row).toMatchObject({ reach: 0, approvals: 0, rejections: 0, approvalRate: null });
    expect(row!.agreement).toEqual({ decided: 1, agreed: 0, agreementRate: 0 });
    expect((await getAgentDetail(ORG, null, SCREENER, 30)).agent!.agreement).toEqual(row!.agreement);
  });

  it('keeps each agent to its own runs, and each org to its own', async () => {
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'reject' }) }, 'reject', ORG, { reviewedBy: REVIEWER });
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'reject' }, { agentSlug: 'other-agent' }) }, 'approve', ORG, { reviewedBy: REVIEWER });
    await decide({ kind: 'action', id: await seedRun({ suggestedDecision: 'reject' }, { orgId: OTHER_ORG }) }, 'approve', OTHER_ORG, { reviewedBy: REVIEWER });

    expect((await dashboardRow(30))!.agreement.agreementRate).toBe(1);
    expect((await dashboardRow(30, 'other-agent'))!.agreement.agreementRate).toBe(0);
    expect((await getAgentRows(OTHER_ORG, 30)).find(a => a.agentSlug === SCREENER)!.agreement.agreementRate).toBe(0);
  });

  it('ignores decisions older than the window', async () => {
    const id = await seedRun({ suggestedDecision: 'reject' });
    await decide({ kind: 'action', id }, 'reject', ORG, { reviewedBy: REVIEWER });
    await ageDecision(id, 40);

    expect(await dashboardRow(7)).toBeUndefined();
    expect((await dashboardRow(90))!.agreement.decided).toBe(1);
  });
});

describe('parity with the decision record', () => {
  it('gives the same agreement as the decision-record reader, for every dashboard window', async () => {
    const decideAs = async (proposal: Record<string, unknown> | null, verb: 'approve' | 'reject', by: string, opts: { editedInput?: Record<string, unknown>; orgId?: string } = {}) => {
      const orgId = opts.orgId ?? ORG;
      const id = await seedRun(proposal, { orgId });
      await decide({ kind: 'action', id }, verb, orgId, { reviewedBy: by, editedInput: opts.editedInput });
      return id;
    };

    await decideAs({ suggestedDecision: 'approve' }, 'approve', REVIEWER); // agrees
    await decideAs({ suggestedDecision: 'approve' }, 'reject', TOKEN); // disagrees, over a token
    await decideAs({ suggestedDecision: 'approve' }, 'approve', REVIEWER, { editedInput: { value: 'y' } }); // agrees, edited
    await decideAs({ suggestedDecision: 'reject' }, 'reject', REVIEWER); // agrees, a recommended reject
    await decideAs({ confidence: 0.8 }, 'approve', REVIEWER); // no recommendation
    await decideAs({ suggestedDecision: 'reject' }, 'approve', REVIEWER, { orgId: OTHER_ORG }); // another org
    await ageDecision(await decideAs({ suggestedDecision: 'approve' }, 'reject', REVIEWER), 40); // outside 7 and 30 days
    await snooze(ORG, { kind: 'action', id: await seedRun({ suggestedDecision: 'snooze' }) }, new Date(Date.now() + 86_400_000), REVIEWER);
    await recordActionSignal({ orgId: ORG, runId: await seedRun({ suggestedDecision: 'approve' }), signal: 'rewrite', userId: REVIEWER });
    // An ask the same agent raised, answered against its advice: a decision
    // record row, but not an action, so outside this agreement.
    await recordAskAlignment({
      ask: { id: 9001, orgId: ORG, kind: 'test.question', agentSlug: SCREENER, options: [{ id: 'yes', recommended: true }, { id: 'no' }] },
      decision: 'no',
      note: null,
      decidedBy: REVIEWER,
    });

    const expected = { 7: { decided: 4, agreed: 3 }, 30: { decided: 4, agreed: 3 }, 90: { decided: 5, agreed: 3 } } as const;
    for (const days of [7, 30, 90] as const) {
      const record = (await actionAgreementByAgent(ORG, days)).get(SCREENER)!;
      const dashboard = (await dashboardRow(days))!.agreement;
      const drillDown = (await getAgentDetail(ORG, null, SCREENER, days)).agent!.agreement;

      expect(dashboard).toEqual({ decided: record.n, agreed: record.agreed, agreementRate: record.agreementRate });
      expect(drillDown).toEqual(dashboard);
      expect(dashboard).toMatchObject(expected[days]);
    }

    // The figures that measure people stay on the activity stream: the token's
    // rejection is in the agreement above and in none of these.
    expect(await dashboardRow(30)).toMatchObject({ approvals: 2, rejections: 1, revisions: 2, snoozes: 1 });
  });
});
