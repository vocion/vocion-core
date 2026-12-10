/**
 * The bounded subset of JSON Schema a skill-turn caller may send: what is
 * refused, the limits, and that what is accepted stays cheap to compile and
 * to validate in the process every workspace shares. The probe schemas are
 * the ones that froze or bloated the process before the subset existed.
 */
import type { SkillTurnBody } from './skillTurnRequest';
import { describe, expect, it } from 'vitest';
import { compileOutputSchema } from './jsonSchemaSupport';
import { OUTPUT_SCHEMA_LIMITS } from './outputSchemaSubset';
import { parseSkillTurnRequest } from './skillTurnRequest';

function refusal(schema: Record<string, unknown>): string {
  const result = compileOutputSchema(schema);
  if (result.ok) {
    throw new Error('expected a refusal');
  }
  return result.message;
}

/**
 * A request's whole check, the 20 000-character limit included.
 * @param outputSchema - The schema the request carries.
 */
function request(outputSchema: Record<string, unknown>) {
  const body: SkillTurnBody = { skillSlug: 'grade-items', agentSlug: undefined, task: 'Judge.', context: undefined, outputSchema, outputInstruction: 'x', maxAnswerRetries: undefined, timeoutMs: undefined };
  return parseSkillTurnRequest(body);
}

/**
 * A schema placed four schemas down: in an item, an anyOf branch, a not.
 * @param inner - The schema to place.
 */
function deep(inner: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', properties: { a: { type: 'array', items: { anyOf: [{ not: inner }] } } } };
}
const DEEP_AT = '#/properties/a/items/anyOf/0/not';

/**
 * A chain of `not`s whose deepest schema is at `depth`.
 * @param depth - The deepest schema's depth, the root being 1.
 */
function nestedTo(depth: number): Record<string, unknown> {
  let schema: Record<string, unknown> = { type: 'string' };
  for (let level = 1; level < depth; level++) {
    schema = { not: schema };
  }
  return { ...schema, type: 'object' };
}

function timed<T>(run: () => T): { value: T; ms: number } {
  const started = performance.now();
  const value = run();
  return { value, ms: performance.now() - started };
}

const REFUSED_KEYWORDS: Array<[string, Record<string, unknown>, RegExp]> = [
  ['pattern', { type: 'string', pattern: '^x' }, /"pattern" runs a regular expression/],
  ['patternProperties', { patternProperties: { '^x': {} } }, /"patternProperties" runs a regular expression/],
  ['propertyNames', { propertyNames: { maxLength: 3 } }, /"propertyNames" is not supported/],
  ['$ref', { $ref: '#' }, /"\$ref" is not supported: write the schema out where it is used/],
  ['$defs', { $defs: { s: { type: 'string' } } }, /"\$defs" is not supported/],
  ['definitions', { definitions: { s: { type: 'string' } } }, /"definitions" is not supported/],
  ['$dynamicRef', { $dynamicRef: '#m' }, /"\$dynamicRef" is not supported/],
  ['$dynamicAnchor', { $dynamicAnchor: 'm' }, /"\$dynamicAnchor" is not supported/],
  ['$recursiveRef', { $recursiveRef: '#' }, /"\$recursiveRef" is not supported/],
  ['$recursiveAnchor', { $recursiveAnchor: true }, /"\$recursiveAnchor" is not supported/],
  ['$anchor', { $anchor: 'a' }, /"\$anchor" is not supported/],
  ['$id', { $id: 'https://schemas.example/a' }, /"\$id" is not supported/],
  ['$vocabulary', { $vocabulary: {} }, /"\$vocabulary" is not supported/],
  ['$schema below the root', { $schema: 'https://json-schema.org/draft/2020-12/schema' }, /"\$schema" is only allowed at the root/],
  ['uniqueItems', { type: 'array', uniqueItems: true }, /"uniqueItems" is not supported/],
  ['format', { type: 'string', format: 'email' }, /"format" is not supported/],
  ['contentMediaType', { type: 'string', contentMediaType: 'application/json' }, /"contentMediaType" is not supported/],
  ['contentEncoding', { type: 'string', contentEncoding: 'base64' }, /"contentEncoding" is not supported/],
  ['contentSchema', { type: 'string', contentSchema: {} }, /"contentSchema" is not supported/],
  ['an unknown keyword', { type: 'string', maxLenght: 3 }, /unknown keyword: "maxLenght"/],
];

describe('the output schema subset', () => {
  it.each(REFUSED_KEYWORDS)('refuses %s at any depth, naming where', (_name, inner, says) => {
    const message = refusal(deep(inner));

    expect(message).toMatch(says);
    expect(message).toContain(`(at ${DEEP_AT})`);
  });

  it('names where in at most 100 characters of the caller\'s keys', () => {
    let schema: Record<string, unknown> = { type: 'string', zzz: 1 };
    for (let level = 0; level < 10; level++) {
      schema = { type: 'object', properties: { [`${'k'.repeat(39)}${level}`]: schema } };
    }
    const at = /\(at ([^()]*)\)/.exec(refusal(schema))![1]!;

    expect(at.startsWith('…')).toBe(true);
    expect(at.length).toBeLessThanOrEqual(101);
  });

  it('refuses a reference or definition at the root too, and an unknown keyword in a definition nothing references', () => {
    expect(refusal({ type: 'object', $ref: '#' })).toMatch(/"\$ref" is not supported: write the schema out where it is used \(at #\)\)$/);
    expect(refusal({ type: 'object', $defs: { x: { type: 'string', zzz: 1 } } })).toMatch(/"\$defs" is not supported/);
    expect(refusal({ type: 'object', $id: 'https://schemas.example/s' })).toMatch(/"\$id" is not supported/);
  });

  it('keeps $schema naming 2020-12 at the root', () => {
    expect(compileOutputSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' }).ok).toBe(true);
  });

  it(`accepts a schema ${OUTPUT_SCHEMA_LIMITS.maxDepth} levels deep and refuses one level more`, () => {
    expect(compileOutputSchema(nestedTo(32)).ok).toBe(true);
    expect(refusal(nestedTo(33))).toMatch(/nests deeper than 32 levels/);
  });

  it('counts the nesting inside a keyword\'s value too, and stops a value nested thousands deep before serializing it', () => {
    const nestedValue = (levels: number) => {
      let value: unknown = 1;
      for (let i = 0; i < levels; i++) {
        value = [value];
      }
      return value;
    };

    // `const` sits in the root (depth 1) and so does its value; the arrays
    // inside that value are depths 2, 3, …
    expect(compileOutputSchema({ type: 'object', const: nestedValue(32) }).ok).toBe(true);
    expect(refusal({ type: 'object', const: nestedValue(33) })).toMatch(/nests deeper than 32 levels/);

    // So deep that JSON.stringify would overflow the stack: a 400, not a
    // crash. Within the length limit the walk names the depth; past it, the
    // length is refused before the walk starts.
    const { value: deepWithin, ms } = timed(() => request({ type: 'object', default: nestedValue(9_000) }));

    expect(deepWithin).toMatchObject({ ok: false, message: expect.stringMatching(/^outputSchema: cannot be used \(nests deeper than 32 levels/) });
    expect(ms).toBeLessThan(50);

    const { value: deepPast, ms: pastMs } = timed(() => request({ type: 'object', default: nestedValue(100_000) }));

    expect(deepPast).toMatchObject({ ok: false, message: 'outputSchema: must be at most 20000 characters as JSON' });
    expect(pastMs).toBeLessThan(50);
  });

  it(`accepts ${OUTPUT_SCHEMA_LIMITS.maxSchemas} schemas and refuses one more`, () => {
    const withSchemas = (count: number) => ({ type: 'object', allOf: Array.from({ length: count - 1 }, () => ({})) });

    expect(compileOutputSchema(withSchemas(2000)).ok).toBe(true);
    expect(refusal(withSchemas(2001))).toMatch(/has more than 2000 schemas/);
  });

  it(`accepts ${OUTPUT_SCHEMA_LIMITS.maxRepeatedSchemas} schemas applied per item and refuses one more`, () => {
    const perItem = (count: number) => ({ type: 'object', properties: { a: { type: 'array', items: { anyOf: Array.from({ length: count - 1 }, () => ({})) } } } });

    expect(compileOutputSchema(perItem(200)).ok).toBe(true);
    expect(refusal(perItem(201))).toMatch(/has more than 200 schemas under items, contains/);
    // A schema at a fixed place is not repeated, however many there are.
    expect(compileOutputSchema({ type: 'object', properties: { a: { anyOf: Array.from({ length: 1000 }, () => ({})) } } }).ok).toBe(true);
  });

  it('refuses the backtracking-pattern probes before any regular expression is built', () => {
    for (const schema of [
      { type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } },
      { type: 'object', patternProperties: { '^(a+)+$': { type: 'string' } } },
      { type: 'object', propertyNames: { pattern: '^(a+)+$' } },
    ]) {
      expect(request(schema)).toMatchObject({ ok: false, message: expect.stringMatching(/^outputSchema: cannot be used \(".+" (runs a regular expression|is not supported)/) });
    }
  });

  it('refuses the shared-definition blow-up probe in well under 50 ms', () => {
    // One definition of 450 properties, referenced as many times as 20 000
    // characters allow: it took seconds and a gigabyte to compile.
    const definition = { type: 'object', properties: Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`p${i}`, { type: 'string', maxLength: 5 }])) };
    const references: Record<string, unknown> = {};
    const schema = { type: 'object', $defs: { x: definition }, properties: references };
    for (let i = 0; JSON.stringify(schema).length < 19_990; i++) {
      references[`r${i}`] = { $ref: '#/$defs/x' };
    }

    const { value, ms } = timed(() => compileOutputSchema(schema));

    expect(value).toMatchObject({ ok: false, message: expect.stringMatching(/"\$defs" is not supported/) });
    expect(ms).toBeLessThan(50);
  });

  // The heaviest shapes the limits allow, each with an answer the size the
  // skill-turn model can return (it is capped at 8 000 tokens: 8 000 short
  // items, or 4 000 keys). Each must compile and validate quickly.
  const ITEMS = { a: Array.from({ length: 8000 }, (_, i) => i % 10) };
  const KEYS = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`k${i}`, 1]));
  const LARGEST: Array<{ name: string; schema: Record<string, unknown>; answer: unknown }> = [
    { name: '200 oneOf branches applied to each of 8 000 items', schema: { type: 'object', properties: { a: { type: 'array', items: { oneOf: [...Array.from({ length: 198 }, () => ({ maximum: -1 })), {}] } } } }, answer: ITEMS },
    { name: 'the most oneOf branches 20 000 characters hold, at one place', schema: { type: 'object', properties: { a: { oneOf: [...Array.from({ length: 1300 }, () => ({ maximum: -1 })), {}] } } }, answer: ITEMS },
    { name: '2 000 schemas', schema: { type: 'object', properties: { a: { allOf: Array.from({ length: 1998 }, () => ({})) } } }, answer: ITEMS },
    { name: 'a keyword that reads every key, repeated 900 times', schema: { type: 'object', allOf: Array.from({ length: 900 }, () => ({ minProperties: 1 })) }, answer: KEYS },
    { name: 'contains, 999 times over one array', schema: { type: 'object', properties: { a: { allOf: Array.from({ length: 999 }, () => ({ contains: true })) } } }, answer: ITEMS },
    { name: '32 levels of anyOf with unevaluatedProperties', schema: { ...nestedAnyOf(31), type: 'object' }, answer: KEYS },
  ];

  it.each(LARGEST)('compiles and validates $name in under 500 ms', ({ schema, answer }) => {
    const { ms } = timed(() => {
      const parsed = request(schema);
      if (!parsed.ok) {
        throw new Error(parsed.message);
      }
      parsed.request.outputSchema.safeParse(answer);
    });

    expect(ms).toBeLessThan(500);
  });
});

function nestedAnyOf(levels: number): Record<string, unknown> {
  let schema: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < levels; i++) {
    schema = { anyOf: [{ type: 'number' }, schema], unevaluatedProperties: false };
  }
  return schema;
}
