/**
 * Hand-off actions against PGlite: the state machine (pending → released →
 * done | rejected), nothing executed in-process at any step, and the trust
 * rules binding to the registered ids — including one id earning per class
 * when the kind derives its ladder key from its input.
 *
 * No shipped action is a hand-off today, so the kinds are registered here,
 * built by the same `manualAction` helper a plugin's would be.
 */
import type { Principal } from '@/services/authz';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { actionRunSchema, autonomyPolicySchema, trustRuleSchema } = await import('@/models/Schema');
const { getAction, registerAction } = await import('@/libs/actions/registry');
const { manualAction } = await import('@/libs/actions/manual');
const { completeAction, executeAction, proposeAction, rejectAction } = await import('@/services/ActionService');
const { eq } = await import('drizzle-orm');

const ORG = 'org_handoff';

/** Irreversible: a queue that is billed from the moment it exists. */
registerAction(manualAction({
  id: 'handoff_test.provision',
  name: 'Provision infrastructure',
  description: 'Create the ground a service runs on. Hand-off: a person applies the recipe, then marks it done.',
  system: 'Deploy',
  grant: 'engineering_write',
}));

/** Reversible: a branch is deleted with one command. */
registerAction(manualAction({
  id: 'handoff_test.push_branch',
  name: 'Push a branch',
  description: 'Push a branch to the shared remote so a person can read the diff. Hand-off: marked done when pushed.',
  system: 'Git',
  grant: 'engineering_write',
  reversible: true,
}));

/** One id, a ledger per class: the rule and the ledger key on `handoff_test.change.<riskClass>`. */
registerAction(manualAction({
  id: 'handoff_test.change',
  name: 'Apply a change',
  description: 'Apply a reviewed change. Carries a riskClass; the trust rule keys on handoff_test.change.<riskClass>.',
  system: 'Git',
  grant: 'engineering_write',
  extend: { riskClass: z.enum(['docs', 'ui', 'schema']) },
  extraFields: input => [{ label: 'Risk class', value: input.riskClass }],
  policyKeyFor: input => `handoff_test.change.${input.riskClass}`,
  parentRuleGoverns: true,
}));

function agent(): Principal {
  return { kind: 'agent', id: 'agent:ops-lead', grants: ['engineering_write'], autonomy: 2, scope: { orgId: ORG } };
}

const recipe = { title: 'Provision the staging queue', summary: 'The ingestion lead needs a queue before the next task can run.', recipe: 'aws sqs create-queue --queue-name vocion-staging-ingest', evidence: ['https://example.test/task/17'] };

function propose(actionId: string, confidence: number, input: Record<string, unknown> = recipe) {
  return proposeAction({
    orgId: ORG,
    actionId,
    input,
    principal: agent(),
    proposal: { confidence, rationale: 'the task contract names it', suggestedDecision: 'approve', suggestedDecisionReason: 'named in the task contract' },
  });
}

async function readRun(runId: number) {
  const [row] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, runId));
  return row!;
}

/**
 * The plugin's rule for a kind, as `workspace:apply` mirrors it into both tables.
 * @param actionId
 * @param opts
 * @param opts.rung
 * @param opts.risk
 * @param opts.above
 * @param opts.enabled
 */
async function rule(actionId: string, opts: { rung: string; risk: 'low' | 'medium' | 'high'; above: number; enabled: boolean }) {
  await db.insert(trustRuleSchema).values({ orgId: ORG, actionId, threshold: opts.above, enabled: opts.enabled ? 'true' : 'false' });
  await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId, rung: opts.rung, riskTier: opts.risk, minConfidence: opts.above, source: 'trust.yaml' });
}

beforeEach(async () => {
  await db.delete(actionRunSchema);
  await db.delete(trustRuleSchema);
  await db.delete(autonomyPolicySchema);
});

afterAll(async () => {
  await db.delete(actionRunSchema);
  await db.delete(trustRuleSchema);
  await db.delete(autonomyPolicySchema);
});

describe('a hand-off action', () => {
  it('is proposed like any other kind and lands pending', async () => {
    const out = await propose('handoff_test.provision', 0.9);

    expect(out).toMatchObject({ status: 'pending', outcome: 'created' });
    expect((await readRun(out.runId)).actionId).toBe('handoff_test.provision');
  });

  it('approving releases it — awaiting_execution, decided by the approver, nothing run', async () => {
    const execute = vi.spyOn(getAction('handoff_test.provision')!, 'execute');
    const out = await propose('handoff_test.provision', 0.9);

    const released = await executeAction(out.runId, ORG, { reviewedBy: 'usr_owner' });

    expect(released.status).toBe('awaiting_execution');
    expect(execute).not.toHaveBeenCalled();

    const row = await readRun(out.runId);

    expect(row.status).toBe('awaiting_execution');
    expect(row.decidedBy).toBe('usr_owner');
    expect(row.decidedAt).toBeInstanceOf(Date);
    expect(row.executedAt).toBeNull();
    expect(row.result).toMatchObject({ handoff: { releasedBy: 'usr_owner' } });
    expect(typeof (row.result as { handoff: { releasedAt: string } }).handoff.releasedAt).toBe('string');

    execute.mockRestore();
  });

  it('marking it done records who, when, the note and the result URL', async () => {
    const out = await propose('handoff_test.provision', 0.9);
    await executeAction(out.runId, ORG, { reviewedBy: 'usr_owner' });

    const done = await completeAction(out.runId, ORG, { by: 'token:ci', note: 'applied from the pipeline', resultUrl: 'https://example.test/queues/vocion-staging-ingest' });

    expect(done.status).toBe('done');

    const row = await readRun(out.runId);

    expect(row.status).toBe('done');
    expect(row.executedAt).toBeInstanceOf(Date);
    // The approver's decision stands; the doer is recorded on the execution.
    expect(row.decidedBy).toBe('usr_owner');
    expect(row.result).toMatchObject({
      handoff: { releasedBy: 'usr_owner' },
      executed: { by: 'token:ci', note: 'applied from the pipeline', resultUrl: 'https://example.test/queues/vocion-staging-ingest' },
    });
  });

  it('cannot be marked done before it is released, or twice, or when it runs in-process', async () => {
    const out = await propose('handoff_test.provision', 0.9);

    await expect(completeAction(out.runId, ORG, { by: 'usr_owner' })).rejects.toMatchObject({ code: 'INVALID_STATE' });

    await executeAction(out.runId, ORG, { reviewedBy: 'usr_owner' });
    await completeAction(out.runId, ORG, { by: 'usr_owner' });

    await expect(completeAction(out.runId, ORG, { by: 'usr_owner' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(completeAction(out.runId, 'org_other', { by: 'usr_owner' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // An in-process kind has nothing to mark done by hand.
    const [wiki] = await db.insert(actionRunSchema).values({ orgId: ORG, actionId: 'wiki.write_page', input: {}, status: 'awaiting_execution' }).returning({ id: actionRunSchema.id });

    await expect(completeAction(wiki!.id, ORG, { by: 'usr_owner' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('rejects as today — before release, and after it when the work could not be done', async () => {
    const a = await propose('handoff_test.provision', 0.9);
    await rejectAction(a.runId, ORG, 'not this queue', { reviewedBy: 'usr_owner' });

    expect(await readRun(a.runId)).toMatchObject({ status: 'rejected', error: 'not this queue', decidedBy: 'usr_owner' });

    const b = await propose('handoff_test.provision', 0.9, { ...recipe, title: 'Provision the replay queue' });
    await executeAction(b.runId, ORG, { reviewedBy: 'usr_owner' });
    await rejectAction(b.runId, ORG, 'the account refused the create', { reviewedBy: 'usr_owner' });

    expect(await readRun(b.runId)).toMatchObject({ status: 'rejected', error: 'the account refused the create' });
    await expect(completeAction(b.runId, ORG, { by: 'usr_owner' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

describe('trust rules bind to a hand-off\'s registered id', () => {
  it('cannot auto-approve at confidence 1.0 when the rule says approval', async () => {
    await rule('handoff_test.provision', { rung: 'execute-with-approval', risk: 'high', above: 1, enabled: false });

    const out = await propose('handoff_test.provision', 1);

    expect(out.status).toBe('pending');

    const row = await readRun(out.runId);

    expect(row.status).toBe('pending');
    expect(row.approvedByAgent).toBeNull();
    expect(row.decidedBy).toBeNull();
  });

  it('with no rule at all, an irreversible hand-off still asks — even at 1.0', async () => {
    const out = await propose('handoff_test.provision', 1);

    expect(out.status).toBe('pending');
  });

  it('a reversible hand-off promoted by its rule is released on its own above the bar and waits below', async () => {
    await rule('handoff_test.push_branch', { rung: 'execute-within-bounds', risk: 'low', above: 0.7, enabled: true });

    const released = await propose('handoff_test.push_branch', 0.8, { ...recipe, title: 'Push feat/task-17' });

    expect(released.status).toBe('awaiting_execution');

    const row = await readRun(released.runId);

    expect(row.approvedByAgent).toBe(true);
    expect(row.decidedBy).toBe('agent:ops-lead');
    expect(row.result).toMatchObject({ handoff: { releasedBy: 'agent:ops-lead' } });

    const held = await propose('handoff_test.push_branch', 0.6, { ...recipe, title: 'Push feat/task-18' });

    expect(held.status).toBe('pending');
  });

  it('one id, a ledger per class: docs can be promoted while schema never releases', async () => {
    await rule('handoff_test.change.docs', { rung: 'execute-within-bounds', risk: 'medium', above: 0.95, enabled: true });
    await rule('handoff_test.change.schema', { rung: 'execute-with-approval', risk: 'high', above: 1, enabled: false });

    const docs = await propose('handoff_test.change', 0.96, { ...recipe, title: 'Change docs', riskClass: 'docs' });
    const schema = await propose('handoff_test.change', 1, { ...recipe, title: 'Change schema', riskClass: 'schema' });
    const unruled = await propose('handoff_test.change', 1, { ...recipe, title: 'Change ui', riskClass: 'ui' });

    // The rule, not a person, released docs; a hand-off released is handed
    // off, never run here.
    expect(docs.status).toBe('awaiting_execution');
    expect((await readRun(docs.runId)).proposal).toMatchObject({ autoApprovedBy: 'trust-rule' });
    expect(schema.status).toBe('pending');
    // No rule for the class and none on the bare id: an irreversible kind asks.
    expect(unruled.status).toBe('pending');
  });
});
