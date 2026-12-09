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

  it('refuses a schema zod cannot convert, rather than running against something else', () => {
    expect(refusal({ outputSchema: { type: 'object', properties: { a: { $ref: 'https://schemas.example/a.json' } } } })).toMatch(/^outputSchema: cannot be converted/);
    expect(refusal({ outputSchema: { type: 'object', if: { required: ['a'] }, then: { required: ['b'] } } })).toMatch(/^outputSchema: cannot be converted/);
  });
});

describe('skillTurnFailureKind', () => {
  it('reads a missing skill or agent as not found', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'skill_not_applied'), false)).toBe('not_found');
    expect(skillTurnFailureKind(new SkillTurnError('x', 'agent_not_found'), false)).toBe('not_found');
    expect(skillTurnFailureKind(new SkillTurnError('x', 'no_agent_mounts_skill'), false)).toBe('not_found');
  });

  it('reads a spent budget as budget_exceeded', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'budget_exceeded'), false)).toBe('budget_exceeded');
  });

  it('reads an answer that never validated as answer_invalid, even at the deadline', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'answer_invalid'), false)).toBe('answer_invalid');
    expect(skillTurnFailureKind(new SkillTurnError('x', 'no_convergence'), true)).toBe('answer_invalid');
  });

  it('reads whatever the aborted model call threw, once the time is up, as a timeout', () => {
    expect(skillTurnFailureKind(Object.assign(new Error('Request aborted'), { name: 'AbortError' }), true)).toBe('timeout');
    expect(skillTurnFailureKind(new DOMException('The operation was aborted due to timeout', 'TimeoutError'), true)).toBe('timeout');
  });

  it('leaves every other fault to surface as a 500', () => {
    expect(skillTurnFailureKind(new SkillTurnError('x', 'tools_unsupported'), false)).toBeNull();
    expect(skillTurnFailureKind(new SkillTurnError('x'), false)).toBeNull();
    expect(skillTurnFailureKind(new Error('socket hang up'), false)).toBeNull();
    expect(skillTurnFailureKind('nope', false)).toBeNull();
  });
});
