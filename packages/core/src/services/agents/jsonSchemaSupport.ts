/**
 * The JSON Schema a skill-turn caller sends (`POST /api/v1/skill-turns`),
 * turned into the check `runSkillTurn` holds every answer to.
 *
 * The check is the caller's own schema, run by a JSON Schema validator (Ajv,
 * draft 2020-12), not a conversion of it into another type system: a
 * converter that drops what it cannot represent lets an answer through that
 * the schema forbids. The schema must first fit the bounded subset in
 * `outputSchemaSubset.ts` (no regular expressions, no references, no
 * `uniqueItems`, at most 32 levels, 2 000 schemas, 200 of them under a
 * keyword that repeats them per item), because the validator
 * runs in the process every workspace shares. Within it, every keyword at
 * every depth is one of:
 *
 *   - an assertion, checked on every answer: `type`, `enum`, `const`,
 *     `nullable`, `properties`, `required`, `additionalProperties`,
 *     `unevaluatedProperties`, `minProperties`, `maxProperties`,
 *     `dependentRequired`, `dependentSchemas`, the draft-07 `dependencies`,
 *     `items`, `prefixItems`, `unevaluatedItems`, `contains`, `minContains`,
 *     `maxContains`, `minItems`, `maxItems`, `minLength`, `maxLength`,
 *     `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
 *     `multipleOf`, `allOf`, `anyOf`, `oneOf`, `not`, `if` / `then` / `else`;
 *   - an annotation the specification itself never checks: `title`,
 *     `description`, `default`, `examples`, `readOnly`, `writeOnly`,
 *     `deprecated`, `$comment`, and `$schema` (2020-12, root only);
 *   - or the caller's error, a 400 before any model call: anything else, a
 *     keyword that would have no effect where it stands (`then` with no
 *     `if`, `minContains` with no `contains`), and a schema that is not valid
 *     JSON Schema.
 *
 * The validator stops at the first failing rule, and at most
 * {@link MAX_FINDINGS} findings, each cut to {@link MAX_FINDING_CHARS}
 * characters, reach the model as the corrective retry's reason, so an answer
 * that breaks a deep rule is told which path and why without the text
 * growing with the answer.
 */

import type { ErrorObject } from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import { z } from 'zod';
import { checkOutputSchemaShape } from './outputSchemaSubset';

/** The most findings one failed answer reports. */
const MAX_FINDINGS = 5;
/**
 * The longest one finding's message, and a refusal's reason, may be: a
 * finding can quote a name from the caller's schema (`must have required
 * property '…'`), and no message quotes more than this of anything a caller sent.
 */
const MAX_FINDING_CHARS = 100;
const MAX_PATH_KEY_CHARS = 60;

/**
 * A validator that refuses anything it would not check. A new instance per
 * schema: Ajv caches compiled schemas by object, and each request brings a
 * new object, so a shared instance would only grow.
 */
function strictValidator(): Ajv2020 {
  const ajv = new Ajv2020({
    // Keywords with no effect throw; unknown keywords too, behind the subset walk.
    strict: true,
    // Legal JSON Schema that strict mode would also refuse: `properties`
    // without `type`, a tuple without `maxItems`, `required` naming a
    // property `properties` does not list. Each is checked as the spec says.
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    // The first failing rule only: with every finding, one rule broken by
    // each item of a long answer made an error text of megabytes.
    allErrors: false,
    // The subset has no `$ref`; kept off so one could never be inlined per use.
    inlineRefs: false,
    // The optimizer's passes grow faster than the code: 1 400 oneOf branches
    // took 480 ms to compile with it and 130 ms without.
    code: { optimize: false },
    // `required: ["constructor"]` must find the answer's OWN key: by default
    // the check reads inherited ones too, so `{}` passed it.
    ownProperties: true,
    logger: false,
  });
  return ajv;
}

/**
 * Text cut to `max` characters, marked where it was cut.
 * @param text - The text.
 * @param max - The longest it may be.
 */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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
    .map(part => (/^(?:0|[1-9]\d*)$/.test(part) ? Number(part) : clip(part, MAX_PATH_KEY_CHARS)));
}

/**
 * Why the schema itself is not valid JSON Schema, from the validator's first
 * finding against the 2020-12 meta-schema: where (the pointer's last part)
 * and what. Neither can grow with the schema.
 * @param errors - The validator's findings.
 */
function invalidSchemaReason(errors: ErrorObject[] | null | undefined): string {
  const first = errors?.[0];
  if (!first) {
    return 'schema is invalid';
  }
  const at = pathOf(first.instancePath).join('/');
  const where = at.length > MAX_FINDING_CHARS ? `…${at.slice(-MAX_FINDING_CHARS)}` : at;
  return `schema is invalid: data${where ? `/${where}` : ''} ${clip(first.message ?? `fails "${first.keyword}"`, MAX_FINDING_CHARS)}`;
}

/**
 * One finding, in words the model can act on: the name of the key a rule
 * refused is in the finding's params, not in its message.
 * @param error - One validator finding.
 */
function messageOf(error: ErrorObject): string {
  const message = error.message ?? `fails "${error.keyword}"`;
  const name = error.params.additionalProperty ?? error.params.unevaluatedProperty;
  return clip(typeof name === 'string' ? `${message} ("${clip(name, MAX_PATH_KEY_CHARS)}")` : message, MAX_FINDING_CHARS);
}

/**
 * Compile a caller's output schema into the type a skill turn validates its answer with.
 * @param schema - The caller's JSON Schema.
 * @returns The type (it accepts exactly the values the schema accepts, and returns them unchanged), or why the schema is refused.
 */
export function compileOutputSchema(schema: Record<string, unknown>): { ok: true; type: z.ZodType<unknown> } | { ok: false; message: string } {
  const shape = checkOutputSchemaShape(schema);
  if (!shape.ok) {
    return { ok: false, message: `cannot be used (${shape.message})` };
  }
  let validate: ReturnType<Ajv2020['compile']>;
  try {
    // The meta-schema check first, so its reason is told in a bounded form
    // rather than the validator's text, which lists the schema's own path.
    const ajv = strictValidator();
    if (!ajv.validateSchema(schema)) {
      return { ok: false, message: `cannot be used (${invalidSchemaReason(ajv.errors)})` };
    }
    validate = ajv.compile(schema);
  } catch (error) {
    return { ok: false, message: `cannot be used (${clip(error instanceof Error ? error.message : String(error), MAX_FINDING_CHARS)})` };
  }
  const type = z.unknown().superRefine((value, ctx) => {
    if (validate(value)) {
      return;
    }
    for (const error of (validate.errors ?? []).slice(0, MAX_FINDINGS)) {
      ctx.addIssue({ code: 'custom', path: pathOf(error.instancePath), message: messageOf(error) });
    }
  });
  return { ok: true, type };
}
