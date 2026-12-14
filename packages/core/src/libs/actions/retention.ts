/**
 * What retention does to a decided action run, as plain functions
 * (`services/RunRetentionService.ts` does the writes;
 * `docs/deployment/run-retention.md` explains the rule).
 *
 * A trimmed run keeps everything that says WHAT was decided — its id, org,
 * action, dedup key, status, who decided and when, its error and its result —
 * and loses the bulk that says WHY it was proposed: the proposer's argument,
 * evidence, gate findings and the rewrite history. Its input keeps only what
 * the action declares it needs to recognise the same record again
 * (`Action.keptOnTrim`).
 *
 * The run carries a stamp saying so, because a trimmed run can no longer be
 * acted on honestly: an undo or a reopen would run on an input that is no
 * longer the one a person decided on. Both refuse a stamped run.
 */

/** Key on the proposal envelope that marks a trimmed run, holding when it was trimmed (ISO). */
export const RETENTION_TRIMMED_KEY = 'retentionTrimmedAt';

/**
 * Envelope keys that carry the proposer's argument rather than the decision.
 * The rest — confidence, agent, recommendation, auto-approval stamps, origin,
 * labels, scores, reopen records — is small and read by the metrics, so it
 * stays.
 */
const TRIMMED_PROPOSAL_KEYS = ['rationale', 'evidence', 'suggestedDecisionReason', 'matchedRules', 'gates'] as const;

/**
 * When the run was trimmed, or null when it was not.
 * @param proposal - The run's stored proposal envelope.
 */
export function retentionTrimmedAt(proposal: Record<string, unknown> | null | undefined): string | null {
  const at = proposal?.[RETENTION_TRIMMED_KEY];
  return typeof at === 'string' && at !== '' ? at : null;
}

/**
 * The envelope a trimmed run stores: the argument keys gone, the stamp added.
 * @param proposal - The stored envelope, null when the run had none.
 * @param at - When it was trimmed.
 */
export function trimmedProposal(proposal: Record<string, unknown> | null | undefined, at: Date): Record<string, unknown> {
  const kept = Object.fromEntries(
    Object.entries(proposal ?? {}).filter(([key]) => !(TRIMMED_PROPOSAL_KEYS as readonly string[]).includes(key)),
  );
  return { ...kept, [RETENTION_TRIMMED_KEY]: at.toISOString() };
}

/**
 * The refusal an undo or a reopen gives a trimmed run.
 * @param runId - For the message.
 * @param trimmedAt - When it was trimmed.
 * @param what - `undone` or `reopened`.
 */
export function trimmedRunRefusal(runId: number, trimmedAt: string, what: 'undone' | 'reopened'): string {
  return `action_run ${runId} cannot be ${what}: its details were removed by the retention period on ${trimmedAt.slice(0, 10)}`;
}
