/**
 * The retention job against PGlite. It removes data, so most of these pin
 * what it must leave alone: open proposals, recent decisions, unfinished runs,
 * team threads, and everything when the setting is off. The rest pin that a
 * trimmed decision still does its one job — a later proposal of the same
 * record answers `already_decided`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { actionRunSchema, businessObjectSchema, businessObjectTypeSchema, missionRunSchema, objectDocumentLinkSchema } = await import('@/models/Schema');
const { registerAction } = await import('@/libs/actions/registry');
const { proposeAction, executeAction, rejectAction, undoAction } = await import('@/services/ActionService');
const { reopenAction } = await import('@/services/review/reopen');
const { applyRunRetention } = await import('./RunRetentionService');
const { CANDIDATE_STATUS, candidateDedupKey } = await import('@/libs/actions/objects-propose-candidate');
const { candidateExtractorConfigSchema } = await import('@/libs/processors/candidateExtractor/config');
const { keepIdentity, loadDocumentCards } = await import('@/libs/processors/candidateExtractor/identity');
const { eq } = await import('drizzle-orm');

const ORG = 'org_run_retention';
const NOW = new Date('2026-12-14T12:00:00.000Z');
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);
const ON = { proposalDays: 90, missionRunDays: 90 };

/** Runs while the job holds a batch it has read and not yet written. */
let betweenReadAndWrite: (() => void) | undefined;

registerAction({
  id: 'test.retention-candidate',
  name: 'Retention test candidate',
  description: 'test',
  inputSchema: z.object({ value: z.string(), notes: z.string().optional() }),
  grant: 'test_write',
  external: true,
  dedupKeyFor: input => `retention:${(input as { value: string }).value}`,
  dedupAgainstDecided: {},
  keptOnTrim: (input) => {
    betweenReadAndWrite?.();
    return { value: (input as { value: string }).value };
  },
  execute: async () => ({ objectId: 41 }),
  undo: async () => ({ restored: true }),
});

const agent = { kind: 'agent' as const, id: 'agent:event-ingestion-lead', grants: ['test_write'], autonomy: 2 as const, scope: { orgId: ORG } };
// Under the 0.8 bar, so the ladder holds it for a person even though it can be undone.
const PROPOSAL = { confidence: 0.6, rationale: 'The listing page names the date, time and hall.', evidence: ['https://ashbylibrary.example/events'], suggestedDecision: 'approve' as const, suggestedDecisionReason: 'A public listing with everything a card needs.', agentSlug: 'event-ingestion-lead' };

async function propose(value: string) {
  return proposeAction({ orgId: ORG, actionId: 'test.retention-candidate', input: { value, notes: 'A long description the reviewer read once.' }, principal: agent, proposal: PROPOSAL });
}

async function runOf(id: number) {
  const [row] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, id));
  return row!;
}

async function age(id: number, days: number) {
  await db.update(actionRunSchema).set({ decidedAt: daysAgo(days), createdAt: daysAgo(days + 1) }).where(eq(actionRunSchema.id, id));
}

async function missionRun(values: { status: string; finishedDaysAgo: number; thread?: boolean }) {
  const at = daysAgo(values.finishedDaysAgo);
  const [row] = await db.insert(missionRunSchema).values({
    orgId: ORG,
    title: 'Weekly listings sweep',
    brief: 'Read every library listing page.',
    status: values.status,
    team: { lead: 'event-ingestion-lead', members: [] },
    plan: { tasks: [{ id: 't1', title: 'Read the pages', ownerAgentSlug: 'event-ingestion-lead', type: 'analysis', status: 'completed', output: 'Forty listings read, twelve new.', startedAt: at.toISOString(), endedAt: at.toISOString() }] },
    thread: values.thread ? ({ question: 'Which halls moved?' } as never) : null,
    completedAt: values.status === 'completed' ? at : null,
    updatedAt: at,
    createdAt: at,
  }).returning({ id: missionRunSchema.id });
  return row!.id;
}

async function missionRunOf(id: number) {
  const [row] = await db.select().from(missionRunSchema).where(eq(missionRunSchema.id, id));
  return row!;
}

beforeEach(async () => {
  await db.delete(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));
  await db.delete(missionRunSchema).where(eq(missionRunSchema.orgId, ORG));
});

afterAll(async () => {
  await db.delete(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));
  await db.delete(missionRunSchema).where(eq(missionRunSchema.orgId, ORG));
});

describe('decided proposals', () => {
  it('trims an old rejection and a later proposal of the same record still answers already_decided', async () => {
    const first = await propose('open-mic');
    await rejectAction(first.runId, ORG, 'Private event', { reviewedBy: 'user-lili' });
    await age(first.runId, 120);
    const before = await runOf(first.runId);

    const out = await applyRunRetention(NOW, ON);
    const after = await runOf(first.runId);

    expect(out.proposals).toMatchObject({ trimmed: 1, moreRemaining: false });
    // The payload is gone, save what the action keeps to recognise the record.
    expect(after.input).toEqual({ value: 'open-mic' });
    expect(after.proposal).toEqual({ confidence: 0.6, suggestedDecision: 'approve', agentSlug: 'event-ingestion-lead', retentionTrimmedAt: NOW.toISOString() });
    // What was decided, by whom and when, is untouched.
    expect(after).toMatchObject({ id: before.id, orgId: ORG, actionId: before.actionId, dedupKey: before.dedupKey, status: 'rejected', error: before.error, decidedBy: 'user-lili', decidedAt: before.decidedAt, result: before.result });

    const again = await propose('open-mic');

    expect(again).toMatchObject({ outcome: 'already_decided', runId: first.runId, status: 'rejected' });
    expect(await db.select().from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG))).toHaveLength(1);
    // Nor can a person put it back in the queue on an input that is not the one they rejected.
    await expect(reopenAction(first.runId, ORG, { by: 'user-lili' })).rejects.toMatchObject({ code: 'NOT_REOPENABLE' });
  });

  it('trims an old approval, keeps its result, and refuses to undo it afterwards', async () => {
    const first = await propose('book-circle');
    await executeAction(first.runId, ORG, { reviewedBy: 'user-jamie' });
    await age(first.runId, 120);

    await applyRunRetention(NOW, ON);

    expect(await runOf(first.runId)).toMatchObject({ status: 'done', result: { objectId: 41 } });
    expect(await propose('book-circle')).toMatchObject({ outcome: 'already_decided', runId: first.runId });
    await expect(undoAction(first.runId, ORG, { by: 'user-jamie' })).rejects.toMatchObject({ code: 'NOT_REVERSIBLE', message: expect.stringContaining('retention period') });
  });

  it('leaves a decision inside the period whole, and it can still be undone', async () => {
    const first = await propose('harvest');
    await executeAction(first.runId, ORG, { reviewedBy: 'user-jamie' });
    await age(first.runId, 89);
    const before = await runOf(first.runId);

    expect((await applyRunRetention(NOW, ON)).proposals).toMatchObject({ trimmed: 0 });
    expect(await runOf(first.runId)).toEqual(before);
    await expect(undoAction(first.runId, ORG, { by: 'user-jamie' })).resolves.toMatchObject({ status: 'undone' });
  });

  it('never touches an open proposal, however old', async () => {
    const pending = await propose('songwriter-night');
    const failed = await propose('folk-duo');
    await db.update(actionRunSchema).set({ status: 'failed', error: 'timed out' }).where(eq(actionRunSchema.id, failed.runId));
    await db.update(actionRunSchema).set({ createdAt: daysAgo(400) });
    const before = await db.select().from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG));

    expect((await applyRunRetention(NOW, ON)).proposals).toMatchObject({ trimmed: 0 });
    expect(await db.select().from(actionRunSchema).where(eq(actionRunSchema.orgId, ORG))).toEqual(before);
    expect(pending.status).toBe('pending');
  });

  it('leaves whole a run a person put back in the queue between the read and the write', async () => {
    const reopened = await propose('reopened-midway');
    const settled = await propose('stays-rejected');
    for (const run of [reopened, settled]) {
      await rejectAction(run.runId, ORG, 'Private event', { reviewedBy: 'user-lili' });
      await age(run.runId, 120);
    }
    const before = await runOf(reopened.runId);
    let reopening: Promise<unknown> | undefined;
    betweenReadAndWrite = () => {
      reopening ??= db.update(actionRunSchema).set({ status: 'pending' }).where(eq(actionRunSchema.id, reopened.runId)).execute();
    };

    const out = await applyRunRetention(NOW, ON).finally(() => {
      betweenReadAndWrite = undefined;
    });
    await reopening;

    expect(out.proposals).toMatchObject({ trimmed: 1 });
    // Back in the queue with everything the reviewer will read again.
    expect(await runOf(reopened.runId)).toEqual({ ...before, status: 'pending' });
    expect((await runOf(settled.runId)).input).toEqual({ value: 'stays-rejected' });
  });

  it('is safe to run twice: the second pass reads the trimmed row and writes nothing', async () => {
    const first = await propose('open-mic');
    await rejectAction(first.runId, ORG, 'Private event', { reviewedBy: 'user-lili' });
    await age(first.runId, 120);
    await applyRunRetention(NOW, ON);
    const once = await runOf(first.runId);

    const second = await applyRunRetention(new Date(NOW.getTime() + DAY), ON);

    expect(second.proposals).toMatchObject({ trimmed: 0 });
    expect(await runOf(first.runId)).toEqual(once);
  });
});

describe('an extracted candidate keeps the identity a re-read is matched on', () => {
  const SOURCE = 'ashby-library';
  const DOC = 'https://ashbylibrary.example/events';
  const DEDUP_ON = ['title', 'startDate', 'venueName'];
  const config = candidateExtractorConfigSchema.parse({
    objectType: 'event-candidate',
    agentSlug: 'event-ingestion-lead',
    dedupOn: DEDUP_ON,
    titleFrom: 'title',
    promptFragment: 'Only public events.',
    keepIdentityOnReread: { sameOn: ['title', 'startDate'] },
  });

  it('a re-read that words the venue differently still lands on the trimmed rejected card', async () => {
    const fields = { title: 'Parents Book Circle', startDate: '2026-08-09', venueName: 'Ashby Library', description: 'A long blurb.' };
    const dedupKey = candidateDedupKey({ objectType: 'event-candidate', fields, dedupOn: DEDUP_ON })!;
    const [run] = await db.insert(actionRunSchema).values({
      orgId: ORG,
      actionId: 'objects.propose_candidate',
      status: 'rejected',
      dedupKey,
      decidedBy: 'user-lili',
      decidedAt: daysAgo(120),
      input: { objectType: 'event-candidate', title: fields.title, fields, dedupOn: DEDUP_ON, summary: 'A long summary.' },
    }).returning({ id: actionRunSchema.id });
    const [type] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug: 'event-candidate', label: 'Event', schema: {} }).returning({ id: businessObjectTypeSchema.id });
    const [object] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: type!.id, title: fields.title, status: CANDIDATE_STATUS.rejected, metadata: fields, reviewActionRunId: run!.id }).returning({ id: businessObjectSchema.id });
    await db.insert(objectDocumentLinkSchema).values({ objectId: object!.id, onyxDocumentId: DOC, sourceType: SOURCE, role: 'source', link: DOC });

    await applyRunRetention(NOW, ON);

    expect((await runOf(run!.id)).input).toEqual({ objectType: 'event-candidate', title: fields.title, dedupOn: DEDUP_ON, fields: { title: fields.title, startDate: fields.startDate, venueName: fields.venueName } });

    const reread = { fields: { title: 'Parents Book Circle', startDate: '2026-08-09', venueName: 'Ashby Library [and online]' }, confidence: 0.9, issues: [] as string[] };
    const stored = (await loadDocumentCards({ orgId: ORG, sourceSlug: SOURCE, config, syncContext: { cache: new Map() } })).get(DOC) ?? [];
    const counts = keepIdentity({ config, records: [reread as never], stored });

    expect(counts).toMatchObject({ identity_kept: 1, identity_kept_decided: 1 });
    expect(candidateDedupKey({ objectType: 'event-candidate', fields: reread.fields, dedupOn: DEDUP_ON })).toBe(dedupKey);

    await db.delete(objectDocumentLinkSchema).where(eq(objectDocumentLinkSchema.objectId, object!.id));
    await db.delete(businessObjectSchema).where(eq(businessObjectSchema.orgId, ORG));
    await db.delete(businessObjectTypeSchema).where(eq(businessObjectTypeSchema.orgId, ORG));
  });
});

describe('finished mission runs', () => {
  it('removes task output from an old finished run and keeps the run, its steps and its last-changed time', async () => {
    const id = await missionRun({ status: 'completed', finishedDaysAgo: 120 });
    const before = await missionRunOf(id);

    const out = await applyRunRetention(NOW, ON);
    const after = await missionRunOf(id);

    expect(out.missionRuns).toMatchObject({ trimmed: 1 });

    const { output: _output, ...step } = before.plan!.tasks[0]!;

    expect(after.plan).toEqual({ tasks: [step], retentionTrimmedAt: NOW.toISOString() });
    expect(after).toMatchObject({ status: 'completed', title: before.title, team: before.team, completedAt: before.completedAt, updatedAt: before.updatedAt });
  });

  it('trims failed and cancelled runs too, and never a run that can still continue', async () => {
    const failed = await missionRun({ status: 'failed', finishedDaysAgo: 120 });
    const cancelled = await missionRun({ status: 'cancelled', finishedDaysAgo: 120 });
    const open = await Promise.all(['planning', 'running', 'paused', 'awaiting_review'].map(status => missionRun({ status, finishedDaysAgo: 400 })));

    expect((await applyRunRetention(NOW, ON)).missionRuns).toMatchObject({ trimmed: 2 });

    for (const id of [failed, cancelled]) {
      expect((await missionRunOf(id)).plan!.tasks[0]!.output).toBeUndefined();
    }
    for (const id of open) {
      expect((await missionRunOf(id)).plan!.tasks[0]!.output).toBe('Forty listings read, twelve new.');
    }
  });

  it('leaves a recent run and a team thread whole', async () => {
    const recent = await missionRun({ status: 'completed', finishedDaysAgo: 30 });
    const thread = await missionRun({ status: 'completed', finishedDaysAgo: 400, thread: true });

    expect((await applyRunRetention(NOW, ON)).missionRuns).toMatchObject({ trimmed: 0 });
    expect((await missionRunOf(recent)).plan!.tasks[0]!.output).toBeDefined();
    expect((await missionRunOf(thread)).plan!.tasks[0]!.output).toBeDefined();
  });
});

describe('with the setting off', () => {
  it('reads and writes nothing', async () => {
    const first = await propose('open-mic');
    await rejectAction(first.runId, ORG, 'Private event', { reviewedBy: 'user-lili' });
    await age(first.runId, 400);
    const run = await missionRun({ status: 'completed', finishedDaysAgo: 400 });
    const select = vi.spyOn(db, 'select');
    const update = vi.spyOn(db, 'update');

    const out = await applyRunRetention(NOW, { proposalDays: null, missionRunDays: null });

    expect(out).toEqual({ proposals: null, missionRuns: null });
    expect(select).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();

    select.mockRestore();
    update.mockRestore();

    expect((await runOf(first.runId)).input).toMatchObject({ notes: expect.any(String) });
    expect((await missionRunOf(run)).plan!.tasks[0]!.output).toBeDefined();
  });

  it('refuses to run on an invalid period, naming the variable', async () => {
    process.env.VOCION_PROPOSAL_RETENTION_DAYS = '90 days';

    await expect(applyRunRetention(NOW)).rejects.toThrow('VOCION_PROPOSAL_RETENTION_DAYS must be a whole number of days');

    delete process.env.VOCION_PROPOSAL_RETENTION_DAYS;
  });

  it('applies one period without the other', async () => {
    const first = await propose('open-mic');
    await rejectAction(first.runId, ORG, 'Private event', { reviewedBy: 'user-lili' });
    await age(first.runId, 400);
    const run = await missionRun({ status: 'completed', finishedDaysAgo: 400 });

    const out = await applyRunRetention(NOW, { proposalDays: null, missionRunDays: 90 });

    expect(out.proposals).toBeNull();
    expect((await runOf(first.runId)).input).toMatchObject({ notes: expect.any(String) });
    expect((await missionRunOf(run)).plan!.tasks[0]!.output).toBeUndefined();
  });
});
