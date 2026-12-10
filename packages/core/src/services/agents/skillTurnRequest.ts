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
 *
 * Any workspace token may call the route, in the process every workspace
 * shares, so every check is bounded BEFORE work proportional to its input:
 * the body by its bytes (the route), a list by its length before its
 * elements, a string by its length before it is trimmed or matched, the
 * schema by its length as JSON before it is walked or compiled. A refusal
 * names at most {@link MAX_ISSUES} problems, quotes nothing the caller sent
 * but field names, and is at most {@link MAX_MESSAGE_CHARS} characters.
 */

import type { z } from 'zod';
import type { SkillTurnOptions } from './skillTurn';
import { SlugSchema } from '@/libs/workspace/schemas';
import { compileOutputSchema } from './jsonSchemaSupport';
import { checkOutputSchemaShape } from './outputSchemaSubset';
import { SkillTurnError } from './skillTurn';

/** The bounds a request is held to. */
export const SKILL_TURN_LIMITS = {
  /**
   * The body as sent, in bytes. Every field at its limit in characters that
   * take three bytes each in UTF-8 still fits (about 470 000 bytes).
   */
  bodyBytes: 512 * 1024,
  slugChars: 100,
  taskChars: 8000,
  contextBodyChars: 120_000,
  contextBlocks: 20,
  contextTitleChars: 200,
  outputSchemaChars: 20_000,
  outputInstructionChars: 4000,
  maxAnswerRetries: 3,
  /** Corrective retries when the body names none: three answers in all. */
  defaultAnswerRetries: 2,
  minTimeoutMs: 1000,
  maxTimeoutMs: 120_000,
} as const;

/** The most problems one refusal names. */
const MAX_ISSUES = 5;
/** The longest message any 4xx of the route carries. */
export const MAX_MESSAGE_CHARS = 500;

/** What the route hands the turn, less the org (the caller's) and the belt (always empty). */
export type SkillTurnRequest = Pick<
  SkillTurnOptions<unknown>,
  'skillSlug' | 'agentSlug' | 'task' | 'context' | 'outputInstruction' | 'maxAnswerRetries' | 'timeoutMs'
> & { outputSchema: z.ZodType<unknown> };

/** The body fields, as read off the request — the route names each one it reads. */
export type SkillTurnBody = Record<'skillSlug' | 'agentSlug' | 'task' | 'context' | 'outputSchema' | 'outputInstruction' | 'maxAnswerRetries' | 'timeoutMs', unknown>;

/**
 * A message cut to {@link MAX_MESSAGE_CHARS}, marked where it was cut.
 * @param text - The message.
 */
export function boundedMessage(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : text;
}

/** The problems found so far, never more than {@link MAX_ISSUES}. */
class Issues {
  readonly list: string[] = [];
  add(field: string, message: string): void {
    if (this.list.length < MAX_ISSUES) {
      this.list.push(`${field}: ${message}`);
    }
  }
}

function isAbsent(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A required string with something in it besides whitespace, its length
 * checked before anything reads its characters.
 * @param value - The field's value.
 * @param field - Its name, for the message.
 * @param max - The longest it may be.
 * @param issues - Where a problem is recorded.
 * @returns The string, or null when it was refused.
 */
function readText(value: unknown, field: string, max: number, issues: Issues): string | null {
  if (typeof value !== 'string') {
    issues.add(field, isAbsent(value) ? 'is required' : 'must be a string');
    return null;
  }
  if (value.length > max) {
    issues.add(field, `must be at most ${max} characters`);
    return null;
  }
  if (value.trim().length === 0) {
    issues.add(field, 'must not be blank');
    return null;
  }
  return value;
}

/**
 * A slug: at most {@link SKILL_TURN_LIMITS.slugChars} characters, then the
 * workspace's slug shape (lowercase, starting with a letter; letters, digits,
 * dashes and underscores), after trimming.
 * @param value - The field's value.
 * @param field - Its name.
 * @param issues - Where a problem is recorded.
 */
function readSlug(value: unknown, field: string, issues: Issues): string | null {
  const text = readText(value, field, SKILL_TURN_LIMITS.slugChars, issues);
  if (text === null) {
    return null;
  }
  const slug = text.trim();
  if (!SlugSchema.safeParse(slug).success) {
    issues.add(field, 'must be a slug: lowercase, starting with a letter, with only letters, digits, dashes or underscores');
    return null;
  }
  return slug;
}

/**
 * An optional whole number in a range.
 * @param value - The field's value.
 * @param field - Its name.
 * @param min - The least it may be.
 * @param max - The most it may be.
 * @param issues - Where a problem is recorded.
 * @returns The number, undefined when absent, or null when refused.
 */
function readWholeNumber(value: unknown, field: string, min: number, max: number, issues: Issues): number | undefined | null {
  if (isAbsent(value)) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    issues.add(field, `must be a whole number from ${min} to ${max}`);
    return null;
  }
  return value;
}

/**
 * The context blocks: the list's length before any block is read, then each
 * block, then the bodies' total. Only the first bad block is named.
 * @param value - The field's value.
 * @param issues - Where a problem is recorded.
 * @returns The blocks (copied, unknown keys dropped), undefined when absent, or null when refused.
 */
function readContext(value: unknown, issues: Issues): Array<{ title: string; body: string }> | undefined | null {
  if (isAbsent(value)) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    issues.add('context', 'must be a list of { title, body } blocks');
    return null;
  }
  if (value.length > SKILL_TURN_LIMITS.contextBlocks) {
    issues.add('context', `must have at most ${SKILL_TURN_LIMITS.contextBlocks} blocks`);
    return null;
  }
  const blocks: Array<{ title: string; body: string }> = [];
  let bodyChars = 0;
  for (const [index, block] of value.entries()) {
    if (!isPlainObject(block)) {
      issues.add(`context.${index}`, 'must be a { title, body } object');
      return null;
    }
    if (typeof block.title !== 'string' || block.title.length > SKILL_TURN_LIMITS.contextTitleChars) {
      issues.add(`context.${index}.title`, `must be a string of at most ${SKILL_TURN_LIMITS.contextTitleChars} characters`);
      return null;
    }
    if (typeof block.body !== 'string') {
      issues.add(`context.${index}.body`, 'must be a string');
      return null;
    }
    bodyChars += block.body.length;
    if (bodyChars > SKILL_TURN_LIMITS.contextBodyChars) {
      issues.add('context', `the context bodies together must be at most ${SKILL_TURN_LIMITS.contextBodyChars} characters`);
      return null;
    }
    blocks.push({ title: block.title, body: block.body });
  }
  return blocks;
}

/**
 * The length `JSON.stringify(value)` would have, or null as soon as it
 * passes `max`. Iterative and stopping early, so neither a schema nested
 * thousands deep (which would overflow `JSON.stringify`'s stack) nor one with
 * hundreds of thousands of keys costs more than `max` characters of work.
 * Exact for values `JSON.parse` produced.
 * @param value - A parsed JSON value.
 * @param max - The longest it may be.
 */
export function jsonLengthWithin(value: unknown, max: number): number | null {
  let total = 0;
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string') {
      // Escaping only lengthens a string: a long one is over before it is escaped.
      total += next.length + 2 > max - total ? next.length + 2 : JSON.stringify(next).length;
    } else if (typeof next === 'number' || typeof next === 'boolean' || next === null) {
      total += String(JSON.stringify(next)).length;
    } else if (Array.isArray(next)) {
      total += 2 + Math.max(0, next.length - 1);
      for (const item of next) {
        if (total > max) {
          return null;
        }
        pending.push(item);
      }
    } else if (typeof next === 'object') {
      total += 2;
      let first = true;
      for (const key in next) {
        if (!Object.hasOwn(next, key)) {
          continue;
        }
        // The colon, and the comma before every member but the first; the key itself is counted as a string.
        total += first ? 1 : 2;
        first = false;
        if (total > max) {
          return null;
        }
        pending.push(key, (next as Record<string, unknown>)[key]);
      }
    }
    if (total > max) {
      return null;
    }
  }
  return total;
}

/**
 * The output schema, cheapest check first: an object, its length as JSON,
 * the subset walk, the root type. Compiling waits until the whole body passed
 * and, over HTTP, until the skill and agent are found.
 * @param value - The field's value.
 * @param issues - Where a problem is recorded.
 */
function readOutputSchema(value: unknown, issues: Issues): Record<string, unknown> | null {
  if (!isPlainObject(value)) {
    issues.add('outputSchema', isAbsent(value) ? 'is required' : 'must be a JSON Schema object');
    return null;
  }
  if (jsonLengthWithin(value, SKILL_TURN_LIMITS.outputSchemaChars) === null) {
    issues.add('outputSchema', `must be at most ${SKILL_TURN_LIMITS.outputSchemaChars} characters as JSON`);
    return null;
  }
  const shape = checkOutputSchemaShape(value);
  if (!shape.ok) {
    issues.add('outputSchema', `cannot be used (${shape.message})`);
    return null;
  }
  if (value.type !== 'object') {
    issues.add('outputSchema', 'must be a JSON Schema with "type": "object" at the root');
    return null;
  }
  return value;
}

/** A request that passed every bounded check, its output schema not yet compiled. */
export type SkillTurnRequestFields = Omit<SkillTurnRequest, 'outputSchema'> & { outputSchema: Record<string, unknown> };

/**
 * Validate a request body against every bounded rule: sizes, slugs, the
 * schema's length and its subset walk. Compiling the schema, the one step
 * whose cost grows with the schema's shape, is left to the caller
 * ({@link lazyOutputSchema}), so a request that fails a cheaper check later
 * on (a paused workspace, a missing skill) never pays it.
 * @param body - The fields the route read off the request.
 * @returns The turn's fields, or at most {@link MAX_ISSUES} problems in one message of at most {@link MAX_MESSAGE_CHARS} characters.
 */
export function readSkillTurnRequest(body: SkillTurnBody): { ok: true; request: SkillTurnRequestFields } | { ok: false; message: string } {
  const issues = new Issues();
  const skillSlug = readSlug(body.skillSlug, 'skillSlug', issues);
  const agentSlug = isAbsent(body.agentSlug) ? undefined : readSlug(body.agentSlug, 'agentSlug', issues);
  const task = readText(body.task, 'task', SKILL_TURN_LIMITS.taskChars, issues);
  const context = readContext(body.context, issues);
  const outputSchema = readOutputSchema(body.outputSchema, issues);
  const outputInstruction = readText(body.outputInstruction, 'outputInstruction', SKILL_TURN_LIMITS.outputInstructionChars, issues);
  const maxAnswerRetries = readWholeNumber(body.maxAnswerRetries, 'maxAnswerRetries', 0, SKILL_TURN_LIMITS.maxAnswerRetries, issues);
  const timeoutMs = readWholeNumber(body.timeoutMs, 'timeoutMs', SKILL_TURN_LIMITS.minTimeoutMs, SKILL_TURN_LIMITS.maxTimeoutMs, issues);
  if (
    skillSlug === null || agentSlug === null || task === null || context === null || outputSchema === null
    || outputInstruction === null || maxAnswerRetries === null || timeoutMs === null
  ) {
    return { ok: false, message: boundedMessage(issues.list.join('; ')) };
  }
  return {
    ok: true,
    request: {
      skillSlug,
      ...(agentSlug ? { agentSlug } : {}),
      task,
      ...(context ? { context } : {}),
      outputSchema,
      outputInstruction,
      // Over HTTP a broken answer gets a bounded number of retries even when
      // the body names none; in-app callers keep the executor's own default.
      maxAnswerRetries: maxAnswerRetries ?? SKILL_TURN_LIMITS.defaultAnswerRetries,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    },
  };
}

/**
 * The output schema as {@link runSkillTurn} takes it lazily: compiled only
 * when the turn reaches it, after the skill and agent are found. A schema the
 * validator refuses throws a `SkillTurnError` with reason
 * `output_schema_invalid`, carrying the 400's message.
 * @param schema - A schema that passed {@link readSkillTurnRequest}.
 */
export function lazyOutputSchema(schema: Record<string, unknown>): () => z.ZodType<unknown> {
  return () => {
    const compiled = compileOutputSchema(schema);
    if (!compiled.ok) {
      throw new SkillTurnError(boundedMessage(`outputSchema: ${compiled.message}`), 'output_schema_invalid');
    }
    return compiled.type;
  };
}

/**
 * Validate a request body and convert its output schema: {@link readSkillTurnRequest},
 * then the compile, in one step.
 * @param body - The fields the route read off the request.
 * @returns The turn's options, or at most {@link MAX_ISSUES} problems in one message of at most {@link MAX_MESSAGE_CHARS} characters.
 */
export function parseSkillTurnRequest(body: SkillTurnBody): { ok: true; request: SkillTurnRequest } | { ok: false; message: string } {
  const read = readSkillTurnRequest(body);
  if (!read.ok) {
    return read;
  }
  const compiled = compileOutputSchema(read.request.outputSchema);
  if (!compiled.ok) {
    return { ok: false, message: boundedMessage(`outputSchema: ${compiled.message}`) };
  }
  return { ok: true, request: { ...read.request, outputSchema: compiled.type } };
}

/** How a failed turn is answered: each maps to one status. */
export type SkillTurnFailureKind = 'invalid_request' | 'not_found' | 'budget_exceeded' | 'answer_invalid' | 'timeout';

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
    case 'output_schema_invalid':
      return 'invalid_request';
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
