/**
 * A skill turn asked for over HTTP (`POST /api/v1/skill-turns`): the body read
 * into {@link runSkillTurn}'s options, and its failures sorted into the
 * answers a caller can act on.
 *
 * No database read and no model call here, so the limits and the error
 * mapping are unit-tested on their own and the route stays a thin caller.
 *
 * The caller states the answer's shape as JSON Schema, because a client in
 * another language cannot hand over a zod type. Every answer is checked
 * against that schema itself by a JSON Schema validator
 * (`jsonSchemaSupport.ts`). A schema outside the bounded subset
 * (`outputSchemaSubset.ts`), with a keyword the validator would not check, or
 * that is not valid JSON Schema, is the caller's error (400), never a turn
 * that runs and then validates against something less.
 */

import type { SkillTurnOptions } from './skillTurn';
import { z } from 'zod';
import { compileOutputSchema } from './jsonSchemaSupport';
import { checkOutputSchemaShape } from './outputSchemaSubset';
import { SkillTurnError } from './skillTurn';

/** The bounds a request is held to. */
const SKILL_TURN_LIMITS = {
  taskChars: 8000,
  contextBodyChars: 120_000,
  contextBlocks: 20,
  contextTitleChars: 200,
  outputSchemaChars: 20_000,
  outputInstructionChars: 4000,
  maxAnswerRetries: 3,
  minTimeoutMs: 1000,
  maxTimeoutMs: 120_000,
} as const;

/** What the route hands the turn, less the org (the caller's) and the belt (always empty). */
export type SkillTurnRequest = Pick<
  SkillTurnOptions<unknown>,
  'skillSlug' | 'agentSlug' | 'task' | 'context' | 'outputSchema' | 'outputInstruction' | 'maxAnswerRetries' | 'timeoutMs'
>;

/**
 * A required string with something in it besides whitespace.
 * @param max - The longest it may be.
 */
function nonBlank(max: number = Number.MAX_SAFE_INTEGER) {
  return z.string().max(max).refine(value => value.trim().length > 0, 'must not be blank');
}

const bodySchema = z.object({
  skillSlug: nonBlank(),
  agentSlug: nonBlank().nullish(),
  task: nonBlank(SKILL_TURN_LIMITS.taskChars),
  context: z.array(z.object({ title: z.string().max(SKILL_TURN_LIMITS.contextTitleChars), body: z.string() }))
    .max(SKILL_TURN_LIMITS.contextBlocks)
    .refine(
      blocks => blocks.reduce((sum, block) => sum + block.body.length, 0) <= SKILL_TURN_LIMITS.contextBodyChars,
      `the context bodies together must be at most ${SKILL_TURN_LIMITS.contextBodyChars} characters`,
    )
    .nullish(),
  outputSchema: z.record(z.string(), z.unknown())
    .superRefine((schema, ctx) => {
      // The shape first: its walk stops at the depth limit, where serializing
      // a schema nested thousands deep would overflow the stack.
      const shape = checkOutputSchemaShape(schema);
      if (!shape.ok) {
        ctx.addIssue({ code: 'custom', message: `cannot be used (${shape.message})` });
      } else if (JSON.stringify(schema).length > SKILL_TURN_LIMITS.outputSchemaChars) {
        ctx.addIssue({ code: 'custom', message: `must be at most ${SKILL_TURN_LIMITS.outputSchemaChars} characters as JSON` });
      }
    })
    .refine(schema => schema.type === 'object', 'must be a JSON Schema with "type": "object" at the root'),
  outputInstruction: nonBlank(SKILL_TURN_LIMITS.outputInstructionChars),
  maxAnswerRetries: z.number().int().min(0).max(SKILL_TURN_LIMITS.maxAnswerRetries).nullish(),
  timeoutMs: z.number().int().min(SKILL_TURN_LIMITS.minTimeoutMs).max(SKILL_TURN_LIMITS.maxTimeoutMs).nullish(),
});

/** The body fields, as read off the request — the route names each one it reads. */
export type SkillTurnBody = { [K in keyof z.input<typeof bodySchema>]-?: unknown };

/**
 * Validate a request body and convert its output schema.
 * @param body - The fields the route read off the request.
 * @returns The turn's options, or one sentence saying what is wrong.
 */
export function parseSkillTurnRequest(body: SkillTurnBody): { ok: true; request: SkillTurnRequest } | { ok: false; message: string } {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      message: parsed.error.issues
        .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
        .join('; '),
    };
  }
  const value = parsed.data;
  const compiled = compileOutputSchema(value.outputSchema);
  if (!compiled.ok) {
    return { ok: false, message: `outputSchema: ${compiled.message}` };
  }
  return {
    ok: true,
    request: {
      skillSlug: value.skillSlug.trim(),
      ...(value.agentSlug ? { agentSlug: value.agentSlug.trim() } : {}),
      task: value.task,
      ...(value.context ? { context: value.context } : {}),
      outputSchema: compiled.type,
      outputInstruction: value.outputInstruction,
      ...(value.maxAnswerRetries !== null && value.maxAnswerRetries !== undefined ? { maxAnswerRetries: value.maxAnswerRetries } : {}),
      ...(value.timeoutMs !== null && value.timeoutMs !== undefined ? { timeoutMs: value.timeoutMs } : {}),
    },
  };
}

/** How a failed turn is answered: each maps to one status. */
export type SkillTurnFailureKind = 'not_found' | 'budget_exceeded' | 'answer_invalid' | 'timeout';

/**
 * Sort a thrown error into a failure the caller can act on, or null for a
 * fault that should surface as a 500.
 *
 * A timeout is only what the turn itself reports as one (`timed_out`: a model
 * call cut off at `timeoutMs`), never a fault that happens to arrive late.
 * @param error - Whatever `runSkillTurn` threw.
 */
export function skillTurnFailureKind(error: unknown): SkillTurnFailureKind | null {
  if (!(error instanceof SkillTurnError)) {
    return null;
  }
  switch (error.reason) {
    case 'agent_not_found':
    case 'no_agent_mounts_skill':
    case 'skill_not_applied':
      return 'not_found';
    case 'budget_exceeded':
      return 'budget_exceeded';
    case 'answer_invalid':
    case 'no_convergence':
      return 'answer_invalid';
    case 'timed_out':
      return 'timeout';
    default:
      return null;
  }
}
