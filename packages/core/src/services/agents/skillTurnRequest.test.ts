/**
 * The request rules of `POST /api/v1/skill-turns` and how a failed turn is
 * sorted. No model; the database is mocked only because the error class lives
 * beside the executor, which reaches it at import.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { SkillTurnError } = await import('./skillTurn');
const { parseSkillTurnRequest, skillTurnFailureKind } = await import('./skillTurnRequest');

const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['key', 'fits'],
        properties: {
          key: { type: 'string' },
          fits: { type: 'array', items: { type: 'object', required: ['category', 'reason'], properties: { category: { type: 'string' }, reason: { type: 'string' } } } },
        },
      },
    },
  },
};

function body(over: Record<string, unknown> = {}) {
  return {
    skillSlug: 'grade-the-brief',
    agentSlug: undefined,
    task: 'Grade each item.',
    context: undefined,
    outputSchema: OUTPUT_SCHEMA,
    outputInstruction: 'items: one entry per item key.',
    maxAnswerRetries: undefined,
    timeoutMs: undefined,
    ...over,
  };
}

function parsed(over: Record<string, unknown> = {}) {
  const result = parseSkillTurnRequest(body(over));
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.request;
}

function refusal(over: Record<string, unknown>): string {
  const result = parseSkillTurnRequest(body(over));
  if (result.ok) {
    throw new Error('expected a refusal');
  }
  return result.message;
}

describe('parseSkillTurnRequest', () => {
  it('converts the JSON Schema into a validator that holds the answer to it', () => {
    const { outputSchema } = parsed();

    expect(outputSchema.safeParse({ items: [{ key: 'event:1', fits: [{ category: 'Music', reason: 'A concert.' }] }] }).success).toBe(true);
    // A missing required field and a wrong type both fail, as the schema says.
    expect(outputSchema.safeParse({ items: [{ key: 'event:1' }] }).success).toBe(false);
    expect(outputSchema.safeParse({ items: [{ key: 7, fits: [] }] }).success).toBe(false);
    expect(outputSchema.safeParse({}).success).toBe(false);
  });

  it('keeps enum, integer and boolean rules', () => {
    const { outputSchema } = parsed({
      outputSchema: { type: 'object', required: ['level', 'count', 'ok'], properties: { level: { enum: ['low', 'high'] }, count: { type: 'integer' }, ok: { type: 'boolean' } } },
    });

    expect(outputSchema.safeParse({ level: 'low', count: 2, ok: true }).success).toBe(true);
    expect(outputSchema.safeParse({ level: 'medium', count: 2, ok: true }).success).toBe(false);
    expect(outputSchema.safeParse({ level: 'low', count: 2.5, ok: true }).success).toBe(false);
  });

  it('passes the optional fields through only when given', () => {
    const minimal = parsed();

    expect(minimal).not.toHaveProperty('agentSlug');
    expect(minimal).not.toHaveProperty('context');
    expect(minimal).not.toHaveProperty('maxAnswerRetries');
    expect(minimal).not.toHaveProperty('timeoutMs');

    const full = parsed({ agentSlug: ' revenue-lead ', context: [{ title: 'Items', body: '[]' }], maxAnswerRetries: 0, timeoutMs: 1000 });

    expect(full).toMatchObject({ agentSlug: 'revenue-lead', context: [{ title: 'Items', body: '[]' }], maxAnswerRetries: 0, timeoutMs: 1000 });
  });

  it('refuses each field outside its bounds, naming the field', () => {
    expect(refusal({ skillSlug: undefined })).toMatch(/^skillSlug:/);
    expect(refusal({ skillSlug: '  ' })).toMatch(/^skillSlug: must not be blank/);
    expect(refusal({ task: '' })).toMatch(/^task:/);
    expect(refusal({ task: 'x'.repeat(8001) })).toMatch(/^task:/);
    expect(refusal({ outputInstruction: 'x'.repeat(4001) })).toMatch(/^outputInstruction:/);
    expect(refusal({ maxAnswerRetries: 4 })).toMatch(/^maxAnswerRetries:/);
    expect(refusal({ maxAnswerRetries: 1.5 })).toMatch(/^maxAnswerRetries:/);
    expect(refusal({ timeoutMs: 999 })).toMatch(/^timeoutMs:/);
    expect(refusal({ timeoutMs: 120_001 })).toMatch(/^timeoutMs:/);
    expect(refusal({ context: [{ title: 'x' }] })).toMatch(/^context\.0\.body:/);
  });

  it('holds the context bodies to 120 000 characters together, not each', () => {
    const half = 'x'.repeat(60_000);

    expect(parseSkillTurnRequest(body({ context: [{ title: 'a', body: half }, { title: 'b', body: half }] })).ok).toBe(true);
    expect(refusal({ context: [{ title: 'a', body: half }, { title: 'b', body: `${half}x` }] })).toMatch(/at most 120000 characters/);
  });

  it('accepts task, instruction and slug at exactly their limits', () => {
    expect(parseSkillTurnRequest(body({ task: 'x'.repeat(8000), outputInstruction: 'x'.repeat(4000), timeoutMs: 120_000, maxAnswerRetries: 3 })).ok).toBe(true);
  });

  it('refuses a schema whose root is not an object', () => {
    expect(refusal({ outputSchema: { type: 'array', items: { type: 'string' } } })).toMatch(/^outputSchema: must be a JSON Schema with "type": "object"/);
    expect(refusal({ outputSchema: 'object' })).toMatch(/^outputSchema:/);
    expect(refusal({ outputSchema: [] })).toMatch(/^outputSchema:/);
  });

  it('refuses a schema the validator cannot use, rather than running against something else', () => {
    expect(refusal({ outputSchema: { type: 'object', properties: { a: { $ref: 'https://schemas.example/a.json' } } } })).toBe('outputSchema: cannot be used ("$ref" is not supported: write the schema out where it is used (at #/properties/a))');
    expect(refusal({ outputSchema: { type: 'object', properties: { a: { type: 'strng' } } } })).toMatch(/^outputSchema: cannot be used \(schema is invalid/);
  });

  it('holds the answer to if/then, which it once refused', () => {
    const { outputSchema } = parsed({ outputSchema: { type: 'object', if: { required: ['a'] }, then: { required: ['b'] } } });

    expect(outputSchema.safeParse({ a: 1, b: 2 }).success).toBe(true);
    expect(outputSchema.safeParse({ a: 1 }).success).toBe(false);
  });
});

describe('parseSkillTurnRequest limits', () => {
  it('holds context to 20 blocks and each title to 200 characters', () => {
    const block = { title: 'x'.repeat(200), body: '' };

    expect(parseSkillTurnRequest(body({ context: Array.from({ length: 20 }, () => block) })).ok).toBe(true);
    expect(refusal({ context: Array.from({ length: 21 }, () => ({ title: 'a', body: '' })) })).toMatch(/^context:/);
    expect(refusal({ context: [{ title: 'x'.repeat(201), body: '' }] })).toMatch(/^context\.0\.title:/);
  });

  it('holds the output schema to 20 000 characters as JSON', () => {
    const withDescription = (length: number) => ({ type: 'object', description: 'x'.repeat(length) });
    const overhead = JSON.stringify(withDescription(0)).length;

    expect(parseSkillTurnRequest(body({ outputSchema: withDescription(20_000 - overhead) })).ok).toBe(true);
    expect(refusal({ outputSchema: withDescription(20_001 - overhead) })).toMatch(/^outputSchema: must be at most 20000 characters/);
  });

  it('refuses a keyword the validator would not check, naming it', () => {
    const nested = { type: 'object', properties: { tags: { type: 'array', items: { type: 'string', maxLenght: 20 } } } };

    expect(refusal({ outputSchema: nested })).toBe('outputSchema: cannot be used (unknown keyword: "maxLenght" (at #/properties/tags/items))');
  });

  it('never hands the turn a tool list from the body', () => {
    const request = parsed({ toolAllowlist: ['search_knowledge'], maxToolCalls: 5 });

    expect(request).not.toHaveProperty('toolAllowlist');
    expect(request).not.toHaveProperty('maxToolCalls');
  });
});

describe('skillTurnFailureKind', () => {
  it('reads a missing skill or agent as not found', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'skill_not_applied'))).toBe('not_found');
    expect(skillTurnFailureKind(new SkillTurnError('x', 'agent_not_found'))).toBe('not_found');
    expect(skillTurnFailureKind(new SkillTurnError('x', 'no_agent_mounts_skill'))).toBe('not_found');
  });

  it('reads a spent budget as budget_exceeded', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'budget_exceeded'))).toBe('budget_exceeded');
  });

  it('reads an answer that never validated as answer_invalid', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'answer_invalid'))).toBe('answer_invalid');
    expect(skillTurnFailureKind(new SkillTurnError('x', 'no_convergence'))).toBe('answer_invalid');
  });

  it('reads only a model call the turn reports cut off as a timeout', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'timed_out'))).toBe('timeout');
    // A provider's own abort error is not reported by the turn as a timeout,
    // so it is not read as one however late it arrives.
    expect(skillTurnFailureKind(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))).toBeNull();
    expect(skillTurnFailureKind(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toBeNull();
  });

  it('leaves every other fault to surface as a 500', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'tools_unsupported'))).toBeNull();
    expect(skillTurnFailureKind(new SkillTurnError('x'))).toBeNull();
    expect(skillTurnFailureKind(new Error('socket hang up'))).toBeNull();
    expect(skillTurnFailureKind('nope')).toBeNull();
  });
});
