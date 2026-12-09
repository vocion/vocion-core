/**
 * The JSON Schema a skill-turn caller may send (`POST /api/v1/skill-turns`):
 * what zod's `fromJSONSchema` (zod 4.3) converts into a check, and nothing it
 * would accept and then quietly not check.
 *
 * The converter throws on some keywords it cannot represent (`if`/`then`/`else`,
 * `dependentRequired`, `unevaluated*`, `not`), and that is already a 400. Others
 * it accepts and drops: an answer then passes validation without satisfying
 * the schema the caller sent, and the caller is told it does. This module
 * names those, read from the converter's source, so each is refused up front:
 *
 *   - keywords it never checks: `uniqueItems: true`, `contains`,
 *     `minContains`, `maxContains`, `minProperties`, `maxProperties`, the
 *     draft-07 `dependencies`, `$dynamicRef` and `$recursiveRef`;
 *   - `propertyNames`, which it checks only when given a type, and then
 *     applies `additionalProperties` to every key, declared ones included;
 *   - `additionalProperties` beside `patternProperties`, which it drops;
 *   - a `required` name with no entry in `properties`, which it never checks;
 *   - type-specific keywords (`properties`, `items`, `minLength`, …) on a
 *     schema with no `type`, which it converts to "anything";
 *   - anything beside `$ref`, `enum` or `const` that would narrow it further,
 *     since each of those ends the conversion of its schema. A `type` beside
 *     `enum`/`const` is allowed when every listed value already has that type.
 *
 * Annotations (`title`, `description`, `examples`, `format`, `default`,
 * `content*`, `readOnly`, `$comment`, …) are not assertions and pass.
 */

type JsonObject = Record<string, unknown>;

/** Keywords the converter accepts and never checks. `uniqueItems` only matters when true. */
const NEVER_CHECKED = ['contains', 'minContains', 'maxContains', 'minProperties', 'maxProperties', 'propertyNames', 'dependencies', '$dynamicRef', '$recursiveRef'] as const;

/** Keywords that only constrain a value of one JSON type, so they need a `type` to be converted. */
const TYPED_KEYWORDS = [
  'properties',
  'required',
  'additionalProperties',
  'patternProperties',
  'items',
  'prefixItems',
  'additionalItems',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
] as const;

/** Places a keyword holds a single subschema. */
const SINGLE_SUBSCHEMAS = ['additionalProperties', 'items', 'additionalItems', 'not'] as const;
/** Places a keyword holds a list of subschemas. */
const LIST_SUBSCHEMAS = ['prefixItems', 'items', 'anyOf', 'oneOf', 'allOf'] as const;
/** Places a keyword holds named subschemas. */
const MAP_SUBSCHEMAS = ['properties', 'patternProperties', '$defs', 'definitions'] as const;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The JSON Schema type of a value, as `type` names it.
 * @param value - A value listed in `enum` or `const`.
 * @param type - The type it is checked against.
 */
function hasType(value: unknown, type: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'integer':
      return Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isObject(value);
    default:
      return false;
  }
}

/**
 * Why this one schema object (not its subschemas) would be checked less than it says, or null.
 * @param schema - One schema object.
 */
function problemHere(schema: JsonObject): string | null {
  const keyword = NEVER_CHECKED.find(key => key in schema);
  if (keyword) {
    return `"${keyword}" is not supported`;
  }
  if (schema.uniqueItems === true) {
    return '"uniqueItems" is not supported';
  }
  if ('patternProperties' in schema && 'additionalProperties' in schema && schema.additionalProperties !== true) {
    return '"additionalProperties" beside "patternProperties" is not supported';
  }
  const properties = isObject(schema.properties) ? schema.properties : {};
  const unlisted = Array.isArray(schema.required) ? schema.required.find(name => typeof name !== 'string' || !(name in properties)) : undefined;
  if (unlisted !== undefined) {
    return `"required" names "${String(unlisted)}", which "properties" does not define`;
  }

  const closing = (['$ref', 'enum', 'const'] as const).find(key => key in schema);
  if (closing) {
    const typed = TYPED_KEYWORDS.find(key => key in schema);
    if (typed) {
      return `"${typed}" beside "${closing}" is not supported`;
    }
    if ('type' in schema) {
      if (closing === '$ref') {
        return '"type" beside "$ref" is not supported';
      }
      const values = closing === 'enum' ? (Array.isArray(schema.enum) ? schema.enum : []) : [schema.const];
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!values.every(value => types.some(type => hasType(value, type)))) {
        return `"${closing}" lists a value that "type" does not allow`;
      }
    }
    return null;
  }
  if (!('type' in schema)) {
    const typed = TYPED_KEYWORDS.find(key => key in schema);
    if (typed) {
      return `"${typed}" needs a "type" beside it`;
    }
  }
  return null;
}

/**
 * The subschemas of one schema object, each with its path.
 * @param schema - One schema object.
 * @param path - Its own path.
 */
function subschemas(schema: JsonObject, path: string): Array<[unknown, string]> {
  const found: Array<[unknown, string]> = [];
  for (const key of SINGLE_SUBSCHEMAS) {
    if (isObject(schema[key])) {
      found.push([schema[key], `${path}/${key}`]);
    }
  }
  for (const key of LIST_SUBSCHEMAS) {
    const list = schema[key];
    if (Array.isArray(list)) {
      list.forEach((item, index) => found.push([item, `${path}/${key}/${index}`]));
    }
  }
  for (const key of MAP_SUBSCHEMAS) {
    const map = schema[key];
    if (isObject(map)) {
      for (const [name, item] of Object.entries(map)) {
        found.push([item, `${path}/${key}/${name}`]);
      }
    }
  }
  return found;
}

/**
 * The first place a schema says something zod's converter would accept and not check.
 * @param schema - The caller's output schema.
 * @returns A sentence naming the place (a JSON pointer) and the keyword, or null when every part is checked.
 */
export function uncheckedSchemaPart(schema: unknown): string | null {
  const queue: Array<[unknown, string]> = [[schema, '#']];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [node, path] = next;
    if (!isObject(node)) {
      continue;
    }
    const problem = problemHere(node);
    if (problem) {
      return `${problem} (at ${path}), so it would not be checked`;
    }
    queue.push(...subschemas(node, path));
  }
  return null;
}
