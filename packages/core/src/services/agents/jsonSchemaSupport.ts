/**
 * The JSON Schema a skill-turn caller sends (`POST /api/v1/skill-turns`),
 * turned into the check `runSkillTurn` holds every answer to.
 *
 * The check is the caller's own schema, run by a JSON Schema validator (Ajv,
 * draft 2020-12), not a conversion of it into another type system: a
 * converter that drops what it cannot represent lets an answer through that
 * the schema forbids, and a list of what it drops can never be shown to be
 * complete. So every keyword in the schema, at any depth, is one of:
 *
 *   - an assertion of JSON Schema 2020-12, checked on every answer (the
 *     applicator, validation, unevaluated and format-free core keywords:
 *     `type`, `enum`, `const`, `properties`, `required`, `items`, `minItems`,
 *     `allOf`, `$ref`, …, plus the draft-07 `definitions` / `dependencies`
 *     and OpenAPI's `nullable`, which the validator also checks);
 *   - an annotation the specification itself never checks: `title`,
 *     `description`, `default`, `examples`, `readOnly`, `writeOnly`,
 *     `deprecated`, `$comment`, and the identifiers `$id`, `$anchor`,
 *     `$schema` (2020-12 only), `$vocabulary`;
 *   - or the caller's error, a 400 before any model call: an unknown keyword
 *     (strict mode), a keyword that would have no effect where it stands
 *     (`then` with no `if`, `minContains` with no `contains`), any `format`
 *     (no format is registered, so none could be checked), the content
 *     keywords (`contentMediaType`, `contentEncoding`, `contentSchema`, which
 *     2020-12 makes annotations a reader may take for checks), a `$ref` the
 *     schema cannot resolve on its own, and a schema that is not valid JSON
 *     Schema.
 *
 * The validator's findings reach the model as the corrective retry's reason,
 * so an answer that breaks a deep rule is told which path and why.
 */

import type { ErrorObject } from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import { z } from 'zod';

/** 2020-12 annotations a reader could take for checks; removed so using one is a 400. */
const UNCHECKED_ANNOTATIONS = ['contentMediaType', 'contentEncoding', 'contentSchema'] as const;

/**
 * A validator that refuses anything it would not check. A new instance per
 * schema: Ajv caches compiled schemas by object, and each request brings a
 * new object, so a shared instance would only grow.
 */
function strictValidator(): Ajv2020 {
  const ajv = new Ajv2020({
    // Unknown keywords, unknown formats and keywords with no effect throw.
    strict: true,
    // Legal JSON Schema that strict mode would also refuse: `properties`
    // without `type`, a tuple without `maxItems`, `required` naming a
    // property `properties` does not list. Each is checked as the spec says.
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    allErrors: true,
    logger: false,
  });
  for (const keyword of UNCHECKED_ANNOTATIONS) {
    ajv.removeKeyword(keyword);
  }
  return ajv;
}

/**
 * A JSON pointer into the answer as a path of keys and indexes.
 * @param pointer - The validator's `instancePath`, e.g. `/items/0/key`.
 */
function pathOf(pointer: string): Array<string | number> {
  return pointer
    .split('/')
    .slice(1)
    .map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map(part => (/^(?:0|[1-9]\d*)$/.test(part) ? Number(part) : part));
}

/**
 * One finding, in words the model can act on: the name of the key a rule
 * refused is in the finding's params, not in its message.
 * @param error - One validator finding.
 */
function messageOf(error: ErrorObject): string {
  const message = error.message ?? `fails "${error.keyword}"`;
  const name = error.params.additionalProperty ?? error.params.unevaluatedProperty;
  return typeof name === 'string' ? `${message} ("${name}")` : message;
}

/**
 * Compile a caller's output schema into the type a skill turn validates its answer with.
 * @param schema - The caller's JSON Schema.
 * @returns The type (it accepts exactly the values the schema accepts, and returns them unchanged), or why the schema is refused.
 */
export function compileOutputSchema(schema: Record<string, unknown>): { ok: true; type: z.ZodType<unknown> } | { ok: false; message: string } {
  let validate: ReturnType<Ajv2020['compile']>;
  try {
    validate = strictValidator().compile(schema);
  } catch (error) {
    return { ok: false, message: `cannot be used (${error instanceof Error ? error.message : String(error)})` };
  }
  const type = z.unknown().superRefine((value, ctx) => {
    if (validate(value)) {
      return;
    }
    for (const error of validate.errors ?? []) {
      ctx.addIssue({ code: 'custom', path: pathOf(error.instancePath), message: messageOf(error) });
    }
  });
  return { ok: true, type };
}
