/**
 * The part of JSON Schema 2020-12 a skill-turn caller may use for its answer
 * (`POST /api/v1/skill-turns`), checked by one walk before the validator ever
 * sees the schema.
 *
 * The validator runs in the process every workspace shares, on a schema any
 * workspace token can send, so the accepted input is a subset whose cost is
 * bounded by construction rather than a list of known-bad inputs:
 *
 *   - no caller-written regular expression (`pattern`, `patternProperties`,
 *     `propertyNames`): the built-in engine backtracks, and one pattern like
 *     `^(a+)+$` freezes the process on a 30-character answer;
 *   - no reference or identity keyword (`$ref`, `$defs`, `definitions`,
 *     `$dynamicRef`, `$dynamicAnchor`, `$recursiveRef`, `$recursiveAnchor`,
 *     `$anchor`, `$id`, `$vocabulary`): a shared definition is compiled once
 *     per use (one schema cost seconds and a gigabyte to compile), a
 *     self-reference recurses until the stack runs out, and an unreferenced
 *     definition is never compiled, so nothing in it is checked. A caller
 *     writes the definition out where it is used;
 *   - no `uniqueItems`: its check compares every pair of items, and the
 *     schema can repeat it on the same array once per subschema;
 *   - no keyword the validator would not check (`format`, the content
 *     keywords) and no keyword outside the lists below;
 *   - at most {@link OUTPUT_SCHEMA_LIMITS.maxDepth} levels deep, at most
 *     {@link OUTPUT_SCHEMA_LIMITS.maxSchemas} schemas in all, and at most
 *     {@link OUTPUT_SCHEMA_LIMITS.maxRepeatedSchemas} of them where they apply
 *     to every item or extra key of the answer.
 *
 * Without references every subschema is a distinct node. One that sits at a
 * fixed place in the answer (under `properties`, `prefixItems`, `allOf`, …)
 * applies to at most one value; one under a repeating keyword applies to each
 * item, which is why those are counted apart. Compiling is linear in the
 * schema (with Ajv's code optimizer off, see `jsonSchemaSupport.ts`).
 *
 * The walk recurses at most `maxDepth + 1` levels and visits each value of
 * the schema at most once, so it cannot overflow or run long itself.
 */

/** The bounds of a schema's shape. */
export const OUTPUT_SCHEMA_LIMITS = {
  /** The root is depth 1; a subschema is one deeper than the schema holding it, and an array or object nested inside a keyword's value (`enum`, `const`, `default`, …) one deeper than what holds it. */
  maxDepth: 32,
  /** Every object that is a schema, the root included. */
  maxSchemas: 2000,
  /**
   * Schemas under `items`, `contains`, `additionalProperties`,
   * `unevaluatedItems` or `unevaluatedProperties`: each is applied to every
   * item or extra key of the answer, so their number multiplies the answer's
   * size (1 300 of them on an 8 000-item answer took 1.4 s to validate).
   */
  maxRepeatedSchemas: 200,
} as const;

/** Keywords whose schema applies to every item or extra key of the answer, not to one place in it. */
const REPEATING = new Set<string>(['items', 'contains', 'additionalProperties', 'unevaluatedItems', 'unevaluatedProperties']);
/** Keywords whose value is one schema. */
const ONE_SCHEMA = ['additionalProperties', 'unevaluatedProperties', 'items', 'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else'] as const;
/** Keywords whose value is an object of schemas (`dependencies` values may also be a list of names). */
const SCHEMA_MAP = ['properties', 'dependentSchemas', 'dependencies'] as const;
/** Keywords whose value is a list of schemas. */
const SCHEMA_LIST = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const;
/** Checked keywords whose value is data, not a schema. */
const ASSERTIONS = [
  'type',
  'enum',
  'const',
  'nullable',
  'required',
  'dependentRequired',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
] as const;
/** Annotations the specification never checks. */
const ANNOTATIONS = ['title', 'description', 'default', 'examples', 'readOnly', 'writeOnly', 'deprecated', '$comment'] as const;

/** Every keyword accepted in any schema, plus `$schema` at the root. */
export const ACCEPTED_KEYWORDS: readonly string[] = [...ONE_SCHEMA, ...SCHEMA_MAP, ...SCHEMA_LIST, ...ASSERTIONS, ...ANNOTATIONS];

/** Why a keyword the validator knows is still refused. */
const REFUSED_BECAUSE: Record<string, string> = {
  pattern: 'runs a regular expression',
  patternProperties: 'runs a regular expression',
  propertyNames: 'is not supported (it exists to run a regular expression on keys)',
  $ref: 'is not supported: write the schema out where it is used',
  $defs: 'is not supported: write the schema out where it is used',
  definitions: 'is not supported: write the schema out where it is used',
  $dynamicRef: 'is not supported: write the schema out where it is used',
  $dynamicAnchor: 'is not supported: write the schema out where it is used',
  $recursiveRef: 'is not supported: write the schema out where it is used',
  $recursiveAnchor: 'is not supported: write the schema out where it is used',
  $anchor: 'is not supported: write the schema out where it is used',
  $id: 'is not supported: write the schema out where it is used',
  $vocabulary: 'is not supported',
  $schema: 'is only allowed at the root',
  uniqueItems: 'is not supported (its check compares every pair of items)',
  format: 'is not supported (no format is checked)',
  contentMediaType: 'is not supported (2020-12 never checks it)',
  contentEncoding: 'is not supported (2020-12 never checks it)',
  contentSchema: 'is not supported (2020-12 never checks it)',
};

const ACCEPTED = new Set(ACCEPTED_KEYWORDS);
const ONE = new Set<string>(ONE_SCHEMA);
const MAP = new Set<string>(SCHEMA_MAP);
const LIST = new Set<string>(SCHEMA_LIST);

/** Thrown inside the walk to stop at the first problem. */
class ShapeRefusal extends Error {}

/**
 * A JSON pointer segment, escaped, and cut short so a refusal stays short.
 * @param key - An object key or array index.
 */
function segment(key: string | number): string {
  const text = String(key).replace(/~/g, '~0').replace(/\//g, '~1');
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

/**
 * A pointer short enough for a refusal: its last part, where the problem is.
 * @param at - The full pointer.
 */
function where(at: string): string {
  // Built from the caller's keys: no refusal quotes more than 100 characters of what a caller sent.
  return at.length > 100 ? `…${at.slice(-100)}` : at;
}

type Walk = { schemas: number; repeated: number };

function deeper(depth: number, at: string): number {
  if (depth + 1 > OUTPUT_SCHEMA_LIMITS.maxDepth) {
    throw new ShapeRefusal(`nests deeper than ${OUTPUT_SCHEMA_LIMITS.maxDepth} levels at ${where(at)}`);
  }
  return depth + 1;
}

/**
 * A keyword's value that is data: only its depth matters here.
 * @param value - The value.
 * @param depth - The depth of the value itself.
 * @param at - Its pointer, for the refusal.
 */
function visitData(value: unknown, depth: number, at: string): void {
  if (value === null || typeof value !== 'object') {
    return;
  }
  const entries: Array<[string | number, unknown]> = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value);
  for (const [key, child] of entries) {
    if (child !== null && typeof child === 'object') {
      const next = `${at}/${segment(key)}`;
      visitData(child, deeper(depth, next), next);
    }
  }
}

/**
 * One schema and everything under it.
 * @param schema - The schema (an object or a boolean; anything else is left to the validator to refuse).
 * @param depth - Its depth, the root being 1.
 * @param at - Its pointer.
 * @param walk - The running counts of schemas.
 * @param repeated - Whether it sits under a keyword that applies it to every item or extra key.
 */
function visitSchema(schema: unknown, depth: number, at: string, walk: Walk, repeated: boolean): void {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    visitData(schema, depth, at);
    return;
  }
  walk.schemas += 1;
  if (walk.schemas > OUTPUT_SCHEMA_LIMITS.maxSchemas) {
    throw new ShapeRefusal(`has more than ${OUTPUT_SCHEMA_LIMITS.maxSchemas} schemas`);
  }
  if (repeated) {
    walk.repeated += 1;
    if (walk.repeated > OUTPUT_SCHEMA_LIMITS.maxRepeatedSchemas) {
      throw new ShapeRefusal(`has more than ${OUTPUT_SCHEMA_LIMITS.maxRepeatedSchemas} schemas under items, contains, additionalProperties, unevaluatedItems and unevaluatedProperties`);
    }
  }
  for (const [keyword, value] of Object.entries(schema)) {
    const here = `${at}/${segment(keyword)}`;
    if (keyword === '$schema' && depth === 1) {
      continue;
    }
    if (!ACCEPTED.has(keyword)) {
      const why = Object.hasOwn(REFUSED_BECAUSE, keyword) ? REFUSED_BECAUSE[keyword] : undefined;
      throw new ShapeRefusal(why ? `"${keyword}" ${why} (at ${where(at)})` : `unknown keyword: "${segment(keyword)}" (at ${where(at)})`);
    }
    if (ONE.has(keyword)) {
      visitSchema(value, deeper(depth, here), here, walk, repeated || REPEATING.has(keyword));
    } else if ((MAP.has(keyword) || LIST.has(keyword)) && value !== null && typeof value === 'object') {
      const children: Array<[string | number, unknown]> = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value);
      for (const [key, child] of children) {
        const next = `${here}/${segment(key)}`;
        visitSchema(child, deeper(depth, next), next, walk, repeated);
      }
    } else {
      visitData(value, depth, here);
    }
  }
}

/**
 * Hold a caller's output schema to the accepted subset and its limits.
 * @param schema - The caller's JSON Schema, as parsed from the request.
 * @returns Nothing wrong, or the first thing wrong in one sentence.
 */
export function checkOutputSchemaShape(schema: Record<string, unknown>): { ok: true } | { ok: false; message: string } {
  try {
    visitSchema(schema, 1, '#', { schemas: 0, repeated: 0 }, false);
    return { ok: true };
  } catch (error) {
    if (error instanceof ShapeRefusal) {
      return { ok: false, message: error.message };
    }
    throw error;
  }
}
