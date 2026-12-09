/**
 * Which JSON Schemas a skill-turn caller may send: every part either checked
 * by zod's converter or refused. Each refused case is first shown to pass the
 * converter unchecked, so the test fails the day zod starts checking it and
 * the refusal can be lifted.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { uncheckedSchemaPart } from './jsonSchemaSupport';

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

/** A schema the converter accepts, a value that breaks it, and what the refusal names. */
const UNCHECKED: Array<{ name: string; schema: Record<string, unknown>; breaks: unknown; refusal: string }> = [
  { name: 'uniqueItems', schema: { type: 'object', properties: { a: { type: 'array', uniqueItems: true } } }, breaks: { a: ['x', 'x'] }, refusal: '"uniqueItems" is not supported (at #/properties/a)' },
  { name: 'contains', schema: { type: 'object', properties: { a: { type: 'array', contains: { const: 1 } } } }, breaks: { a: [2] }, refusal: '"contains" is not supported (at #/properties/a)' },
  { name: 'minProperties', schema: { type: 'object', minProperties: 1 }, breaks: {}, refusal: '"minProperties" is not supported (at #)' },
  { name: 'propertyNames', schema: { type: 'object', propertyNames: { pattern: '^x' } }, breaks: { y: 1 }, refusal: '"propertyNames" is not supported (at #)' },
  { name: 'dependencies', schema: { type: 'object', dependencies: { a: ['b'] } }, breaks: { a: 1 }, refusal: '"dependencies" is not supported (at #)' },
  { name: 'a required name with no property', schema: { type: 'object', required: ['a'] }, breaks: {}, refusal: '"required" names "a", which "properties" does not define (at #)' },
  { name: 'additionalProperties beside patternProperties', schema: { type: 'object', patternProperties: { '^x': { type: 'string' } }, additionalProperties: false }, breaks: { y: 1 }, refusal: '"additionalProperties" beside "patternProperties" is not supported (at #)' },
  { name: 'typed keywords with no type', schema: { type: 'object', properties: { a: { maxLength: 2 } } }, breaks: { a: 'long' }, refusal: '"maxLength" needs a "type" beside it (at #/properties/a)' },
  { name: 'items with no type', schema: { type: 'object', properties: { a: { anyOf: [{ items: { type: 'string' } }] } } }, breaks: { a: [1] }, refusal: '"items" needs a "type" beside it (at #/properties/a/anyOf/0)' },
  { name: 'a type an enum value breaks', schema: { type: 'object', properties: { a: { type: 'string', enum: ['x', 1] } } }, breaks: { a: 1 }, refusal: '"enum" lists a value that "type" does not allow (at #/properties/a)' },
  { name: 'a narrowing keyword beside $ref', schema: { type: 'object', $defs: { s: { type: 'string' } }, properties: { a: { $ref: '#/$defs/s', maxLength: 2 } } }, breaks: { a: 'long' }, refusal: '"maxLength" beside "$ref" is not supported (at #/properties/a)' },
];

describe('uncheckedSchemaPart', () => {
  it('passes the category-fit schema and the keywords the converter checks', () => {
    expect(uncheckedSchemaPart(CATEGORY_FIT)).toBeNull();
    expect(uncheckedSchemaPart({
      type: 'object',
      title: 'Answer',
      required: ['level', 'n', 'tags', 'note'],
      additionalProperties: false,
      properties: {
        level: { type: 'string', enum: ['low', 'high'], description: 'How sure.' },
        n: { type: 'integer', minimum: 0, multipleOf: 2 },
        tags: { type: 'array', items: { type: 'string', maxLength: 20 }, maxItems: 5, uniqueItems: false },
        note: { type: ['string', 'null'], format: 'email' },
        kind: { const: 'event' },
        ref: { $ref: '#/$defs/when' },
      },
      $defs: { when: { type: 'string', pattern: '^\\d{4}' } },
    })).toBeNull();
  });

  it.each(UNCHECKED)('refuses $name, which the converter accepts without checking', ({ schema, breaks, refusal }) => {
    expect(z.fromJSONSchema(schema).safeParse(breaks).success).toBe(true);
    expect(uncheckedSchemaPart(schema)).toBe(`${refusal}, so it would not be checked`);
  });
});
