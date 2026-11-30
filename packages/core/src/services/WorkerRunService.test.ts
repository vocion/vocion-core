import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.VOCION_TOOL_SIGNING_SECRET ??= 'test-signing-secret';
process.env.VOCION_EXTERNAL_WORKERS = '1';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { eq } = await import('drizzle-orm');
const { businessObjectSchema, businessObjectTypeSchema, eventLogSchema, workerRunSchema } = await import('@/models/Schema');
const svc = await import('@/services/WorkerRunService');
const { verifyClaim } = await import('@/services/agents/claims');

const ORG = 'org_test';

beforeEach(async () => {
  await db.delete(workerRunSchema);
  await db.delete(eventLogSchema);
});

describe('WorkerRunService — a finished run is announced', () => {
  it('raises worker_run.completed once, with the ids and the summary a debrief reads', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: { message: 'go', record: { type: 'ticket', id: 12 } }, createdBy: 'user:1' });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    const done = await svc.completeWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', summary: 'Merged the fix; two tests added.' });

    const events = await db.select().from(eventLogSchema);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      orgId: ORG,
      type: 'worker_run.completed',
      dedupeKey: `worker_run.completed:${run.id}`,
      invokedBy: `worker_run:${run.id}`,
    });
    expect(events[0]!.payload).toMatchObject({
      workerRunId: run.id,
      agentSlug: 'site-engineer',
      kind: 'worker',
      status: 'completed',
      summary: 'Merged the fix; two tests added.',
      recordType: 'ticket',
      recordId: 12,
      completedAt: done.completedAt!.toISOString(),
    });
  });

  it('raises worker_run.failed when a lapsed lease is reaped, so the flow waiting on the run wakes (FE-535)', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: { message: 'go', record: { type: 'job', id: 538 } }, createdBy: 'user:1' });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });

    expect(await svc.reapLostWorkerRuns(new Date(Date.now() + 24 * 60 * 60_000))).toBe(1);

    const events = await db.select().from(eventLogSchema);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'worker_run.failed', dedupeKey: `worker_run.failed:${run.id}:1` });
    expect(events[0]!.payload).toMatchObject({ workerRunId: run.id, status: 'lost', recordType: 'job', recordId: 538 });
    expect((events[0]!.payload as { summary: string }).summary).toMatch(/lease expired without a heartbeat/);
    // Reaped once: a second pass finds nothing and says nothing.
    expect(await svc.reapLostWorkerRuns(new Date(Date.now() + 24 * 60 * 60_000))).toBe(0);
    expect(await db.select().from(eventLogSchema)).toHaveLength(1);
  });

  it('raises worker_run.failed with the error, keyed on the attempt', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: {}, createdBy: 'user:1' });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    await svc.failWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', error: 'checks red' });

    const [event] = await db.select().from(eventLogSchema);

    expect(event).toMatchObject({ type: 'worker_run.failed', dedupeKey: `worker_run.failed:${run.id}:1` });
    expect(event!.payload).toMatchObject({ workerRunId: run.id, status: 'failed', summary: 'checks red', attempt: 1, recordType: null, recordId: null });
  });

  it('settles a run a person cancelled as cancelled when the worker reports it failed, and raises no failure', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: {}, createdBy: 'user:1' });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    await svc.cancelWorkerRun(ORG, run.id);
    const ended = await svc.failWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', error: 'stopped by Vocion before the task finished (stop)' });

    expect(ended.status).toBe('cancelled');

    const events = await db.select().from(eventLogSchema);

    expect(events.map(e => e.type)).toEqual(['worker_run.completed']);
    expect(events[0]!.payload).toMatchObject({ workerRunId: run.id, status: 'cancelled' });
  });

  it('says cancelled, not completed, on the completed event for a run that was asked to stop', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: {}, createdBy: 'user:1' });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    await svc.cancelWorkerRun(ORG, run.id);
    await svc.completeWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });

    const [event] = await db.select().from(eventLogSchema);

    expect(event).toMatchObject({ type: 'worker_run.completed' });
    expect(event!.payload).toMatchObject({ status: 'cancelled' });
  });
});

describe('WorkerRunService — the lease protocol', () => {
  it('queues, claims, heartbeats and completes a run', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo', input: { message: 'go' }, capCents: 1000, createdBy: 'user:1' });

    expect(run.status).toBe('queued');
    expect(run.attempt).toBe(0);

    const { run: claimed, toolClaim } = await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'laptop-1' });

    expect(claimed.status).toBe('running');
    expect(claimed.attempt).toBe(1);
    expect(claimed.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());

    const v = verifyClaim(toolClaim);

    expect(v.ok && v.claim.agentSlug).toBe('ceo');
    expect(v.ok && v.claim.orgId).toBe(ORG);

    const hb = await svc.heartbeatWorkerRun({
      orgId: ORG,
      id: run.id,
      workerId: 'laptop-1',
      progress: { step: 'writing' },
      usage: { model: 'claude-opus-5', inputTokens: 1000, outputTokens: 500, cents: 400 },
    });

    expect(hb.stop).toBe(false);
    expect(hb.capRemainingCents).toBe(600);
    expect(hb.run.tokens).toBe(1500);
    expect(hb.run.cents).toBe(400);
    expect(hb.run.progress).toEqual({ step: 'writing' });

    const done = await svc.completeWorkerRun({ orgId: ORG, id: run.id, workerId: 'laptop-1', result: { prs: 2 } });

    expect(done.status).toBe('completed');
    expect(done.result).toEqual({ prs: 2 });
  });

  it('records what sort of run it was, which model did it, and the worker\'s summary (migration 0092)', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'board', kind: 'board', model: 'claude-fable-5-1' });

    expect(run.kind).toBe('board');
    expect(run.model).toBe('claude-fable-5-1');

    const plain = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'writer' });

    expect(plain.kind).toBe('worker');
    expect(plain.model).toBeNull();

    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    // The model that actually reported usage wins over the create-time guess.
    const hb = await svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', usage: { model: 'claude-opus-5', inputTokens: 10, outputTokens: 5, cents: 3 } });

    expect(hb.run.model).toBe('claude-opus-5');

    const done = await svc.completeWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', summary: 'Closed the queue to three items.', counts: { prs_merged: 2 } });

    expect(done.summary).toBe('Closed the queue to three items.');
    expect(done.counts).toEqual({ prs_merged: 2 });

    expect(await svc.listWorkerRuns(ORG, { kind: 'board' })).toHaveLength(1);
    expect(svc.parseWorkerRunKind('red-team')).toBe('red-team');
    expect(svc.parseWorkerRunKind('referee')).toBeNull();
  });

  it('refuses a claim on a run someone else holds, and a heartbeat from a stranger', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo' });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'a' });

    await expect(svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'b' })).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    await expect(svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'b' })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('tells the worker to stop when the cap is spent or a human cancels, and records cancelled', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo', capCents: 100 });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    const overCap = await svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', usage: { model: 'm', cents: 150 } });

    expect(overCap.stop).toBe(true);
    expect(overCap.capRemainingCents).toBe(0);

    const run2 = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo' });
    await svc.claimWorkerRun({ orgId: ORG, id: run2.id, workerId: 'w' });
    const asked = await svc.cancelWorkerRun(ORG, run2.id);

    expect(asked.stopRequested).toBe(true);
    expect(asked.status).toBe('running');

    const hb = await svc.heartbeatWorkerRun({ orgId: ORG, id: run2.id, workerId: 'w' });

    expect(hb.stop).toBe(true);

    const ended = await svc.completeWorkerRun({ orgId: ORG, id: run2.id, workerId: 'w' });

    expect(ended.status).toBe('cancelled');
  });

  it('reaps a run whose lease lapsed, and lets a worker re-claim it with attempt+1', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo', leaseSeconds: 30 });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w1' });
    const future = new Date(Date.now() + 60_000);

    expect(await svc.reapLostWorkerRuns(future)).toBe(1);

    const lost = await svc.getWorkerRun(ORG, run.id);

    expect(lost!.status).toBe('lost');
    expect(lost!.error).toMatch(/lease expired/);

    const { run: reclaimed } = await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w2' });

    expect(reclaimed.status).toBe('running');
    expect(reclaimed.attempt).toBe(2);
    expect(reclaimed.workerId).toBe('w2');
  });

  it('scopes everything by org', async () => {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo' });

    expect(await svc.getWorkerRun('other_org', run.id)).toBeNull();
    await expect(svc.claimWorkerRun({ orgId: 'other_org', id: run.id, workerId: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await svc.listWorkerRuns('other_org')).toEqual([]);
    expect((await svc.listWorkerRuns(ORG)).map(r => r.id)).toEqual([run.id]);
  });
});

// A run queued FOR A RECORD writes what it cost onto that record when it
// ends, and the rollups the org's object types declare follow. The record is
// the durable thing a person reads; the run is the lease underneath it.
describe('WorkerRunService — what a run cost lands on the record it ran for', () => {
  const typeIds: Record<string, number> = {};
  let dir: string;
  let prevPath: string | undefined;

  async function seedObject(type: string, title: string, metadata: Record<string, unknown>): Promise<number> {
    const [row] = await db.insert(businessObjectSchema).values({ orgId: ORG, typeId: typeIds[type]!, title, metadata }).returning({ id: businessObjectSchema.id });
    return row!.id;
  }

  async function metaOf(id: number): Promise<Record<string, unknown>> {
    const [row] = await db.select({ metadata: businessObjectSchema.metadata }).from(businessObjectSchema).where(eq(businessObjectSchema.id, id));
    return row!.metadata ?? {};
  }

  async function runFor(jobId: number, cents: number, opts: { capCents?: number; end?: 'complete' | 'fail' } = {}): Promise<void> {
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', capCents: opts.capCents, input: { message: 'do it', record: { type: 'job', id: jobId } } });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    await svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', usage: { model: 'm', inputTokens: 10, outputTokens: 5, cents } });
    if (opts.end === 'fail') {
      await svc.failWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', error: 'checks failed' });
    } else {
      await svc.completeWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', result: { pr_url: 'https://example.test/pr/1' } });
    }
  }

  beforeEach(async () => {
    prevPath = process.env.WORKSPACE_PATH;
    // The declarations come from the mounted workspace's own type files: an
    // engagement sums its jobs through the job's engagementId, an invoice
    // through its own jobIds list.
    dir = mkdtempSync(join(tmpdir(), 'worker-run-cost-'));
    writeFileSync(join(dir, 'workspace.yaml'), 'version: 1\norgId: t\nname: t\n');
    const sums = (from: string) => ['estimateCents', 'actualCents', 'varianceCents'].map(f => `  - {field: ${f}, from: ${from}, sum: ${f}}`).join('\n');
    mkdirSync(join(dir, 'objects', 'engagement'), { recursive: true });
    writeFileSync(join(dir, 'objects', 'engagement', 'type.yaml'), `slug: engagement\nlabel: Engagement\nrollups:\n${sums('{type: job, by: engagementId}')}\n  - {field: jobCount, from: {type: job, by: engagementId}}\n`);
    mkdirSync(join(dir, 'objects', 'invoice'), { recursive: true });
    writeFileSync(join(dir, 'objects', 'invoice', 'type.yaml'), `slug: invoice\nlabel: Invoice\nrollups:\n${sums('{type: job, ids: jobIds}')}\n`);
    process.env.WORKSPACE_PATH = dir;
    await db.delete(businessObjectSchema);
    await db.delete(businessObjectTypeSchema);
    for (const slug of ['engagement', 'job', 'invoice']) {
      const [row] = await db.insert(businessObjectTypeSchema).values({ orgId: ORG, slug, label: slug }).returning({ id: businessObjectTypeSchema.id });
      typeIds[slug] = row!.id;
    }
  });

  afterEach(() => {
    if (prevPath === undefined) {
      delete process.env.WORKSPACE_PATH;
    } else {
      process.env.WORKSPACE_PATH = prevPath;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes actual, keeps the estimate, computes the variance, and rolls up onto the engagement and the invoice', async () => {
    const engagement = await seedObject('engagement', 'Search is slow', { kind: 'bug', tags: ['search'] });
    const job = await seedObject('job', 'Index the table', { engagementId: engagement, estimateCents: 500 });
    const sibling = await seedObject('job', 'Warm the cache', { engagementId: engagement, estimateCents: 300, actualCents: 100, varianceCents: -200 });
    const invoice = await seedObject('invoice', 'INV 2026-09', { jobIds: [job, sibling] });

    await runFor(job, 420);

    const jobMeta = await metaOf(job);

    expect(jobMeta).toMatchObject({ engagementId: engagement, estimateCents: 500, actualCents: 420, varianceCents: -80 });
    expect(typeof jobMeta.costUpdatedAt).toBe('string');
    // The engagement is the sum over both jobs; the invoice too, through jobIds.
    expect(await metaOf(engagement)).toMatchObject({ kind: 'bug', tags: ['search'], estimateCents: 800, actualCents: 520, varianceCents: -280, jobCount: 2 });
    expect(await metaOf(invoice)).toMatchObject({ jobIds: [job, sibling], estimateCents: 800, actualCents: 520, varianceCents: -280 });
  });

  it('the worker\'s final account is the run\'s cost, when the same usage rode on two heartbeats (run 2, 2026-10-01)', async () => {
    const engagement = await seedObject('engagement', 'View count', {});
    const job = await seedObject('job', 'Count views', { engagementId: engagement });
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: { message: 'do it', record: { type: 'job', id: job } } });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    // Two heartbeats in flight carried the same final usage: the sum reads double.
    for (let i = 0; i < 2; i++) {
      await svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', usage: { model: 'm', inputTokens: 10, outputTokens: 5, cents: 352 } });
    }

    const done = await svc.completeWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', result: { pr_url: 'https://example.test/pr/2', token_usage: { model: 'm', cost_usd: 3.52 } } });

    expect(done.cents).toBe(352);
    expect(await metaOf(job)).toMatchObject({ actualCents: 352 });
  });

  it('a failed run\'s kept cost_usd is its cost; with no final account the heartbeats\' sum stands', async () => {
    const job = await seedObject('job', 't', {});
    const run = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: { message: 'do it', record: { type: 'job', id: job } } });
    await svc.claimWorkerRun({ orgId: ORG, id: run.id, workerId: 'w' });
    await svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', usage: { model: 'm', inputTokens: 10, outputTokens: 5, cents: 90 } });
    await svc.heartbeatWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', usage: { model: 'm', inputTokens: 10, outputTokens: 5, cents: 90 } });

    expect((await svc.failWorkerRun({ orgId: ORG, id: run.id, workerId: 'w', error: 'checks failed', result: { cost_usd: 0.9 } })).cents).toBe(90);

    const plain = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'site-engineer', input: { message: 'do it', record: { type: 'job', id: job } } });
    await svc.claimWorkerRun({ orgId: ORG, id: plain.id, workerId: 'w' });
    await svc.heartbeatWorkerRun({ orgId: ORG, id: plain.id, workerId: 'w', usage: { model: 'm', inputTokens: 10, outputTokens: 5, cents: 40 } });

    expect((await svc.completeWorkerRun({ orgId: ORG, id: plain.id, workerId: 'w', result: { pr_url: 'x' } })).cents).toBe(40);
  });

  it('charges every attempt once — a failed run counts, a second run adds, and the figure is a sum over rows', async () => {
    const engagement = await seedObject('engagement', 'r', {});
    const job = await seedObject('job', 't', { engagementId: engagement });

    await runFor(job, 150, { end: 'fail', capCents: 1000 });

    // No estimate on the job: the cap stands in, and says so by being there.
    expect(await metaOf(job)).toMatchObject({ actualCents: 150, estimateCents: 1000, varianceCents: -850 });

    await runFor(job, 200);

    expect(await metaOf(job)).toMatchObject({ actualCents: 350, estimateCents: 1000, varianceCents: -650 });
    expect(await metaOf(engagement)).toMatchObject({ actualCents: 350, estimateCents: 1000, jobCount: 1 });
  });

  it('a run with no record, or a record that is not there, lands on nothing and still completes', async () => {
    const task = await seedObject('job', 't', {});
    const plain = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo', input: { message: 'go' } });
    await svc.claimWorkerRun({ orgId: ORG, id: plain.id, workerId: 'w' });
    await svc.heartbeatWorkerRun({ orgId: ORG, id: plain.id, workerId: 'w', usage: { model: 'm', cents: 50 } });

    expect((await svc.completeWorkerRun({ orgId: ORG, id: plain.id, workerId: 'w' })).status).toBe('completed');
    expect(await metaOf(task)).toEqual({});

    const ghost = await svc.createWorkerRun({ orgId: ORG, agentSlug: 'ceo', input: { record: { type: 'job', id: 999_999 } } });
    await svc.claimWorkerRun({ orgId: ORG, id: ghost.id, workerId: 'w' });

    expect((await svc.completeWorkerRun({ orgId: ORG, id: ghost.id, workerId: 'w' })).status).toBe('completed');
    expect(svc.runRecord({ input: { record: { type: 'job', id: '12' } } })).toEqual({ type: 'job', id: 12 });
    expect(svc.runRecord({ input: { record: { type: '', id: 12 } } })).toBeNull();
    expect(svc.runRecord({ input: { task: { task_id: 9 } } })).toBeNull();
  });
});
