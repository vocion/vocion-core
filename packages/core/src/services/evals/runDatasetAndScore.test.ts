/**
 * Running a dataset once, scored by the grader it names.
 *
 * One grader per dataset, taken from `eval_dataset.provider`. The rules that
 * matter here are mostly about a retry: background jobs are at-least-once,
 * so this can genuinely be called twice with the same run group, and the whole
 * value of the trend line rests on the second call not looking like a second
 * measurement — no second run row, no second copy of every case.
 *
 * Also pinned: a grader this build has never heard of is refused rather than
 * silently swapped for our own judge, a grader that cannot run says so before
 * any case executes, and a dataset with nothing in it does not call a model.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/AgentService', () => ({ runAgentDeep: vi.fn() }));
vi.mock('@/libs/workspace', () => ({ getCurrentWorkspaceSha: vi.fn(async () => 'sha-1') }));
vi.mock('@/services/MemoryService', () => ({ recordEpisode: vi.fn(async () => undefined) }));

const listAvailableProviders = vi.fn();
const getProvider = vi.fn();
vi.mock('@/services/evals/providers/registry', () => ({ listAvailableProviders, getProvider }));

const { db } = await import('@/libs/DB');
const { evalCaseResultSchema, evalDatasetRemoteSchema, evalDatasetSchema, evalRunSchema, evalScoreSchema } = await import('@/models/Schema');
const { runAgentDeep } = await import('@/services/AgentService');
const { eq } = await import('drizzle-orm');
const { createRefreshRun, EvalProviderUnavailableError, runDataset, runDatasetAndScore, UnknownEvalProviderError } = await import('@/services/EvalService');
const { scoreWithProvider } = await import('@/services/evals/scoring');

const mockAgent = vi.mocked(runAgentDeep);
const ORG = 'org_run_with_providers';
const SLUG = 'refund-quality';

/**
 * A provider that scores every case the same way, and remembers what it saw.
 * @param id - The provider id it registers under.
 * @param label - What a person would call it.
 */
function fakeProvider(id: string, label = id) {
  const score = vi.fn(async (request: { transcripts: Array<{ itemIndex: number }> }) =>
    request.transcripts.map(transcript => ({
      evaluatorSlug: id === 'vocion' ? 'vocion:judge' : `${id}:check`,
      evaluatorName: `${label} judge`,
      level: 'TRACE' as const,
      value: 1,
      label: 'pass',
      explanation: 'looked fine',
      itemIndex: transcript.itemIndex,
    })));
  return { id, label, isAvailable: vi.fn(async () => ({ available: true, reason: '' })), score };
}

async function seedDataset(items: Array<{ input: string }>, provider = 'vocion', passThreshold: number | null = null, endUserCards = false) {
  await db.delete(evalDatasetSchema);
  await db.insert(evalDatasetSchema).values({
    orgId: ORG,
    slug: SLUG,
    name: 'Refund quality',
    agentSlug: 'support-agent',
    provider,
    passThreshold,
    endUserCards,
    items,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(evalScoreSchema);
  await db.delete(evalDatasetRemoteSchema);
  await db.delete(evalCaseResultSchema);
  await db.delete(evalRunSchema);
  await seedDataset([{ input: 'one' }, { input: 'two' }]);
  mockAgent.mockResolvedValue({
    response: 'here you go',
    toolCalls: [{ tool: 'issue_refund', input: {}, output: 'ok' }],
    traceId: 'trace-1',
    usage: { inputTokens: 10, outputTokens: 5, cents: 0.1, turns: 2 },
  } as never);
});

describe('runDatasetAndScore', () => {
  it('records one run, scored by the grader the dataset names', async () => {
    getProvider.mockReturnValue(fakeProvider('vocion'));

    const result = await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG, runGroupId: 'group-1' });

    expect(result.run.providerId).toBe('vocion');

    const runs = await db.select().from(evalRunSchema);

    expect(runs).toHaveLength(1);
    expect(runs[0]!.runGroupId).toBe('group-1');
  });

  it('scores with the dataset\'s grader, not with whatever else is available', async () => {
    await seedDataset([{ input: 'one' }, { input: 'two' }], 'agentcore');
    getProvider.mockImplementation((id: string) => fakeProvider(id, id === 'agentcore' ? 'AgentCore' : id));

    const result = await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    // The whole point of one grader per dataset: nothing else gets to file a
    // score against these cases.
    expect(result.run.providerId).toBe('agentcore');
    expect(getProvider).toHaveBeenCalledWith('agentcore');

    const runs = await db.select().from(evalRunSchema);

    expect(runs.map(run => run.provider)).toEqual(['agentcore']);
  });

  it('does not double the runs or the cases when the activity is retried', async () => {
    getProvider.mockReturnValue(fakeProvider('vocion'));

    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG, runGroupId: 'group-retry' });
    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG, runGroupId: 'group-retry' });

    const runs = await db.select().from(evalRunSchema);

    expect(runs).toHaveLength(1);

    // Two cases, not four: the retry replaces the dead attempt's rows.
    const cases = await db.select().from(evalCaseResultSchema).where(eq(evalCaseResultSchema.runId, runs[0]!.id));

    expect(cases).toHaveLength(2);
    expect(cases.map(row => row.itemIndex).sort()).toEqual([0, 1]);
  });

  it('records the run as failed when its grader throws, rather than losing it', async () => {
    const broken = fakeProvider('agentcore', 'AgentCore');
    broken.score.mockRejectedValue(new Error('AWS is down'));
    await seedDataset([{ input: 'one' }, { input: 'two' }], 'agentcore');
    getProvider.mockReturnValue(broken);

    const result = await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG, runGroupId: 'group-broken' });

    expect(result.run.error).toContain('AWS is down');

    const runs = await db.select().from(evalRunSchema);

    // The transcripts really were produced, so the run exists and says what
    // went wrong instead of vanishing.
    expect(runs[0]!.status).toBe('failed');
    expect(await db.select().from(evalCaseResultSchema)).toHaveLength(2);
  });

  it('refuses a grader nobody has heard of rather than quietly using another', async () => {
    await seedDataset([{ input: 'one' }], 'azure-foundry');
    getProvider.mockReturnValue(undefined);

    await expect(runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG }))
      .rejects
      .toBeInstanceOf(UnknownEvalProviderError);
  });

  it('stops before running a single case when the grader cannot run', async () => {
    const unavailable = fakeProvider('agentcore', 'AgentCore');
    unavailable.isAvailable.mockResolvedValue({ available: false, reason: 'no AWS credential is connected' });
    await seedDataset([{ input: 'one' }, { input: 'two' }], 'agentcore');
    getProvider.mockReturnValue(unavailable);

    await expect(runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG }))
      .rejects
      .toBeInstanceOf(EvalProviderUnavailableError);

    // Nobody pays for a run that could never have been scored.
    expect(mockAgent).not.toHaveBeenCalled();
    expect(await db.select().from(evalRunSchema)).toHaveLength(0);
  });

  it('puts the cases in the grader\'s account before running a single one', async () => {
    const provider = fakeProvider('agentcore', 'AgentCore');
    const order: string[] = [];
    const publishDataset = vi.fn(async () => {
      order.push('publish');
      return { remoteId: 'ds-7', remoteVersion: '2', status: 'ACTIVE' };
    });
    mockAgent.mockImplementation(async () => {
      order.push('agent');
      return { response: 'ok', toolCalls: [], traceId: 't', usage: {} } as never;
    });
    await seedDataset([{ input: 'one' }], 'agentcore');
    getProvider.mockReturnValue({ ...provider, publishDataset });

    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    // A grader that rejects the cases should say so before anyone pays for a
    // model call, so publishing cannot come after the run.
    expect(order[0]).toBe('publish');

    const [remote] = await db.select().from(evalDatasetRemoteSchema);

    expect(remote?.remoteId).toBe('ds-7');
    expect(remote?.remoteVersion).toBe('2');
  });

  it('still measures the dataset when the grader would not take the cases', async () => {
    const provider = fakeProvider('agentcore', 'AgentCore');
    await seedDataset([{ input: 'one' }], 'agentcore');
    getProvider.mockReturnValue({
      ...provider,
      publishDataset: vi.fn(async () => {
        throw new Error('AWS refused the dataset');
      }),
    });

    const result = await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    // Scoring carries its own ground truth, so an unsynced mirror is a sync
    // problem. Losing the measurement as well would be the real cost.
    expect(result.run.error).toBeNull();
    expect(await db.select().from(evalCaseResultSchema)).toHaveLength(1);

    const [run] = await db.select().from(evalRunSchema);

    expect(run?.status).toBe('succeeded');

    const [remote] = await db.select().from(evalDatasetRemoteSchema);

    expect(remote?.syncError).toContain('AWS refused the dataset');
  });

  it('records why a grader refused the run, not just that it failed', async () => {
    const provider = fakeProvider('agentcore', 'AgentCore');
    await seedDataset([{ input: 'one' }], 'agentcore');
    getProvider.mockReturnValue({
      ...provider,
      score: vi.fn(async () => {
        throw new Error('The security token included in the request is invalid');
      }),
    });

    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    const [run] = await db.select().from(evalRunSchema);

    // "failed" on its own does not say whether to fix a credential or a case,
    // and whoever pressed the button reads this page, not the server logs.
    expect(run?.status).toBe('failed');
    expect(run?.errorMessage).toContain('security token');
  });

  it('runs no agent at all for a dataset with no cases', async () => {
    await seedDataset([]);
    getProvider.mockReturnValue(fakeProvider('vocion'));

    const result = await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    expect(mockAgent).not.toHaveBeenCalled();
    expect(result.run.scoreCount).toBe(0);
    expect(await db.select().from(evalCaseResultSchema)).toHaveLength(0);
  });

  it('mirrors the Vocion judge onto the case row', async () => {
    getProvider.mockReturnValue(fakeProvider('vocion'));

    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    // modelUpgradeTest reads these columns directly, so they have to carry the
    // Vocion judge's verdict.
    const cases = await db.select().from(evalCaseResultSchema);

    expect(cases.every(row => row.verdict === 'pass')).toBe(true);

    const scores = await db.select().from(evalScoreSchema);

    expect(new Set(scores.map(score => score.provider))).toEqual(new Set(['vocion']));
  });
});

describe('runDataset', () => {
  it('hands back the bar the dataset asked to be held to', async () => {
    // The CLI turns this into an exit code. Without it the caller would have
    // to go back to the database for a row this call already read, and the
    // dataset's bar would quietly never apply.
    await seedDataset([{ input: 'one' }], 'vocion', 0.6);
    getProvider.mockReturnValue(fakeProvider('vocion'));

    const result = await runDataset({ orgId: ORG, datasetSlug: SLUG });

    expect(result.passThreshold).toBe(0.6);
  });

  it('hands back null for a dataset that names no bar, so the runner default applies', async () => {
    await seedDataset([{ input: 'one' }], 'vocion');
    getProvider.mockReturnValue(fakeProvider('vocion'));

    const result = await runDataset({ orgId: ORG, datasetSlug: SLUG });

    expect(result.passThreshold).toBeNull();
  });

  it('runs the cases of a dataset stored with end user cards as an app\'s chat turn', async () => {
    // The stored setting has to reach the agent run. Read here and dropped,
    // every case would refuse the cards an end user taps, whatever the file says.
    await seedDataset([{ input: 'one' }], 'vocion', null, true);
    getProvider.mockReturnValue(fakeProvider('vocion'));

    await runDataset({ orgId: ORG, datasetSlug: SLUG });

    expect(mockAgent.mock.calls[0]?.[0]?.endUserCards).toBe(true);
  });

  it('keeps on the run whether its cases ran as an app\'s chat turn', async () => {
    // The dataset row is changed in place, and a run's pass rate differs with
    // the setting, so the run has to say which way its cases ran.
    await seedDataset([{ input: 'one' }], 'vocion', null, true);
    getProvider.mockReturnValue(fakeProvider('vocion'));
    await runDataset({ orgId: ORG, datasetSlug: SLUG });

    // Changed in place, as the applier does, so the first run stays.
    await db.update(evalDatasetSchema).set({ endUserCards: false });
    await runDataset({ orgId: ORG, datasetSlug: SLUG });

    const runs = await db.select({ metrics: evalRunSchema.metrics }).from(evalRunSchema).orderBy(evalRunSchema.id);

    expect(runs.map(run => run.metrics.endUserCards)).toEqual([true, false]);
  });

  it('keeps the setting on a run whose grader failed', async () => {
    const broken = fakeProvider('vocion');
    broken.score.mockRejectedValue(new Error('grader down'));
    await seedDataset([{ input: 'one' }], 'vocion', null, true);
    getProvider.mockReturnValue(broken);

    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG });

    const [run] = await db.select({ status: evalRunSchema.status, metrics: evalRunSchema.metrics }).from(evalRunSchema);

    expect(run?.status).toBe('failed');
    expect(run?.metrics.endUserCards).toBe(true);
  });

  it('says how the cases ran on a run opened at the click, when the dataset changed before they ran', async () => {
    // The refresh button opens the run first; the workflow fills it in later.
    // A dataset applied in between must not leave the click's setting on a
    // run whose cases ran the other way, even when its grader then fails.
    getProvider.mockReturnValue(fakeProvider('vocion'));
    await seedDataset([{ input: 'one' }], 'vocion', null, false);
    await createRefreshRun({ orgId: ORG, datasetSlug: SLUG, runGroupId: 'group-refresh' });
    await db.update(evalDatasetSchema).set({ endUserCards: true });
    const broken = fakeProvider('vocion');
    broken.score.mockRejectedValue(new Error('grader down'));
    getProvider.mockReturnValue(broken);

    await runDatasetAndScore({ orgId: ORG, datasetSlug: SLUG, runGroupId: 'group-refresh' });

    const runs = await db.select({ metrics: evalRunSchema.metrics }).from(evalRunSchema);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.metrics.endUserCards).toBe(true);
  });

  it('says how the cases ran on a grader\'s own run found again by its run group', async () => {
    // A grader scoring without a run handed to it opens its own row, and a
    // retry finds that row again; the retry's setting is the one that holds.
    await seedDataset([{ input: 'one' }], 'vocion', null, false);
    const [dataset] = await db.select({ id: evalDatasetSchema.id }).from(evalDatasetSchema);
    const broken = fakeProvider('vocion');
    broken.score.mockRejectedValue(new Error('grader down'));
    const options = {
      orgId: ORG,
      datasetId: dataset!.id,
      datasetSlug: SLUG,
      datasetVersion: null,
      agentSlug: 'support-agent',
      workspaceSha: null,
      model: null,
      runGroupId: 'group-provider',
      transcripts: [],
      provider: broken,
    };
    await scoreWithProvider({ ...options, endUserCards: false });

    await scoreWithProvider({ ...options, endUserCards: true });

    const runs = await db.select({ metrics: evalRunSchema.metrics }).from(evalRunSchema);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.metrics.endUserCards).toBe(true);
  });
});
