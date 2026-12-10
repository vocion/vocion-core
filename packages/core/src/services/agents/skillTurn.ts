/**
 * Scoped skill-turn executor — run ONE workspace skill in a single
 * tool-enabled model turn, with structured output and no mission scaffolding.
 *
 * A mission pass spends turns on ceremony that carries no judgment (read the
 * skill file, claim, save, update notes, report); this executor keeps the one
 * turn that matters. The skill and its attached playbooks are composed
 * straight into the prompt (the caller pre-fetches the common-case context so
 * no lookup is needed), the model keeps a small read-only tool belt for
 * lookups it chooses, and the answer comes back as a caller-typed structured
 * object the SERVER acts on — the turn itself can write nothing.
 *
 * Generic on purpose: Regenerate is caller #1; any future "quick action" that
 * needs one skill's judgment without a whole agent pass is caller #2. Which
 * skill answers for which job is the caller's configuration (for Regenerate,
 * the workspace's `defaults.regenerateSkills` mapping) — core never hardcodes
 * a workspace slug.
 */

import type { z } from 'zod';
import { HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { cleanUsageDetails, traceFor } from '@/libs/Langfuse';
import { FEATURES } from '@/libs/Langfuse/features';
import { buildChatModelForOrg } from '@/libs/llm';
import { usageMetadataOf } from '@/libs/llm/usage';
import { logger } from '@/libs/Logger';
import { agentSchema } from '@/models/Schema';
import { budgetRefusalMessage } from '@/services/agents/budgetStop';
import { runtimeContextForAgent } from '@/services/agents/runtimeContext';
import { buildDomainTools } from '@/services/agents/tools/registry';
import { chargeModelCall } from '@/services/budget/chargeModelCall';
import { preflightCheck } from '@/services/BudgetService';
import { mountSkills } from '@/services/playbooks/mount';
import { stripAnswerFences } from './answerFences';

/**
 * Why a skill turn refused or gave up, for a caller that answers differently
 * per cause (the HTTP route: 404 for a missing skill or agent, 402 for a spent
 * budget, 422 for an answer that never validated, 504 for a model call cut
 * off at `timeoutMs`). The message stays the human sentence.
 */
export type SkillTurnFailure
  = | 'agent_not_found'
    | 'no_agent_mounts_skill'
    | 'skill_not_applied'
    | 'output_schema_invalid'
    | 'budget_exceeded'
    | 'tools_unsupported'
    | 'answer_invalid'
    | 'no_convergence'
    | 'timed_out';

export class SkillTurnError extends Error {
  /** Absent only on an error built outside this module. */
  readonly reason?: SkillTurnFailure;
  constructor(message: string, reason?: SkillTurnFailure, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SkillTurnError';
    this.reason = reason;
  }
}

export type SkillTurnOptions<T> = {
  orgId: string;
  /** The ONE workspace skill this turn runs — mounted with its attached playbooks. */
  skillSlug: string;
  /** The per-run order: what to do right now. Context blocks ride separately. */
  task: string;
  /**
   * Pre-fetched context, composed into the turn so the common case needs no
   * lookup at all — the tool belt exists for what the caller could not know
   * to fetch.
   */
  context?: Array<{ title: string; body: string }>;
  /**
   * The shape the turn must answer with; the caller saves it server-side.
   * A function is called once, after the agent and the skill are found and
   * before the budget check, for a caller whose schema is costly to build and
   * should not be built for a turn that cannot run (the HTTP route compiles
   * the caller's JSON Schema there). Whatever it throws, the turn throws.
   */
  outputSchema: z.ZodType<T> | (() => z.ZodType<T>);
  /** Plain-language description of the output fields, shown with the JSON-only rule. */
  outputInstruction: string;
  /**
   * Read-only tool names the turn may call (resolved against the agent tool
   * registry, so grants and sources still gate them). Empty/omitted = no tools.
   */
  toolAllowlist?: string[];
  /**
   * Whose tool belt the turn borrows (connector sources, grants, search
   * config). Defaults to the agent that mounts the skill — the skill's
   * consumer lends its belt.
   */
  agentSlug?: string;
  /** Lookup budget. The default matches the plan: 3 calls / 60s. */
  maxToolCalls?: number;
  /**
   * How many corrective retries a failed answer gets before the turn throws.
   * Default: as many as the model-turn budget allows, which is right for a
   * malformed-JSON answer the model will fix on sight.
   *
   * A caller whose schema encodes JUDGEMENT rather than shape — an outbound
   * voice gate, say — should set this to 1: a model that writes the banned
   * phrase again after being told the phrase and the reason is not going to
   * find it on the fourth attempt, and burning the budget to fail anyway is
   * just a slower failure. Failing loudly is the point; a draft that still
   * carries a banned phrase must never reach a review queue.
   */
  maxAnswerRetries?: number;
  timeoutMs?: number;
  userId?: string;
  /**
   * Refuse the turn before its first model call when the agent's, the skill
   * turn feature's or the workspace's hard budget cap is spent — the check
   * every agent turn makes. Off by default: the in-app callers predate it and
   * keep their behaviour; a caller from outside the app turns it on.
   */
  refuseOverBudget?: boolean;
  /**
   * Throw a model call cut off at `timeoutMs` as a `SkillTurnError` with
   * reason `timed_out` (the provider's own abort error as its `cause`), so a
   * caller tells a timeout by what happened rather than by the clock. Off by
   * default: the in-app callers keep the provider's error they always got.
   */
  reportTimeout?: boolean;
  /**
   * Cut the text saying why an answer did not validate to
   * {@link MAX_ANSWER_ERROR_CHARS} characters, in the log, the corrective
   * retry and the thrown error. Off by default: an in-app caller's schema is
   * its own code, and a voice gate relies on every problem reaching the
   * retry. A caller whose schema comes from outside the app turns it on.
   */
  capAnswerError?: boolean;
};

export type SkillTurnResult<T> = {
  output: T;
  toolCalls: number;
  durationMs: number;
};

/** The longest an answer's validation failure is told, with `capAnswerError`: to the log, the model's retry and the caller. */
export const MAX_ANSWER_ERROR_CHARS = 1000;

/**
 * A validation failure the MODEL can act on.
 *
 * `ZodError.message` is the issues array JSON-stringified, which buries a
 * hand-written message — the voice gate's `"Curious about" is banned — …` —
 * under escaped quotes and path objects. The corrective retry is the one
 * place that text has to be readable, so the issues are flattened to
 * `path: message` lines instead. Same reasoning as `ActionService.proposeAction`.
 * @param err - Whatever the schema or JSON.parse threw.
 * @param capped - Cut the text to {@link MAX_ANSWER_ERROR_CHARS}.
 */
function describeAnswerError(err: unknown, capped: boolean): string {
  let text: string;
  if (err && typeof err === 'object' && 'issues' in err && Array.isArray((err as { issues: unknown[] }).issues)) {
    const issues = (err as { issues: Array<{ path?: Array<string | number>; message: string }> }).issues;
    text = issues
      .map(i => (i.path && i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join('; ');
  } else {
    text = err instanceof Error ? err.message : String(err);
  }
  // The text goes into a log line, the retry message and the caller's error,
  // so for a schema from outside the app its length must not grow with the
  // answer or the schema.
  return !capped || text.length <= MAX_ANSWER_ERROR_CHARS
    ? text
    : `${text.slice(0, MAX_ANSWER_ERROR_CHARS - 1)}…`;
}

const DEFAULT_MAX_TOOL_CALLS = 3;
/** How long a turn runs when the caller names no `timeoutMs`. */
export const SKILL_TURN_DEFAULT_TIMEOUT_MS = 60_000;
/** Model invocations, not tool calls: enough for the budget plus the answer and one parse retry. */
const MAX_MODEL_TURNS = 6;

/**
 * The message content as plain text, whichever shape the provider returned.
 * @param content
 */
function contentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map(c => (c as { text?: string }).text ?? '').join('');
  }
  return '';
}

/**
 * One model call under the turn's signal. When the call fails because that
 * signal fired — aborted or timed out, whatever error the provider throws for
 * it — and the caller asked for timeouts to be reported, the failure is a
 * `timed_out` {@link SkillTurnError}. Any other failure is thrown as it came.
 * @param model - The turn's model.
 * @param model.invoke - Its call.
 * @param messages - The conversation so far.
 * @param signal - The turn's `timeoutMs` signal.
 * @param timedOut - The timeout's sentence, or null to throw the provider's error unchanged.
 */
async function invokeWithin<R>(
  model: { invoke: (messages: never, options: { signal: AbortSignal }) => Promise<R> },
  messages: unknown[],
  signal: AbortSignal,
  timedOut: (() => string) | null,
): Promise<R> {
  try {
    return await model.invoke(messages as never, { signal });
  } catch (error) {
    if (timedOut && signal.aborted) {
      throw new SkillTurnError(timedOut(), 'timed_out', { cause: error });
    }
    throw error;
  }
}

/**
 * Run one skill as a single scoped turn and return its structured output.
 * @param opts
 */
export async function runSkillTurn<T>(opts: SkillTurnOptions<T>): Promise<SkillTurnResult<T>> {
  const started = Date.now();
  const maxToolCalls = opts.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const timeoutMs = opts.timeoutMs ?? SKILL_TURN_DEFAULT_TIMEOUT_MS;

  // Whose belt: the named agent, or the agent that mounts the skill. The
  // belt only widens what the READ tools may reach; the turn writes nothing.
  const agentWhere = opts.agentSlug
    ? and(eq(agentSchema.orgId, opts.orgId), eq(agentSchema.slug, opts.agentSlug))
    : and(eq(agentSchema.orgId, opts.orgId), sql`${agentSchema.skillSlugs} @> ${JSON.stringify([opts.skillSlug])}::jsonb`);
  const [agent] = await db.select().from(agentSchema).where(agentWhere).orderBy(agentSchema.id).limit(1);
  if (!agent) {
    throw opts.agentSlug
      ? new SkillTurnError(`no agent "${opts.agentSlug}" in this workspace to lend the turn its tool belt`, 'agent_not_found')
      : new SkillTurnError(`no agent mounts skill "${opts.skillSlug}", so the turn has no tool belt to borrow`, 'no_agent_mounts_skill');
  }

  // The skill and its attached playbooks, from the same mounting machinery
  // the agent loop uses — one document on disk, every consumer.
  const mounted = await mountSkills({ orgId: opts.orgId, skillSlugs: [opts.skillSlug], playbookSlugs: [] });
  const entry = mounted[`/skills/${opts.skillSlug}/SKILL.md`];
  if (!entry) {
    throw new SkillTurnError(`skill "${opts.skillSlug}" is not applied to this workspace (no mounted SKILL.md)`, 'skill_not_applied');
  }
  const outputSchema = typeof opts.outputSchema === 'function' ? opts.outputSchema() : opts.outputSchema;
  if (opts.refuseOverBudget) {
    const budget = await preflightCheck({ orgId: opts.orgId, agentSlug: agent.slug, feature: FEATURES.SKILL_TURN });
    if (!budget.ok) {
      throw new SkillTurnError(budgetRefusalMessage(budget), 'budget_exceeded');
    }
  }
  const supporting = Object.entries(mounted)
    .filter(([path]) => path !== `/skills/${opts.skillSlug}/SKILL.md`)
    .map(([path, body]) => `--- ${path} ---\n${body}`);

  // The agent's whole belt, from the one builder every loop uses — a REST
  // source's reads and the typed filing tools included, so an allowlist that
  // names one finds it.
  const ctx = await runtimeContextForAgent(opts.orgId, agent, { userId: opts.userId });

  // Allowlist by name against the registry, so grant/source gating still
  // applies — a name the gates withheld simply is not there to call.
  const allow = new Set(opts.toolAllowlist ?? []);
  const exclude = new Set(ctx.harnessConfig.excludeTools ?? []);
  const tools = allow.size > 0
    ? buildDomainTools(ctx).filter(t => allow.has(t.name) && !exclude.has(t.name))
    : [];

  const base = await buildChatModelForOrg('skillTurn', opts.orgId, { temperature: 0.3, streaming: false, maxTokens: 8000 });
  if (tools.length > 0 && !base.bindTools) {
    throw new SkillTurnError('the skillTurn model does not support tool binding', 'tools_unsupported');
  }
  const model = tools.length > 0 ? base.bindTools!(tools) : base;

  const system = [
    'You are executing ONE skill in a single scoped turn. The skill document below is your procedure; its attached playbooks carry the depth. Follow them exactly.',
    `--- /skills/${opts.skillSlug}/SKILL.md ---\n${entry}`,
    ...supporting,
    tools.length > 0
      ? `You may call the available read-only tools when the task needs something your context lacks, up to ${maxToolCalls} calls in total. Prefer answering from the context you were given.`
      : 'You have no tools this turn: answer from the context you were given.',
    `When you answer, output ONLY a JSON object, no prose and no code fences. ${opts.outputInstruction}`,
  ].join('\n\n');

  const contextBlocks = (opts.context ?? []).map(c => `## ${c.title}\n\n${c.body}`).join('\n\n');
  // The JSON-only rule rides at the END of the request too: with a long
  // composed context, a rule stated only in the system prompt loses to
  // recency and the model prefaces its JSON with prose — observed locally,
  // costing a corrective retry (~6s of the 20s budget).
  const jsonReminder = 'Answer with ONLY the JSON object. No preamble, no prose, no code fences.';
  const user = contextBlocks
    ? `${contextBlocks}\n\n## Task\n\n${opts.task}\n\n${jsonReminder}`
    : `${opts.task}\n\n${jsonReminder}`;

  const trace = traceFor({
    feature: FEATURES.SKILL_TURN,
    slug: opts.skillSlug,
    orgId: opts.orgId,
    userId: opts.userId ?? 'system',
    input: { skill: opts.skillSlug, agent: agent.slug, tools: tools.map(t => t.name) },
  });

  const signal = AbortSignal.timeout(timeoutMs);
  const messages: Array<SystemMessage | HumanMessage | ToolMessage | Awaited<ReturnType<typeof model.invoke>>> = [
    new SystemMessage(system),
    new HumanMessage(user),
  ];
  let toolCallsUsed = 0;
  let answerAttempts = 0;
  const maxAnswerAttempts = (opts.maxAnswerRetries ?? Number.POSITIVE_INFINITY) + 1;
  let lastAnswerError: string | null = null;

  for (let turn = 0; turn < MAX_MODEL_TURNS; turn++) {
    const generation = trace.generation({ name: `skill-turn-${turn}`, model: 'skillTurn', input: turn === 0 ? user : undefined });
    const res = await invokeWithin(model, messages, signal, opts.reportTimeout === true
      ? () => `skill turn for "${opts.skillSlug}" did not finish within ${timeoutMs} ms`
      : null);
    const raw = contentText(res.content);
    const usage = usageMetadataOf(res);
    generation.end({
      output: raw || `(tool calls: ${(res.tool_calls ?? []).map(c => c.name).join(', ')})`,
      usageDetails: usage ? cleanUsageDetails({ input: usage.input_tokens, output: usage.output_tokens }) : undefined,
    });
    // Every turn of the loop, not just the last: a skill turn that spends ten
    // model calls on tool calls costs ten calls' worth.
    await chargeModelCall({
      orgId: opts.orgId,
      agentSlug: agent.slug,
      feature: FEATURES.SKILL_TURN,
      role: 'skillTurn',
      response: res,
    });

    const calls = res.tool_calls ?? [];
    if (calls.length > 0) {
      messages.push(res);
      for (const call of calls) {
        if (toolCallsUsed >= maxToolCalls) {
          messages.push(new ToolMessage({
            content: 'Tool budget exhausted. Answer now with the JSON output, from what you already have.',
            tool_call_id: call.id ?? `call-${toolCallsUsed}`,
          }));
          continue;
        }
        toolCallsUsed += 1;
        const toolObj = tools.find(t => t.name === call.name);
        let output: string;
        if (!toolObj) {
          output = `Tool error: ${call.name} is not available this turn.`;
        } else {
          try {
            const out = await toolObj.invoke(call.args as never);
            output = typeof out === 'string' ? out : JSON.stringify(out);
          } catch (err) {
            // The model should see the failure and recover, same contract as
            // the agent loop's tool endpoint.
            output = `Tool error: ${(err as Error).message ?? 'unknown'}`;
          }
        }
        messages.push(new ToolMessage({ content: output, tool_call_id: call.id ?? `call-${toolCallsUsed}` }));
      }
      continue;
    }

    // The answer: JSON only, fences tolerated, validated by the caller's
    // schema. One corrective retry — a malformed answer is told exactly what
    // failed; a second failure is the caller's error to handle.
    const stripped = stripAnswerFences(raw);
    try {
      const output = outputSchema.parse(JSON.parse(stripped));
      trace.update({ output: { toolCallsUsed, durationMs: Date.now() - started } });
      return { output, toolCalls: toolCallsUsed, durationMs: Date.now() - started };
    } catch (err) {
      answerAttempts += 1;
      lastAnswerError = describeAnswerError(err, opts.capAnswerError === true);
      logger.warn('skill turn answer failed to validate — corrective retry', {
        skillSlug: opts.skillSlug,
        orgId: opts.orgId,
        attempt: answerAttempts,
        maxAnswerAttempts: Number.isFinite(maxAnswerAttempts) ? maxAnswerAttempts : null,
        error: lastAnswerError,
      });
      if (answerAttempts >= maxAnswerAttempts) {
        throw new SkillTurnError(
          `skill turn for "${opts.skillSlug}" produced an answer that does not validate, after ${answerAttempts} attempt(s): ${lastAnswerError}`,
          'answer_invalid',
        );
      }
      messages.push(res);
      messages.push(new HumanMessage(
        `Your answer did not validate: ${lastAnswerError}. Answer again with ONLY the JSON object, no prose, no fences. ${opts.outputInstruction}`,
      ));
    }
  }

  throw new SkillTurnError(`skill turn for "${opts.skillSlug}" did not converge within ${MAX_MODEL_TURNS} model turns`, 'no_convergence');
}
