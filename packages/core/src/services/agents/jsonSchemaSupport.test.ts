/**
 * Which JSON Schemas a skill-turn caller may send, and that the answer is held
 * to every one of them. Each case a converter dropped is first shown to pass
 * zod's own `fromJSONSchema` unchecked, so the test proves the validator is
 * what catches it, not the converter.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { compileOutputSchema } from './jsonSchemaSupport';

/** The category-fit answer a skill-turn caller sends today. */
const CATEGORY_FIT = {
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

function compiled(schema: Record<string, unknown>): z.ZodType<unknown> {
  const result = compileOutputSchema(schema);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.type;
}

function refusal(schema: Record<string, unknown>): string {
  const result = compileOutputSchema(schema);
  if (result.ok) {
    throw new Error('expected a refusal');
  }
  return result.message;
}

/** A schema zod's converter accepts and drops part of: a value that breaks it, and one that keeps it. */
const DROPPED_BY_THE_CONVERTER: Array<{ name: string; schema: Record<string, unknown>; breaks: unknown; keeps: unknown }> = [
  { name: 'minItems on an array with no items', schema: { type: 'object', properties: { a: { type: 'array', minItems: 2 } } }, breaks: { a: [1] }, keeps: { a: [1, 2] } },
  { name: 'maxItems on an array with no items', schema: { type: 'object', properties: { a: { type: 'array', maxItems: 1 } } }, breaks: { a: [1, 2] }, keeps: { a: [1] } },
  { name: 'additionalProperties: false inside an allOf branch', schema: { type: 'object', allOf: [{ properties: { a: { type: 'string' } }, additionalProperties: false }] }, breaks: { a: 'x', b: 1 }, keeps: { a: 'x' } },
  { name: 'contains', schema: { type: 'object', properties: { a: { type: 'array', contains: { const: 1 } } } }, breaks: { a: [2] }, keeps: { a: [2, 1] } },
  { name: 'minProperties', schema: { type: 'object', minProperties: 1 }, breaks: {}, keeps: { a: 1 } },
  { name: 'draft-07 dependencies', schema: { type: 'object', dependencies: { a: ['b'] } }, breaks: { a: 1 }, keeps: { a: 1, b: 2 } },
  { name: 'a required name with no property', schema: { type: 'object', required: ['a'] }, breaks: {}, keeps: { a: 1 } },
  { name: 'a typed keyword with no type', schema: { type: 'object', properties: { a: { maxLength: 2 } } }, breaks: { a: 'long' }, keeps: { a: 'ok' } },
  { name: 'items with no type, inside anyOf', schema: { type: 'object', properties: { a: { anyOf: [{ items: { type: 'string' } }] } } }, breaks: { a: [1] }, keeps: { a: ['x'] } },
  { name: 'a type an enum value breaks', schema: { type: 'object', properties: { a: { type: 'string', enum: ['x', 1] } } }, breaks: { a: 1 }, keeps: { a: 'x' } },
];

/** One assertion keyword at a time, in a nested position, with a value that breaks it and one that keeps it. */
const ENFORCED: Array<{ keyword: string; schema: Record<string, unknown>; breaks: unknown; keeps: unknown }> = [
  { keyword: 'type', schema: { type: 'object', properties: { a: { type: 'integer' } } }, breaks: { a: 1.5 }, keeps: { a: 2 } },
  { keyword: 'enum', schema: { type: 'object', properties: { a: { enum: ['low', 'high'] } } }, breaks: { a: 'mid' }, keeps: { a: 'low' } },
  { keyword: 'const', schema: { type: 'object', properties: { a: { const: 'event' } } }, breaks: { a: 'venue' }, keeps: { a: 'event' } },
  { keyword: 'required', schema: { type: 'object', properties: { a: { type: 'object', required: ['b'], properties: { b: { type: 'string' } } } } }, breaks: { a: {} }, keeps: { a: { b: 'x' } } },
  { keyword: 'additionalProperties', schema: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false }, breaks: { a: 'x', b: 1 }, keeps: { a: 'x' } },
  { keyword: 'items', schema: { type: 'object', properties: { a: { type: 'array', items: { type: 'string' } } } }, breaks: { a: ['x', 1] }, keeps: { a: ['x'] } },
  { keyword: 'prefixItems', schema: { type: 'object', properties: { a: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'integer' }] } } }, breaks: { a: ['x', 'y'] }, keeps: { a: ['x', 1] } },
  { keyword: 'minLength / maxLength', schema: { type: 'object', properties: { a: { type: 'string', minLength: 2, maxLength: 3 } } }, breaks: { a: 'abcd' }, keeps: { a: 'abc' } },
  { keyword: 'minimum / exclusiveMaximum', schema: { type: 'object', properties: { a: { type: 'number', minimum: 0, exclusiveMaximum: 1 } } }, breaks: { a: 1 }, keeps: { a: 0 } },
  { keyword: 'multipleOf', schema: { type: 'object', properties: { a: { type: 'integer', multipleOf: 5 } } }, breaks: { a: 7 }, keeps: { a: 10 } },
  { keyword: 'anyOf', schema: { type: 'object', properties: { a: { anyOf: [{ type: 'string' }, { type: 'null' }] } } }, breaks: { a: 1 }, keeps: { a: null } },
  { keyword: 'oneOf', schema: { type: 'object', properties: { a: { oneOf: [{ type: 'integer' }, { type: 'number', minimum: 10 }] } } }, breaks: { a: 12 }, keeps: { a: 3 } },
  { keyword: 'not', schema: { type: 'object', properties: { a: { not: { const: 'x' } } } }, breaks: { a: 'x' }, keeps: { a: 'y' } },
  { keyword: 'if / then / else', schema: { type: 'object', if: { required: ['a'] }, then: { required: ['b'] }, else: { required: ['c'] } }, breaks: { a: 1 }, keeps: { c: 1 } },
  { keyword: 'unevaluatedProperties', schema: { type: 'object', allOf: [{ properties: { a: { type: 'string' } } }], unevaluatedProperties: false }, breaks: { a: 'x', b: 1 }, keeps: { a: 'x' } },
  { keyword: 'additionalProperties: false, the subset\'s way to close an object', schema: { type: 'object', properties: { a: { type: 'object', properties: { k: { type: 'string', minLength: 1 } }, additionalProperties: false } } }, breaks: { a: { k: 'x', j: 1 } }, keeps: { a: { k: 'x' } } },
  { keyword: 'dependentRequired', schema: { type: 'object', dependentRequired: { a: ['b'] } }, breaks: { a: 1 }, keeps: { a: 1, b: 1 } },
];

/** Schemas refused before any model call: what the validator would not check, or could not use. */
const REFUSED: Array<{ name: string; schema: Record<string, unknown>; says: RegExp }> = [
  { name: 'an unknown keyword, deep in items', schema: { type: 'object', properties: { a: { type: 'array', items: { type: 'string', maxLenght: 2 } } } }, says: /unknown keyword: "maxLenght"/ },
  { name: 'an unknown keyword inside an allOf branch', schema: { type: 'object', allOf: [{ properties: { a: { type: 'string' } }, closed: true }] }, says: /unknown keyword: "closed"/ },
  { name: 'an unknown keyword inside anyOf', schema: { type: 'object', properties: { a: { anyOf: [{ type: 'string', nullable_: true }] } } }, says: /unknown keyword: "nullable_"/ },
  { name: 'a vendor extension', schema: { 'type': 'object', 'x-order': ['a'] }, says: /unknown keyword: "x-order"/ },
  { name: 'draft-04 additionalItems, which 2020-12 dropped', schema: { type: 'object', properties: { a: { type: 'array', additionalItems: false } } }, says: /unknown keyword: "additionalItems"/ },
  { name: 'OpenAPI discriminator', schema: { type: 'object', discriminator: { propertyName: 'kind' } }, says: /unknown keyword: "discriminator"/ },
  { name: 'any format (none is registered to check it)', schema: { type: 'object', properties: { a: { type: 'string', format: 'email' } } }, says: /"format" is not supported/ },
  { name: 'contentMediaType, which 2020-12 leaves unchecked', schema: { type: 'object', properties: { a: { type: 'string', contentMediaType: 'application/json' } } }, says: /"contentMediaType" is not supported/ },
  { name: 'then with no if', schema: { type: 'object', then: { required: ['a'] } }, says: /"then" without "if" is ignored/ },
  { name: 'minContains with no contains', schema: { type: 'object', properties: { a: { type: 'array', minContains: 2 } } }, says: /"minContains" without "contains" is ignored/ },
  { name: 'a $ref to another document', schema: { type: 'object', properties: { a: { $ref: 'https://schemas.example/a.json' } } }, says: /"\$ref" is not supported: write the schema out where it is used \(at #\/properties\/a\)/ },
  { name: 'another draft\'s $schema', schema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' }, says: /no schema with key or ref/ },
  { name: 'a schema that is not valid JSON Schema', schema: { type: 'object', properties: { a: { type: 'string', minLength: '2' } } }, says: /schema is invalid/ },
];

describe('compileOutputSchema', () => {
  it('holds an answer to the category-fit schema', () => {
    const type = compiled(CATEGORY_FIT);

    expect(type.safeParse({ items: [{ key: 'event:1', fits: [{ category: 'Music', reason: 'A concert.' }] }, { key: 'event:2', fits: [] }] }).success).toBe(true);
    expect(type.safeParse({ items: [{ key: 'event:1' }] }).success).toBe(false);
    expect(type.safeParse({ items: [{ key: 'event:1', fits: [{ category: 'Music' }] }] }).success).toBe(false);
    expect(type.safeParse({}).success).toBe(false);
  });

  it.each(DROPPED_BY_THE_CONVERTER)('holds the answer to $name, which zod\'s converter drops', ({ schema, breaks, keeps }) => {
    expect(z.fromJSONSchema(schema).safeParse(breaks).success).toBe(true);

    const type = compiled(schema);

    expect(type.safeParse(breaks).success).toBe(false);
    expect(type.safeParse(keeps).success).toBe(true);
  });

  it.each(ENFORCED)('enforces $keyword', ({ schema, breaks, keeps }) => {
    const type = compiled(schema);

    expect(type.safeParse(breaks).success).toBe(false);
    expect(type.safeParse(keeps).success).toBe(true);
  });

  it.each(REFUSED)('refuses $name', ({ schema, says }) => {
    expect(refusal(schema)).toMatch(/^cannot be used \(/);
    expect(refusal(schema)).toMatch(says);
  });

  it('lets annotations through, since the specification never checks them', () => {
    const type = compiled({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $comment: 'Answer of the category-fit skill.',
      type: 'object',
      title: 'Answer',
      description: 'One entry per item.',
      examples: [{ a: 'x' }],
      properties: { a: { type: 'string', default: 'x', readOnly: true, deprecated: false } },
    });

    expect(type.safeParse({ a: 'y' }).success).toBe(true);
    expect(type.safeParse({ a: 1 }).success).toBe(false);
  });

  it('tells the model the first place its answer broke the schema, and which key was not allowed', () => {
    const type = compiled({ type: 'object', required: ['items'], properties: { items: { type: 'array', items: { type: 'object', required: ['key'], properties: { key: { type: 'string' } }, additionalProperties: false } } } });

    expect(type.safeParse({ items: [{ key: 1 }, { key: 'event:2', note: 'x' }] }).error?.issues.map(issue => ({ path: issue.path, message: issue.message }))).toEqual([
      { path: ['items', 0, 'key'], message: 'must be string' },
    ]);
    expect(type.safeParse({ items: [{ key: 'event:1' }, { key: 'event:2', note: 'x' }] }).error?.issues.map(issue => ({ path: issue.path, message: issue.message }))).toEqual([
      { path: ['items', 1], message: 'must NOT have additional properties ("note")' },
    ]);
  });

  it('holds required and dependentRequired to the answer\'s own keys, never ones every object inherits', () => {
    const required = compiled({ type: 'object', required: ['constructor', 'toString'] });

    expect(required.safeParse({}).success).toBe(false);
    expect(required.safeParse(JSON.parse('{"constructor":1,"toString":2}')).success).toBe(true);

    const dependent = compiled({ type: 'object', dependentRequired: { a: ['toString'] } });

    expect(dependent.safeParse({ a: 1 }).success).toBe(false);
    expect(dependent.safeParse({ a: 1, toString: 'x' }).success).toBe(true);
  });

  it('tells why a schema is invalid in a few words, however long its keys are', () => {
    const key = 'k'.repeat(15_000);
    const message = refusal({ type: 'object', properties: { [key]: { type: 'string', minLength: '2' } } });

    expect(message).toMatch(/^cannot be used \(schema is invalid: data\/.*minLength must be integer\)$/);
    expect(message.length).toBeLessThan(250);
    expect(message).not.toContain('k'.repeat(101));

    const draft = refusal({ $schema: `https://schemas.example/${'d'.repeat(15_000)}`, type: 'object' });

    expect(draft).toMatch(/^cannot be used \(no schema with key or ref/);
    expect(draft.length).toBeLessThan(150);
  });

  it('keeps the findings short however long the answer and the schema are', () => {
    // A 19 000-character name the schema requires, broken by each of 5 000 items.
    const name = 'x'.repeat(19_000);
    const type = compiled({ type: 'object', properties: { a: { type: 'array', items: { type: 'object', required: [name] } } } });
    const issues = type.safeParse({ a: Array.from({ length: 5000 }, () => ({})) }).error?.issues ?? [];

    expect(issues.length).toBeGreaterThan(0);
    expect(issues.length).toBeLessThanOrEqual(5);
    // At most 100 characters each, so no finding quotes more than that of the caller's schema.
    expect(issues.every(issue => issue.message.length <= 100)).toBe(true);
    expect(issues[0]!.message).toMatch(/^must have required property 'xxx/);

    // Every branch of a failed anyOf is a finding of its own; at most five are told.
    const branches = compiled({ type: 'object', properties: { a: { anyOf: Array.from({ length: 50 }, (_, i) => ({ const: i })) } } });

    expect(branches.safeParse({ a: 'none' }).error?.issues.length).toBe(5);
  });

  it('returns the answer as the model wrote it', () => {
    const answer = { items: [{ key: 'event:1', fits: [], extra: true }] };

    expect(compiled(CATEGORY_FIT).parse(answer)).toEqual(answer);
  });
});
