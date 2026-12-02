/**
 * What a Slack (or any medium's) thread is told when the card a person
 * approved there ran and failed. The run row keeps the outside app's own
 * words for the workspace's people; the thread gets the failure's kind line
 * whenever the run's action names a kind, because those words can carry the
 * app's account details (a token message, a subdomain, an agent's email).
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');
/** What the review said when the thread approved: the run failed with the outside app's words. */
const review = vi.hoisted(() => ({ error: '' }));
vi.mock('@/services/ReviewService', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/ReviewService')>(),
  decide: async () => ({ execution: { status: 'failed', error: review.error } }),
}));

const { db } = await import('@/libs/DB');
const { actionRunSchema } = await import('@/models/Schema');
const { registerAction } = await import('@/libs/actions/registry');
const { defaultThreadApprovalDeps, failedRunWords } = await import('./slackApproval');

const ORG = 'org_slack_failed_words';
const KIND_ACTION_ID = 'test.slack_failed_words_kind';
const PLAIN_ACTION_ID = 'test.slack_failed_words_plain';
const REFUSED = 'Northwind refused this connection (invalid_token for agent@northwind.zendesk.example)';

registerAction({
  id: KIND_ACTION_ID,
  name: 'Test ticket with a failure kind',
  description: 'A test-only action that names the kind of its refused connection.',
  inputSchema: z.object({ topic: z.string() }),
  grant: 'test_slack_failed_words',
  external: true,
  failureKind: error => (error.startsWith('Northwind refused this connection') ? 'not_authorized' : null),
  execute: async () => ({ ok: true }),
});

registerAction({
  id: PLAIN_ACTION_ID,
  name: 'Test note with no failure kind',
  description: 'A test-only action whose failures nobody has placed.',
  inputSchema: z.object({ topic: z.string() }),
  grant: 'test_slack_failed_words',
  external: false,
  execute: async () => ({ ok: true }),
});

async function seedFailedRun(actionId: string, error: string): Promise<number> {
  const [row] = await db
    .insert(actionRunSchema)
    .values({ orgId: ORG, actionId, status: 'failed', error, decidedBy: 'usr-1', invokedBy: 'agent:support-lead', input: { topic: 'refund' } })
    .returning({ id: actionRunSchema.id });
  return row!.id;
}

describe('what a thread is told about an approved card that failed', () => {
  it('tells a refused connection as its kind, never the outside app\'s own words', async () => {
    const runId = await seedFailedRun(KIND_ACTION_ID, REFUSED);

    const words = await failedRunWords(ORG, runId, REFUSED);

    expect(words).toContain('refused this workspace\'s connection');
    expect(words).not.toContain('invalid_token');
    expect(words).not.toContain('northwind.zendesk.example');
  });

  it('keeps the stored error when nobody can place the failure, so the reason is still said', async () => {
    const runId = await seedFailedRun(PLAIN_ACTION_ID, 'The record was changed by someone else.');

    expect(await failedRunWords(ORG, runId, 'The record was changed by someone else.')).toBe('The record was changed by someone else.');
  });

  it('repeats nothing for a run outside this workspace, so a refused connection\'s words never reach the thread', async () => {
    const runId = await seedFailedRun(KIND_ACTION_ID, REFUSED);

    // Another workspace's run id is not this workspace's run: nothing can
    // place the failure, so the thread says no reason rather than the words.
    expect(await failedRunWords('org_someone_else', runId, REFUSED)).toBeNull();
  });

  it('answers a thread\'s approve of a refused ticket with the kind\'s line, never the outside app\'s own words', async () => {
    const runId = await seedFailedRun(KIND_ACTION_ID, REFUSED);
    review.error = REFUSED;

    const answer = await defaultThreadApprovalDeps.decide(ORG, runId, 'approve', 'usr-1', null);

    expect(answer.ok).toBe(false);
    expect(answer.what).toContain('failed to run');
    expect(answer.what).toContain('refused this workspace\'s connection');
    expect(answer.what).not.toContain('invalid_token');
    expect(answer.what).not.toContain('northwind.zendesk.example');
  });

  it('says nothing when the run recorded no error', async () => {
    const runId = await seedFailedRun(KIND_ACTION_ID, REFUSED);

    expect(await failedRunWords(ORG, runId, null)).toBeNull();
  });
});
