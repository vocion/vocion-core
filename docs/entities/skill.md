# Skill — `skills/<slug>/SKILL.md`

A skill is a unit of work written for the model to read: YAML frontmatter on
top, then the procedure in Markdown. It is mounted into the agent's virtual
filesystem and read on the model's own judgement — the description line is what
the agent uses to decide whether this skill is relevant at all.

| | |
|---|---|
| **Path** | `skills/<slug>/SKILL.md`, plus any sibling resource files in the same folder |
| **Schema** | `PlaybookManifestSchema` (kind `skill`) — `packages/core/src/libs/workspace/schemas.ts` |
| **Applied to** | `playbook` table (kind, origin, attached playbooks) |
| **Runtime** | Mounted at `/skills/<slug>/` for every agent naming it in `skills:`; lazy-loaded by the deepagents skills middleware |
| **Surface** | `/dashboard/skills`, with usage from `skill_read` rows |
| **Layering** | Composable — a workspace copy replaces an activated base skill whole-file |

The filename must be exactly `SKILL.md`. That is what the deepagents skills
middleware looks for when it lazy-loads on activation. The external concept is
"skill"; the on-disk filename is fixed.

## Frontmatter fields

| Field | Type | Default | What it does |
|---|---|---|---|
| `slug` | slug | required | Stable id. Matches the folder name by convention. |
| `name` | string | required | Human-readable name for the catalog UI. |
| `description` | string | required | The one line the agent reads to decide when to activate this skill. Write it for the model, not for a menu. |
| `playbooks` | string[] | `[]` | Playbook slugs this skill attaches. A playbook named here travels wherever the skill is switched on. |
| `version` | positive int | `1` | Bump when the procedure changes materially. |
| `resources` | string[] | discovered siblings | Sibling files the skill references, e.g. `REFERENCE.md`, `examples/deal.json`. When omitted, every sibling file in the folder is used. |
| `license` | string | — | Free-form license label, e.g. `proprietary`, `Apache-2.0`, `client:metacto`. Surfaced in the catalog so partners can filter or audit. |

Everything after the frontmatter is the skill body — the procedure, the rules,
the output contract — written as if for a smart human collaborator.

## Example

```markdown
---
slug: lead-triage
name: Lead Triage
description: >-
  Triage new inbound leads and unread messages: classify intent, score
  priority, and recommend the next action.
playbooks: [warming-etiquette]
version: 1
---

# Lead Triage

Given recent inbound messages and leads, sort them so the team works the
right ones first.

For each item, return a row:

- **Who / what**: name, company, channel.
- **Intent**: new business, existing client, partner, or noise.
- **Priority**: P0 (hot, time-sensitive), P1, P2.
- **Why**: one line grounded in the message content.
- **Next action**: the single move to make, and who should make it.

Order the list P0 first. Never invent contacts; if a message is ambiguous,
say what is missing rather than guessing intent.
```

## How a skill gets used

1. Name it on each agent that should mount it (`skills:` in the agent YAML).
2. The agent reads it when the model judges it relevant. Where the work must happen every time, name the skill outright in the mission or automation prompt.
3. `npm run workspace:check -- <path>` validates; `npm run workspace:apply -- <path> --project <id|slug>` writes.
4. An app outside Vocion that needs one skill's judgement, not a conversation, calls `POST /api/v1/skill-turns` with the skill's slug, the task, its context and a JSON Schema for the answer. The skill runs as one scoped turn with no tools — it can look nothing up and write nothing — on the workspace's `skillTurn` model, and the answer comes back validated against the schema (422 when it never validates, 504 when a model call is cut off at `timeoutMs`, 402 without a model call when a hard budget cap of the agent, the skill-turn feature or the workspace is spent, 409 `WORKSPACE_PAUSED` without a model call while the workspace is paused). The answer is checked against the schema itself (JSON Schema 2020-12, every keyword at every depth, by a JSON Schema validator). The validator runs in the process every workspace shares, so the schema must fit a bounded subset, and anything outside it is a 400 before any model call:
   - **Checked keywords:** `type`, `enum`, `const`, `nullable`, `properties`, `required`, `additionalProperties`, `unevaluatedProperties`, `minProperties`, `maxProperties`, `dependentRequired`, `dependentSchemas`, `dependencies`, `items`, `prefixItems`, `unevaluatedItems`, `contains`, `minContains`, `maxContains`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `allOf`, `anyOf`, `oneOf`, `not`, `if` / `then` / `else`.
   - **Annotations** the specification never checks: `title`, `description`, `default`, `examples`, `readOnly`, `writeOnly`, `deprecated`, `$comment`, and `$schema` naming 2020-12 at the root only.
   - **Refused:** any keyword that runs a regular expression (`pattern`, `patternProperties`, `propertyNames`) — one backtracking pattern can freeze the process; every reference or identity keyword (`$ref`, `$defs`, `definitions`, `$dynamicRef`, `$dynamicAnchor`, `$recursiveRef`, `$recursiveAnchor`, `$anchor`, `$id`, `$vocabulary`) — write a shared schema out where it is used; `uniqueItems` (it compares every pair of items); `format` and the content keywords (never checked); any other keyword; a keyword with no effect where it stands (`then` with no `if`); and a schema that is not valid JSON Schema.
   - **Limits:** at most 32 levels deep (the root is 1; arrays and objects inside `enum`, `const`, `default`, `examples` count too), at most 2 000 schemas, and at most 200 of them under `items`, `contains`, `additionalProperties`, `unevaluatedItems` or `unevaluatedProperties`, which apply to every item or extra key of the answer.

   - `required`, `dependentRequired` and `dependencies` read the answer's own keys: `required: ["constructor"]` is not satisfied by `{}`.

   The validator stops at the first broken rule; the reason told to the model and logged names at most five findings, each at most 100 characters, and is cut to 1 000 characters. A broken answer gets `maxAnswerRetries` corrective retries (0–3, default 2).

   **Request limits.** Any workspace token may call the route, so every limit is checked before work that grows with the input:

   | Field | Limit |
   |---|---|
   | The body as sent | 512 KB (524 288 bytes), counted as it arrives whatever `Content-Length` says; over it is a 413 `PAYLOAD_TOO_LARGE`, nothing parsed. The route copies the body into one buffer of at most 512 KB however it is chunked (twice that for the moment the buffer grows), and the proxy matcher leaves the route out, so Next does not buffer the body before the route reads it |
   | `skillSlug`, `agentSlug` | 100 characters, a workspace slug (lowercase, starting with a letter; letters, digits, dashes, underscores) |
   | `task` | 1–8 000 characters |
   | `outputInstruction` | 1–4 000 characters |
   | `context` | at most 20 `{ title, body }` blocks (the count is checked first), each title at most 200 characters, the bodies at most 120 000 characters together |
   | `outputSchema` | 20 000 characters as JSON, checked before the schema is walked or compiled |
   | `timeoutMs` | 1 000–120 000 (default 60 000) |

   A batch of 20 items with 600-character descriptions plus 40 categories with 300-character descriptions is about 24 000 characters of context. Every field at its limit in three-byte UTF-8 characters still fits in the 512 KB body. A 400 names at most five problems; every 4xx message is at most 500 characters and quotes at most 100 characters of anything the caller sent. The turn borrows an agent's settings: the one `agentSlug` names, or else the first agent whose `skills:` names the skill — with neither, it answers 404.

   **Order of the checks.** Cheapest first, and when a request has two faults the first in this order answers: 401 or 429 (credentials and the rate limits every `/api/v1` route shares); 413 size; 400 for the body and every limit above (including the schema's subset walk); 409 paused; 404 agent, then skill; 400 for a schema the validator refuses when it compiles it; 402 budget; then the model's 422 or 504. The compile (a median of about 10 ms, up to about 50 ms, for the largest schema accepted) therefore runs only for a turn that can run.

   **Cost the limits still allow.** Checking one answer of 32 000 characters against a schema with about 900 `maxLength` rules takes up to about 70 ms, on every attempt (`maxAnswerRetries` + 1). One token sending in-limit requests at the per-caller rate limit can keep roughly a fifth of a core busy; the route has the same rate-limit-only protection as the other `/api/v1` routes, with no separate concurrency cap.

## Rules

- Frontmatter must carry `slug`, `name`, and `description`.
- Slugs are unique across skills.
- Every `playbooks:` entry must resolve to a loaded playbook.
- A slug colliding with a base-pack skill the workspace has not activated is a hard error — activate it to override, or rename.
- Overriding an activated base skill is whole-file: your `SKILL.md` replaces theirs, with no field merge and no `extends` marker. Sibling files are merged by relative path and your copy wins on a tie.
- Approval lives with actions (`propose_action` and the review queue), never with a skill definition. A skill can never grant itself sending rights.

## Related

[Playbook](./playbook.md) · [Agent](./agent.md) · [Base pack](./base-pack.md) · ADR: `docs/adr/0003-skill-playbook-operation.md`
