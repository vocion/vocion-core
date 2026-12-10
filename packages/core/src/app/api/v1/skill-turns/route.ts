import { NextResponse } from 'next/server';
import { runSkillTurn, SKILL_TURN_DEFAULT_TIMEOUT_MS } from '@/services/agents/skillTurn';
import { boundedMessage, lazyOutputSchema, readSkillTurnRequest, SKILL_TURN_LIMITS, skillTurnFailureKind } from '@/services/agents/skillTurnRequest';
import { assertWorkspaceRunning, WorkspacePausedError } from '@/services/workspacePause';
import { authApi, isErrorResponse, jsonError, readJsonBodyWithin } from '../_shared';

/**
 * POST /api/v1/skill-turns  { skillSlug, task, outputSchema, outputInstruction }
 *
 * Run one workspace skill as a single scoped model turn and get its answer
 * back as JSON that satisfies the schema you sent: judgement from a skill,
 * without a conversation or a mission around it.
 *
 * Body: `{ skillSlug, agentSlug?, task, context?, outputSchema,
 * outputInstruction, maxAnswerRetries?, timeoutMs? }`, a JSON object of at
 * most 524 288 bytes (512 KB) as sent. `skillSlug` names a skill of the
 * caller's workspace. `agentSlug` names the agent whose settings the turn
 * borrows; absent, the first agent that mounts the skill. Both are slugs of
 * at most 100 characters (lowercase, starting with a letter; letters,
 * digits, dashes, underscores). `task` is 1–8000 characters. `context` is at
 * most 20 `{ title, body }` blocks, each title at most 200 characters and the
 * bodies at most 120 000 characters together. `outputSchema` is a JSON
 * Schema with `"type": "object"` at the root (JSON Schema 2020-12), at most
 * 20 000 characters as JSON. Every answer is checked against that schema
 * itself, at every depth, by a JSON Schema validator, and the schema must fit
 * a bounded subset. Checked:
 * `type`, `enum`, `const`, `nullable`, `properties`, `required`,
 * `additionalProperties`, `unevaluatedProperties`, `minProperties`,
 * `maxProperties`, `dependentRequired`, `dependentSchemas`, `dependencies`,
 * `items`, `prefixItems`, `unevaluatedItems`, `contains`, `minContains`,
 * `maxContains`, `minItems`, `maxItems`, `minLength`, `maxLength`,
 * `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
 * `multipleOf`, `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`.
 * `required` and the dependency keywords read the answer's own keys.
 * Annotations: `title`, `description`, `default`, `examples`, `readOnly`,
 * `writeOnly`, `deprecated`, `$comment`, and `$schema` (2020-12, root only).
 * Anything else is a 400: the keywords that run a regular expression
 * (`pattern`, `patternProperties`, `propertyNames`), every reference or
 * identity keyword (`$ref`, `$defs`, `definitions`, `$dynamicRef`,
 * `$dynamicAnchor`, `$recursiveRef`, `$recursiveAnchor`, `$anchor`, `$id`,
 * `$vocabulary`; write a shared schema out where it is used),
 * `uniqueItems`, `format`, the content keywords, any unknown keyword, a
 * keyword with no effect where it stands (`then` with no `if`), a schema
 * that is not valid JSON Schema, and a schema more than 32 levels deep, with
 * more than 2 000 schemas, or with more than 200 under `items`, `contains`,
 * `additionalProperties`, `unevaluatedItems` and `unevaluatedProperties`.
 * `outputInstruction` (at most 4000 characters) describes the fields in
 * words. `maxAnswerRetries` (0–3, default 2) caps the corrective retries an
 * answer that does not validate gets. `timeoutMs` is 1000–120000 (default
 * 60000).
 *
 * The turn has no tools: it can look nothing up and write nothing. Its model
 * is the workspace's `skillTurn` role, and what it spends is charged to the
 * workspace's budget like any skill turn.
 *
 * Answers `{ output, toolCalls, durationMs }`. 413 for a body over 512 KB
 * (nothing of it is parsed); 400 for a body that is not a JSON object, fails
 * these rules (at most five problems named), or a schema the validator cannot
 * use or would not fully check; 409 WORKSPACE_PAUSED while the workspace is
 * paused (no model call is made); 404 when the skill is not
 * applied to the workspace, the named agent does not exist, or no agent
 * mounts the skill; 402 when the agent's, the skill-turn feature's or the
 * workspace's hard budget cap is spent (no model call is made); 422 when the
 * model's answer never satisfied the schema (the message names the first
 * broken rule); 504 when a model call was cut off at `timeoutMs`. Every 4xx
 * message is at most 500 characters and quotes at most 100 characters of
 * anything the caller sent.
 *
 * The checks run cheapest first, and when a request has two faults the
 * first in this order answers: 401 or 429 (credentials and rate limits);
 * 413 size; 400 for the body and every bounded rule (sizes, slugs, the
 * schema's length and subset walk); 409 paused; 404 agent, then skill; 400 for a schema the validator refuses when
 * it compiles it; 402 budget; then the model's 422 or 504. So a schema that
 * passes the subset walk but fails to compile, sent while the workspace is
 * paused or naming a missing skill, is answered 409 or 404: the compile is
 * the costliest check before the model and runs only for a turn that can run.
 * Auth: tenant API token or dashboard session.
 * @param req - The request.
 */
export async function POST(req: Request) {
  const caller = await authApi(req);
  if (isErrorResponse(caller)) {
    return caller;
  }
  const body = await readJsonBodyWithin(req, SKILL_TURN_LIMITS.bodyBytes);
  if (isErrorResponse(body)) {
    return body;
  }
  const parsed = readSkillTurnRequest({
    skillSlug: body.skillSlug,
    agentSlug: body.agentSlug,
    task: body.task,
    context: body.context,
    outputSchema: body.outputSchema,
    outputInstruction: body.outputInstruction,
    maxAnswerRetries: body.maxAnswerRetries,
    timeoutMs: body.timeoutMs,
  });
  if (!parsed.ok) {
    return jsonError('VALIDATION_FAILED', parsed.message, 400);
  }

  const timeoutMs = parsed.request.timeoutMs ?? SKILL_TURN_DEFAULT_TIMEOUT_MS;
  try {
    // The workspace's off switch holds a skill turn asked for over HTTP like
    // any other work started from outside a person's chat.
    await assertWorkspaceRunning(caller.orgId, 'skill_turn');
    const { output, toolCalls, durationMs } = await runSkillTurn({
      ...parsed.request,
      // Compiled inside the turn, once the agent and skill are found: a turn
      // that cannot run never pays for the compile.
      outputSchema: lazyOutputSchema(parsed.request.outputSchema),
      orgId: caller.orgId,
      toolAllowlist: [],
      userId: caller.actorId,
      refuseOverBudget: true,
      reportTimeout: true,
      // The schema is the caller's: why an answer broke it stays short.
      capAnswerError: true,
    });
    return NextResponse.json({ output, toolCalls, durationMs });
  } catch (error) {
    if (error instanceof WorkspacePausedError) {
      return jsonError(error.code, boundedMessage(error.message), 409);
    }
    const message = boundedMessage(error instanceof Error ? error.message : String(error));
    switch (skillTurnFailureKind(error)) {
      case 'invalid_request':
        return jsonError('VALIDATION_FAILED', message, 400);
      case 'not_found':
        return jsonError('NOT_FOUND', message, 404);
      case 'budget_exceeded':
        return jsonError('BUDGET_EXCEEDED', message, 402);
      case 'answer_invalid':
        return jsonError('ANSWER_INVALID', message, 422);
      case 'timeout':
        return jsonError('TIMEOUT', `The skill turn did not finish within ${timeoutMs} ms.`, 504);
      default:
        throw error;
    }
  }
}
