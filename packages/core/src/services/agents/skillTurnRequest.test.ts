/**
 * The request rules of `POST /api/v1/skill-turns` and how a failed turn is
 * sorted. No model; the database is mocked only because the error class lives
 * beside the executor, which reaches it at import.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { SkillTurnError } = await import('./skillTurn');
const { jsonLengthWithin, lazyOutputSchema, parseSkillTurnRequest, readSkillTurnRequest, SKILL_TURN_LIMITS, skillTurnFailureKind } = await import('./skillTurnRequest');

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
    expect(minimal).not.toHaveProperty('timeoutMs');
    // Over HTTP a broken answer gets two retries when the body names none, never the executor's unbounded default.
    expect(minimal.maxAnswerRetries).toBe(2);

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

/**
 * Time a parse and return its refusal.
 * @param over - The fields that differ from a good body.
 */
function timedRefusal(over: Record<string, unknown>): { message: string; ms: number } {
  const started = performance.now();
  const message = refusal(over);
  return { message, ms: performance.now() - started };
}

describe('parseSkillTurnRequest bounds its own work', () => {
  it('refuses a 200 000-element context by its length, before reading an element, in a short message', () => {
    // The body that once made a 12.9-million-character message.
    for (const context of [Array.from({ length: 200_000 }, () => 1), Array.from({ length: 200_000 }, () => ({ title: 1, body: 'x' }))]) {
      const { message, ms } = timedRefusal({ context });

      expect(message).toBe('context: must have at most 20 blocks');
      expect(ms).toBeLessThan(100);
    }
  });

  it('names only the first bad block of a context, not one problem per block', () => {
    expect(refusal({ context: Array.from({ length: 20 }, () => 1) })).toBe('context.0: must be a { title, body } object');
    expect(refusal({ context: 'not a list' })).toBe('context: must be a list of { title, body } blocks');
  });

  it('names at most five problems, in at most 500 characters, quoting nothing the caller sent', () => {
    const long = 'q'.repeat(300_000);
    const message = refusal({ skillSlug: long, agentSlug: long, task: long, outputInstruction: long, maxAnswerRetries: long, timeoutMs: long, context: long, outputSchema: long });

    expect(message.split('; ')).toHaveLength(5);
    expect(message.length).toBeLessThanOrEqual(500);
    expect(message).not.toContain('q');
  });

  it('holds both slugs to 100 characters and the workspace slug shape, without echoing them', () => {
    const huge = 'x'.repeat(5_000_000);
    const { message, ms } = timedRefusal({ skillSlug: huge });

    expect(message).toBe('skillSlug: must be at most 100 characters');
    expect(ms).toBeLessThan(100);
    expect(refusal({ agentSlug: huge })).toBe('agentSlug: must be at most 100 characters');
    expect(parseSkillTurnRequest(body({ skillSlug: `a${'b'.repeat(99)}` })).ok).toBe(true);
    expect(refusal({ skillSlug: `a${'b'.repeat(100)}` })).toMatch(/^skillSlug: must be at most 100/);
    expect(refusal({ skillSlug: 'Grade The Brief' })).toMatch(/^skillSlug: must be a slug/);
    expect(refusal({ agentSlug: '../other' })).toMatch(/^agentSlug: must be a slug/);
  });

  it('refuses a very wide output schema by its length as JSON, before walking or compiling it', () => {
    const properties: Record<string, number> = {};
    for (let i = 0; i < 200_000; i++) {
      properties[`k${i}`] = 1;
    }
    const enumSchema = { type: 'object', properties: { a: { enum: Array.from({ length: 1_000_000 }, () => 1) } } };

    for (const outputSchema of [{ type: 'object', properties }, { type: 'object', default: properties }, enumSchema]) {
      const { message, ms } = timedRefusal({ outputSchema });

      expect(message).toBe('outputSchema: must be at most 20000 characters as JSON');
      expect(ms).toBeLessThan(100);
    }
  });

  it('refuses a schema nested far deeper than the walk goes, without overflowing', () => {
    let deep: unknown = {};
    for (let i = 0; i < 200_000; i++) {
      deep = [deep];
    }

    expect(refusal({ outputSchema: { type: 'object', default: deep } })).toBe('outputSchema: must be at most 20000 characters as JSON');
  });
});

describe('readSkillTurnRequest and lazyOutputSchema', () => {
  const UNCOMPILABLE = { type: 'object', properties: { a: { type: 'strng' } } };

  it('passes a schema only the compile would refuse, leaving the compile for later', () => {
    const read = readSkillTurnRequest(body({ outputSchema: UNCOMPILABLE }));

    expect(read).toMatchObject({ ok: true, request: { outputSchema: UNCOMPILABLE } });
    // Every bounded rule still refuses here, as in parseSkillTurnRequest.
    expect(readSkillTurnRequest(body({ outputSchema: { type: 'object', properties: { a: { $ref: '#/x' } } } })).ok).toBe(false);
  });

  it('compiles when called, and throws the 400\'s message as a SkillTurnError the route answers with VALIDATION_FAILED', () => {
    expect(lazyOutputSchema(OUTPUT_SCHEMA)().safeParse({ items: [] }).success).toBe(true);

    let thrown: unknown;
    try {
      lazyOutputSchema(UNCOMPILABLE)();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SkillTurnError);
    expect((thrown as Error).message).toBe(refusal({ outputSchema: UNCOMPILABLE }));
    expect(skillTurnFailureKind(thrown)).toBe('invalid_request');
  });
});

describe('jsonLengthWithin', () => {
  it('is the length JSON.stringify gives, for the values JSON.parse makes', () => {
    for (const text of ['{}', '[]', '""', 'null', 'true', '-0.5e-7', '{"a":[1,"x\\"y",null,{"b\\n":false}],"\\u0001":"é\\ud800"}', JSON.stringify(OUTPUT_SCHEMA)]) {
      const value: unknown = JSON.parse(text);

      expect(jsonLengthWithin(value, 100_000), text).toBe(JSON.stringify(value).length);
    }
  });

  it('answers null as soon as the length passes the limit', () => {
    const value = { description: 'x'.repeat(10) };
    const exact = JSON.stringify(value).length;

    expect(jsonLengthWithin(value, exact)).toBe(exact);
    expect(jsonLengthWithin(value, exact - 1)).toBeNull();
  });

  it('allows a body that fits every field at its limit in three-byte characters', () => {
    const fields = SKILL_TURN_LIMITS.taskChars + SKILL_TURN_LIMITS.outputInstructionChars + SKILL_TURN_LIMITS.contextBodyChars
      + SKILL_TURN_LIMITS.contextBlocks * SKILL_TURN_LIMITS.contextTitleChars + SKILL_TURN_LIMITS.outputSchemaChars + 2 * SKILL_TURN_LIMITS.slugChars;

    expect(fields * 3 + 2000).toBeLessThan(SKILL_TURN_LIMITS.bodyBytes);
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
