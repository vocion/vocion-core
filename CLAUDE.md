# CLAUDE.md - Vocion

## Project Overview

Vocion is a multi-tenant SaaS application built on Next.js 16. It provides contextual intelligence tools for teams to organize, connect, and act on business context.

## Design principles — read before any product decision

`docs/DESIGN-PRINCIPLES.md` is the bar for every feature, page, default, entity field and agent
behaviour in this repo. Four values and thirteen principles. A PR description for user-facing work
should say which of them it serves.

**The four values**, which settle arguments:

1. **Outcomes people own** over work the system performed.
2. **One obvious path** over every possible option.
3. **Evidence you can reach** over answers you must trust.
4. **Autonomy that was earned** over automation that was configured.

**The test**, before shipping anything: is this an outcome or an activity, and who owns it? Is this
one obvious path, or another option? Can a person check it, in one move from where the claim is
read? Did real work demand this, and can the change name the thing it unblocked?

Four principles bind day-to-day engineering here, so they are worth restating:

- **Principle 6 — one shape, used everywhere.** Extend an existing component or interaction
  pattern rather than building a second one beside it, *especially* when the gap is real: a real
  gap closed generically improves the whole platform, while the same gap closed locally improves
  one screen and degrades the rest. Two surfaces doing the same job is a defect.
- **Principle 7 — map onto the nouns we have.** The vocabulary is small — record, artifact, ask,
  conversation, run, measure — and a new feature maps onto one rather than adding another. Anything
  that needs to be referenced, edited, versioned, previewed or cited is an **artifact**;
  implementing versioning or a history list a second time is the tell that you are duplicating a
  noun instead of extending one. Worked examples and the reduction pass (*less evidence should
  produce a smaller output, not a longer explanation of why evidence is missing*) are in
  `docs/design/reduction.md`.
- **Principle 10 — show your work.** Every claim is traceable to what produced it, in one move from
  where it is read. Anything dated is shown with its date. "I could not establish this" beats a
  confident guess.
- **Principle 12 — build what use demanded.** Build what real work demanded, not what was imagined;
  if a change cannot name the thing it unblocked, it is not ready to build. And anything true only
  of one industry, customer or vertical workflow is a **concretion** — it belongs in a template,
  workspace or the marketplace, never in the core.

Lead every surface with the outcome (the Outcome Contract: purpose, owner, KPI, baseline, target,
permissions, quality threshold, escalation, current performance, autonomy level), with activity
metrics as the evidence layer underneath.

## Tech Stack

- **Framework:** Next.js 16 (App Router) + React 19 + TypeScript (strict)
- **Retrieval:** Native first-party — pgvector (HNSW cosine) + Postgres FTS (tsvector + ts_rank), reciprocal rank fusion, optional LLM rerank. No third-party retrieval engine.
- **Connectors:** First-party `SourceConnector` interface (`libs/sources/`). Sync orchestrated by `SourceSyncService` (a `source.sync` durable job on schedule or on demand). Built-in: `web`. Demo: `local-files` (see Phase B).
- **Styling:** Tailwind CSS 4 + Shadcn UI (Radix primitives)
- **Auth:** Auth.js / NextAuth v5 (`next-auth` ^5.0.0-beta + `@auth/drizzle-adapter`) with multi-tenancy via accounts/projects + RBAC. Config: `src/libs/Auth.ts`; RPC guards: `src/routers/AuthGuards.ts`.
- **Database:** PostgreSQL (Docker Compose; pgvector/pgvector:pg16) + Drizzle ORM
- **Payments:** Stripe (optional, subscriptions)
- **API:** oRPC (end-to-end type-safe RPC)
- **i18n:** next-intl + Crowdin (en, fr)
- **Testing:** Vitest (unit) + Playwright (E2E)
- **Error Monitoring:** Sentry + Spotlight (dev)
- **Logging:** LogTape + Better Stack

## Essential Commands

```bash
npm install               # Install dependencies
npm run dev               # Start dev server (includes PGLite DB + Spotlight)
npm run dev:next          # Next.js dev only (no DB server)
npm run build             # Production build with migrations
npm run test              # Unit tests (Vitest)
npm run test:e2e          # E2E tests (Playwright)
npm run lint              # ESLint
npm run lint:fix          # ESLint autofix
npm run check:types       # TypeScript type checking
npm run check:deps        # Check unused dependencies (knip)
npm run check:i18n        # Validate i18n translations
npm run db:generate       # Generate Drizzle migrations
npm run db:migrate        # Apply migrations
npm run db:studio         # Open Drizzle Studio (visual DB browser)
npm run storybook         # Run Storybook
npm run stripe:listen     # Listen to Stripe webhooks locally
npm run stripe:setup-price # Create Stripe prices
```

## Retrieval stack

Native — no third-party retrieval engine. Three tables under `models/Schema.ts` (`Native pgvector retrieval` section):
- `knowledge_source` — one row per registered source connector
- `knowledge_document` — ingested document (with content-hash dedup, tombstone-on-missing)
- `knowledge_chunk` — ~512-token chunk with `embedding vector(1536)` (HNSW cosine) + generated `tsv` (GIN FTS)

Read path: `services/RetrievalService.search(query, { orgId, mode: 'hybrid'|'vector'|'keyword', sourceSlugs?, rerank? })`. Returns ranked `SearchHit[]` (chunkId, documentId, sourceSlug, content, score). Hybrid uses reciprocal rank fusion across vector + keyword arms.

Write path: `services/IngestionService.ingestDocument()` — chunks via `libs/retrieval/chunker.ts` (512 tokens, 64 overlap), embeds via `libs/retrieval/embedder.ts`, upserts into the chunk + document tables in a single transaction.

Embeddings run on OpenAI `text-embedding-3-small` by default and on Amazon Bedrock Titan when a workspace or the environment says so — `libs/retrieval/embeddingBackend.ts` owns the vendor specifics, the embedder owns batching, retry and tracing. Provider precedence: `project.embeddingConfig` (authored as `defaults.embeddingProvider` in `workspace.yaml`), then `VOCION_EMBEDDING_PROVIDER`, then `VOCION_LLM_PROVIDER`, then OpenAI. The `embedding` column is `vector(1536)`, fixed in the DDL — every backend checks the width it got back and refuses a mismatch rather than failing at insert, because storing a different width needs a schema migration plus a re-embed of every chunk. Titan G1 (`amazon.titan-embed-text-v1`) does return 1536, verified with a live `InvokeModel` on 2026-09-03; AWS's own docs contradict each other on this, so trust the check, not the docs.

**Facets — state stamped at sync.** A document may carry typed state in `metadata.facets` (a mail thread's `reply_state`, `category`, `counterpart`, `last_inbound_at`, …), declared per connector in `libs/retrieval/facets.ts`. `search(…, { facets, since })` applies them inside every arm plus a recency arm, and `search_knowledge` describes the declared facets to the model, so a question about state is one filtered query rather than a phrase hunt. Gmail files one `gmail-thread-state:<threadId>` document per recently touched thread (`libs/sources/mailThreadState.ts`): headers settle who wrote last for free, the classifier labels only threads that changed (`services/mail/threadLabeller.ts`, charged to `platform:retrieval.state`), and `query_state` / `waiting_on_me` read it. **One shape across sources**: facet sets for mail threads, calendar events, deals, issues, pull requests, Slack messages and invoices (fields read where connectors already store them), plus Vocion's own decisions and connections; `query_state` runs a saved view or a composed filter (`services/state/state.ts`). **Saved views** are rows (`state_view`, owners core/org/workspace/person; core ones are data in `libs/state/coreViews.json`), and a question a person asks three times in two weeks is offered back to them as a view by the agent (`view.save`). See `docs/guides/state-and-views.md`.

**Per-person MCP servers follow the person.** An `auth: person` MCP source (`docs/guides/mcp-sources.md`) is declared once anywhere in the Org and read in any chat turn a member starts in any workspace of that Org, as them, with their own sign-in (`services/outboundMcp/followingSources.ts`): only reads travel, every use says so in the turn's step ("Read your … · your connection, from …"), missions and automations never get it (only `personTurn` turns do), and two switches, both default on, govern it: the person's "Use in every workspace" (`api_token.every_workspace`) and the workspace admin's "Members' own connections" (`project.members_own_connections`). Without a sign-in the person gets the sign-in card once.

Connectors implement `libs/sources/types.ts` `SourceConnector` interface (`sync(ctx): AsyncIterable<IngestDoc>`). Registry at `libs/sources/registry.ts`. Sync orchestrator: `services/SourceSyncService.runSync(orgId, sourceId, onProgress?)` — synchronous in-process; the scheduled and on-demand async path is the `source.sync` durable job (`services/background/catalog.ts`).

Port map: Vocion :3000, Postgres :5432, Langfuse :3200. See `infra/README.md` for the platform compose.

## Running with Docker PostgreSQL

```bash
docker compose up -d      # Start PostgreSQL on port 5432
npm run db:migrate        # Apply migrations
npm run dev:next          # Start Next.js (skip built-in PGLite)
```

The default `npm run dev` uses PGLite (in-process SQLite-like PG). For a real PostgreSQL instance, use docker-compose.yml.

## Key Directories

```
src/
├── app/[locale]/          # Next.js App Router pages (i18n)
│   ├── (marketing)/       # Landing page (public)
│   ├── (auth)/            # Authenticated pages
│   │   ├── dashboard/     # Dashboard, todos, billing, settings
│   │   └── (center)/      # sign-in/sign-up (first-party Auth.js forms)
│   ├── rpc/               # oRPC API routes
│   └── webhook/           # Stripe webhook handler
├── components/ui/         # Shadcn UI components
├── features/              # Feature-specific components
├── libs/                  # Config: DB, Env, I18n, Stripe, oRPC
├── models/Schema.ts       # Drizzle ORM schema (organization, todo tables)
├── routers/               # oRPC route handlers + auth guards
├── services/              # Business logic (Billing, Todo, Organization)
├── templates/             # Page-level templates (Navbar, Hero, Footer, etc.)
├── types/                 # TypeScript types
├── utils/AppConfig.ts     # App name, pricing plans, locale config
└── locales/               # Translation files (en.json, fr.json)

../workspace/              # Git-backed client context — OUTSIDE this repo,
└── <org>/                 # at the peer level of the checkout ($WORKSPACE_PATH)
    ├── agents/            # YAML — slug, prompt, subagents, suggestions
    ├── operations/        # v0.2: renamed from skills/. Typed LLM calls.
    ├── playbooks/         # v0.2: markdown + YAML procedural guides
    ├── learnings/         # v0.2: whitelisted rule-step buckets
    ├── evals/             # v0.2: eval datasets per agent
    ├── workflows/         # YAML — sequential steps with approve gates
    └── objects/           # YAML — business object type definitions
```

## Context as Code

Every authored resource lives in a workspace — a git-backed directory of YAML + markdown that sits **outside this repo** (usually `../workspace/<org>/`, beside the checkout) — never hardcoded in TS. The app locates it via the `WORKSPACE_PATH` env var; unset means no workspace is configured (reads show empty state, applies/writes error explicitly).

```bash
npm run workspace:scaffold -- <name>              # create ../workspace/<name> (peer of this checkout)
npm run workspace:check -- <path>                 # validate + diff
npm run workspace:apply -- <path> --project <id>  # sync to DB; records a workspace_version row
```

Every operation run + agent run + eval run stamps the active `workspace_sha` so you can trace any output back to the exact prompts that produced it. See `docs/workspace.md` for authoring.

## Agent runtime (v0.2)

Agents run on **LangChain.js + `deepagents@1.10`**. The runtime gives you subagents (declared per-agent in YAML), a per-request virtual filesystem mounting playbooks at `/playbooks/<slug>/` and rendered learnings at `/learnings/<step>.md`, built-in `write_todos` + filesystem tools, and SSE streaming with 15s keepalives. See [`docs/adr/0001-langchain-deepagents.md`](./docs/adr/0001-langchain-deepagents.md).

Opt in by setting `VOCION_AGENT_RUNTIME=deepagents` and pointing the chat at `/rpc/agent/stream`. Default model: `claude-sonnet-4-6` (main) + `claude-haiku-4-5-20251001` (classifier). Override per-role via `VOCION_LLM_MODEL_MAIN` etc.

**Effort levels (`services/agents/effort.ts`).** A person's chat turn runs at Quick, Standard or Deep: the composer's gauge (per message), else the agent's `harness.turnEffort` (or the workspace's `defaults.turnEffort`, applied onto agents at apply), else Auto, where the classifier reads the request (its typed facts set floors: a turn that publishes, sends or changes something outside the workspace, `outward`, never runs Quick; neither does one that resumes earlier work, `resumes`: "try again" is as big as the work it retries). The read is handed the last exchanges, not only the last answer. Two more floors come off the record, never off words (`contextFloor`): a follow-up to a turn whose tools failed, and a turn handed a long thread or page to read. A level sets an envelope, never a step count: the lead's model (Quick the vendor's fast model, Haiku 4.5; Standard the agent's own; Deep the vendor's strongest, Opus 5.5 on Anthropic; `VOCION_MODEL_FAST_<PROVIDER>` / `VOCION_MODEL_DEEP_<PROVIDER>` repoint them, `libs/llm/modelPrefs.ts`) and thinking, whether teammates may be consulted, a soft time target the agent is told, and two hard ceilings (wall clock, spend; `harness.turnCeilings` moves them). Rounds, depth and parallelism are the agent's call inside it. At a ceiling the next model call goes out with tools off and the turn answers with what it has; the turn's line names the level and the model that answered ("Deep · Opus 5.5 · 44s", `modelName`) and offers Dig deeper, which re-asks one level up. The choice and what it bought land on the Langfuse trace (`metadata.effort`) and the `effort_result` event. Missions, automations and evals are unaffected.

**Legwork routing (`services/agents/effort.ts`).** A turn's opening call keeps the agent's thinking; calls that read tool results run with thinking off until the likely synthesis — on a Standard turn, after its soft target, evidence budget or a ceiling, from when thinking stays on (no tool-round trigger: Standard stays fast, and Auto sends ranking or risk analysis across many items to Deep); Deep thinks on every call, Quick on none (a second, thinking-off copy of the agent's model, held only where it differs: Sonnet 5 / Opus 5, or `VOCION_THINKING_BUDGET`). Teammates consulted through `task` run on the classifier model with the tools in full. `harness.legworkThinking: agent` and `harness.legworkModel: main` opt an agent out; a person's own thinking choice always wins.

## BYOA agent runtime (`harness.runsOn: agentcore-container`)

> Conceptual explanation for humans — the loop vs the model vs the AWS account, what AgentCore actually is, and when `agentcore` is the right choice — lives in `docs/agent-execution.md`. Keep the two in sync when this section changes.

The same deepagents loop also ships as a standalone artifact — **`packages/agent-runtime`** — with the BYOA HTTP contract (`POST /invocations` SSE + `GET /ping`), hostable on a laptop or AWS Bedrock AgentCore Runtime (same bundle). Three execution layers share one event contract, selected per agent via `harness.runsOn` in workspace YAML or fleet-wide via `VOCION_AGENT_PROVIDER`.

**`harness.runsOn` has three values, and two of them are AWS Bedrock AgentCore** — it is a product family, and they are different services inside it. Renamed from `harness.provider` (`local` / `runtime` / `agentcore`) because the old names hid that. Old spellings still parse everywhere — YAML, `VOCION_AGENT_PROVIDER`, and pre-rename `harness_config` rows — via `services/agents/harnessTarget.ts`.

| | `in-process` (was `local`) | `agentcore-container` (was `runtime`) | `aws-managed-harness` (was `agentcore`) |
|---|---|---|---|
| Whose loop | ours (deepagents) | ours, same code | **AWS's** |
| Runs in | this process | our container on AgentCore Runtime | AWS's managed harness |
| Tools | in-process | ~30, called back to `/api/internal/agent-tools` | one, `search_knowledge`, as an `inline_function` |
| Subagents / playbooks / HITL gates | yes | yes | none |
| Default for | everything not on Bedrock | Bedrock agents | nothing — opt in |

Neither AgentCore path is a model gateway: inference is a direct Bedrock Converse call on all three. AgentCore is hosting plus Memory. **No client is on `aws-managed-harness` today.** `Larkfield-Systems/larkfield-vocion` was the one — `event-ingestion-lead` moved to `agentcore-container` on 2026-09-08, its harness was deleted, and the parent stopped creating `VocionAgentCoreHarnessRole` on every deploy. Removing the path is now a product decision rather than a mistake, so decide it deliberately; until then it stays supported, and `applier.ts` deprovisions a harness when an agent leaves it (see `managed-harness-reconcile.test.ts`) so choosing the container never leaves AWS's harness running.

- The artifact is **generic**: agent definitions travel in the invocation payload (compiled from the agent row per request), so `workspace:apply` stays a DB sync and agent edits never redeploy anything.
- **Tools execute in core**, not the artifact: catalog entries POST back to `/api/internal/agent-tools` with a signed `TenantClaim` (`services/agents/claims.ts`) — orgId/user ACLs come only from the verified claim (`services/agents/toolEndpoint.ts`; cross-tenant test suite in `toolEndpoint.test.ts`). Single tool registry: `services/agents/tools/registry.ts`.
- **Same agent on both loops.** The payload's prompt and roster come from `buildAgentDefinition` (`services/agents/harness.ts`), the half of the in-process blueprint that is not the model; the message carries the same NOW line; the claim carries `missionRunId`, `timeZone` and `pageContext`, and the endpoint adds the workspace's plugins and zone. Missions and automations dispatch through `runAgentDeep`, so `runsOn` reaches them; before 2026-09-28 their tool calls on the container landed on no run. A bare `claude-` model id is rewritten to its Bedrock profile inside the artifact (`bedrockModelId`).
- Core targets the artifact via `VOCION_AGENT_RUNTIME_ARN` (deployed, SigV4) or `VOCION_AGENT_RUNTIME_URL` (local HTTP, default `:8080`). Budget charging rides `usage` events back from the artifact.
- **Bedrock implies `agentcore-container`**: an agent with `harness.modelProvider: bedrock` and NO `harness.runsOn` is dispatched to the container — `defaultHarnessTargetFor` in `AgentService.ts`. Choosing the vendor also chooses where the loop runs, since on a deployed installation the artifact IS AgentCore Runtime. `runsOn: in-process` next to it opts back out, `VOCION_AGENT_PROVIDER` still overrides fleet-wide, and `VOCION_DISABLE_RUNTIME=1` still forces the in-process loop. `VOCION_DEFAULT_RUNS_ON=agentcore-container` is the fleet DEFAULT, read last: it moves every agent that named no target and leaves an explicit `external-worker` / managed harness / `in-process` where it is (`fleetDefaultHarnessTarget`). `harness.runsOn` is deliberately NOT defaulted in `libs/workspace/schemas.ts` — a stored value would make this default unreachable for every workspace-applied agent, so **agents applied before this change need one `workspace:apply` to pick it up**.
- **Bedrock credentials cross the transport**: the artifact has no DB and no KMS grant, so core mints a short-lived STS session from the org's stored AWS key (`mintBedrockSessionForRuntime`) and sends it in the payload's `aws` block; the artifact's model client reads it through a per-invocation ref (`packages/agent-runtime/src/model.ts`), so spend lands on the customer's account and the cached graph never signs with a previous caller's credential. No stored key means no block and the artifact falls through to its own chain — the platform's account. A stored key that STS refuses throws rather than falling back, because falling back would silently move that org's spend onto us. `VOCION_BEDROCK_SESSION_SECONDS` tunes the session (default 3600). The graph cache is partitioned by `orgId` for the same reason.
- **Cutover status**: `sales-assistant` runs on `provider: runtime` (workspace YAML). Dev therefore needs the artifact running — `npm run dev:agent-runtime` (:8080) — or set `VOCION_DISABLE_RUNTIME=1` to force the in-process loop (symmetric to `VOCION_DISABLE_AGENTCORE`).
- **AgentCore Memory (Phase 5, live)**: when `VOCION_AGENTCORE_MEMORY_ID` is set (core = flag only; the artifact needs it plus AWS creds), runtime-provider conversations with a persisted `conversation_id` get a Memory session (`vocion-conv-<id>-<org>`); the loop loads history from Memory and appends each completed turn (`packages/agent-runtime/src/memory.ts`). Default is belt-and-suspenders — payload history still rides along and the richer source wins; `VOCION_MEMORY_AUTHORITATIVE=1` omits payload history (verified live: turn answered from Memory alone). Postgres stays the system of record for the UI; Memory failures degrade silently to payload history.
- **Long-term memory (live)**: the store runs two extraction strategies — `vocion_facts` (semantic) + `vocion_preferences` — namespaced `/facts/{actorId}` and `/preferences/{actorId}`. Each turn, the loop retrieves relevant records for the actor and injects them as a context preamble, so recall crosses conversations (verified live: a preference stated in one conversation was recalled in a brand-new one ~50s later, post-extraction). Strategies are provisioned idempotently by `infra/agentcore/provision.sh`.
- Infra: `infra/agentcore/{provision,deploy-runtime,smoke-invoke}.sh` (ENV and AWS_PROFILE per client account, us-west-2). E2E: `src/scripts/smoke-runtime.ts` (`--provider` to force a specific provider). Core never deploys: it holds no AWS account, so the parent project that owns the account calls these scripts, from an operator machine or from its own pipeline (`provision-ci-role.sh` mints the GitHub-OIDC role for that — `TRUSTED_REPO` names the project allowed to assume it). See `packages/agent-runtime/README.md` and `docs/deployment/parent-project-pattern.md`.

## Deploying into a client account: a deploy is two deploys

Core never deploys — the parent project holding the AWS account does — and the
thing parent projects get wrong is that there are **two** independent deploys:

1. **The app box.** Sync the checkout to `main`, re-run the parent's bootstrap,
   health-gate the URL. This is what a parent's CI usually automates.
2. **The agent runtime container.** `infra/agentcore/deploy-runtime.sh` builds
   the arm64 image from `packages/agent-runtime`, pushes it to ECR and updates
   the AgentCore Runtime. Automating this needs a GitHub-OIDC role, so most
   parents run it by hand — and then forget it.

Deploy 1 without deploy 2 is half a deploy: the app runs new code while the
agent loop runs old code, and nothing says so. After every pin bump, check
whether the artifact moved — the deployed image's tag carries the core commit
it was built from, so this is mechanical:

```bash
aws ssm get-parameter --name "/vocion/agentcore/<env>/runtime-image" \
  --query 'Parameter.Value' --output text
git diff --stat <that-commit>..HEAD -- packages/agent-runtime
```

Empty diff, container is current. Any output, every environment needs deploy 2.
Editing an agent never does: the artifact is generic.

The parent-project checklist, the one-time OIDC role and a `CLAUDE.md` snippet
to paste into a new client project are in
`docs/deployment/parent-project-pattern.md`.

## Browser runs (an execution layer)

A task done in a person's own browser on a site with no API (`docs/guides/browser-runs.md`): a
run with its inputs, named outputs, steps and result (`browser_run`), watched live in the preview
pane. Asked for in words, with the `@browser` composer tag (`asked_for` on the wire), or suggested
by an agent and started by the person. The engine (`services/browser/browserEngine.ts`) holds any
click that submits, sends, pays, saves or deletes for the person's approval; a secret input never
reaches the model; only public addresses load. The browser runs in its own container
(`VOCION_BROWSER_ENDPOINT`, the `browser` service), never in the app; a run seals a checkpoint
after each step and is picked up by the next process after a restart. One live run per person, one
browser per person kept between runs. On with `VOCION_BROWSER_RUNS=on`, or per agent with
`harness.grantTools: [browser_tasks]`. A connector can keep a sign-in (`services/browser/keptSignIn.ts`,
`knowledge_source.kept_sign_in`, sealed): a run carrying `keptSignIn` loads it before its first
step and saves it back when it ends done. Squarespace publishing starts from one, because
Squarespace refuses a password typed from a data centre (`docs/guides/squarespace.md`).

## Routines (the routines plugin)

Repeatable work a specialist teaches once from a narrated Slate recording (`docs/guides/automations.md`).
The Routine analyst (`services/routines/teaching.ts`) drafts a versioned spec; the expert answers its
open questions and approves it; a batch runs one browser run per row (`routine_run`, each with its own
browser, `sessionKeyOf`), at most `VOCION_ROUTINE_CONCURRENCY` (10) at once per workspace. Trust is per
routine and enforced in the engine: at Approved, the spec's named writes run unattended
(`browserLoop` `allowedWrite`), anything else still waits. An `escalate` call is a Decision for the
expert (docked in the batch's conversation, on Needs you); the answer goes back to the run
(`onRoutineAskSettled`, from `AskService.settleWaitersOn`). Every write is read back into a receipt;
a run that stopped after a write is `unknown_outcome`, never replayed; the dedupe ledger (`idem_key`)
skips work already done. After the rows, a read-only reconciliation run makes a finding of records not
on the list; the expert's answer (deactivate / delete) runs as a follow-up batch. `routine.run` is a
workflow action that runs. Teaching reads Slate over its MCP server with the workspace's Slate token
(`libs/slate/recording.ts`; `VOCION_SLATE_TOKEN` for local demos); a launched teaching session is
watched by `startRoutineKeeper`. Practice: **Try the practice routine** on `/dashboard/automations`
(the practice training console, `services/browser/practiceConsole.ts`). Tools are on with the plugin,
`VOCION_ROUTINES=on`, or `harness.grantTools: [routines]`.

## Decks (the second client deliverable)

A `deck` artifact is a 16:9 presentation in Vocion's own format, `vocion-deck/1`: an
order of slide ids, each slide one `<section id>` on a 1920×1080 canvas, styled inline,
with its speaker notes in a trailing `<aside>`, images as `asset:<id>`, and three Vocion
elements (`x-icon`, `x-shape`, `x-connector`) drawn by `libs/decks/runtime.ts`. **The
contract is `docs/decks.md`; change it in the same PR as the behaviour.** The engine
(`services/decks/DeckEngine.ts`) is the twin of `DocumentEngine`: every write renders in the
shared Chromium, audits DOM facts (`libs/decks/audit.ts`), stores the screenshots and the
PDF, and writes the verdict on the version. Decks and documents share
`services/deliverables/` (file store, PDF filing, the export gate, check-out/check-in) and
the red team, which reads slide text and notes. Tools: `render_deck`, `read_deck`,
`edit_deck`, `verify_deck`, `export_deck_pdf`, `deck_checkout`, `deck_checkin` (the last two
work for documents too), and the office adapters `export_pptx` / `import_pptx` /
`export_docx` / `import_docx`. Every outside editor is an optional adapter (`claudeSlides.ts`;
the PPTX/DOCX libraries under `libs/decks/pptx/` and `libs/documents/docx/`, wired by
`services/deliverables/adapters.ts` and served to the pane at
`/api/deliverables/<id>/{export,import}`); none is on the path from draft to PDF, and no core
prompt names one. An export never versions the deliverable: it is recorded on the filed
file's `exportedFrom`.

## Charts (one engine)

Every chart Vocion draws comes from one spec and one engine (`libs/charts`): the chat card and
chart artifact (`render_chart`), a chart block inside a document
(`<figure class="vocion-chart"><script type="application/json">{spec}</script></figure>`, drawn by
`DocumentEngine` before verify), and a deck slide (`renderChartSvg`, the embed point for
`libs/decks`). Good charts come from model choice, prompting and the library, not from refusals
(Chris, 2026-10-24). The layout (`layout.ts`) makes the decisions at the width it draws at: bars
turn horizontal for long names, names wrap before they are cut, a waterfall whose last steps would
be slivers is split into its summary and a rescaled detail, values sit on their bars, series past
eight fold into "Other". `checks.ts` refuses only data that cannot be drawn honestly (non-finite
values, a stack off its stated totals, two units on one axis, a multi-series waterfall); everything
else is a signal. `render_chart`'s receipt carries `reviewChart` (the chart as laid out at 390px)
for the model to judge and revise once. The analyst method is the base-pack skill `data-analysis`,
and Auto's `analysis` fact keeps chart turns off Quick. Never hand-write chart SVG. See
`docs/guides/charts.md`.

## Background worker

The comment-feedback loop ships as a separate process (Next.js doesn't host long-lived workers):

```bash
ENABLE_FEEDBACK_WORKER=1 npm run worker:serve
# or
docker compose --profile worker up -d
```

Opt-in via the env flag. Drains `feedback_job` rows and classifies each via Haiku, then writes the classification back.

Jobs arrive from Drive comment webhooks, `POST /api/v1/feedback`, and **the review queue**: rejecting, editing or rewriting an agent-proposed action queues the reviewer's reason, and approving with a note queues that too (`source: 'review'`). A bare click queues nothing — it is counted in the adoption metrics, but there is no text to learn a rule from. The one exception is an approve that corrected fields: the corrections queue as `payload.edits` even with no note, and `services/feedback/editLearning.ts` asks Haiku which of them show a pattern worth a candidate (most do not). Apps with their own review screen send the same `edits` list to `POST /api/v1/feedback`. Workflow and mission run feedback queues its note the same way.

A classification that proposes rule text goes to `services/feedback/ruleRecorder.ts`, which decides between two outcomes:

- **New idea** → a pending `learning_candidate`, carrying `polarity` (`correct` = change this, `reinforce` = keep doing this) plus one `learning_feedback_occurrence` holding the note and who wrote it.
- **Already said** → no new row. The matching candidate or adopted rule has its `occurrence_count` raised and the occurrence recorded, so "five people asked for this" is visible without five queue entries.

Duplicates are judged by one Haiku call over a shortlist (`services/feedback/duplicateDetection.ts`) — trigram overlap orders the shortlist, recency fills the rest of it, and the model decides. It fails open: an unparseable or failed judgement treats the rule as new, because a duplicate in the queue is mergeable and dropped feedback is gone.

Testing the loop: `npx playwright test --project=learning` covers ingestion (which reviewer signals reach the queue) with no model at all. The two model steps — classifying the note and judging duplicates — are covered against a real model by an opt-in project that is only defined when `LIVE_MODEL_E2E` is set, so a plain test run never calls out:

```bash
# 1. the worker, pointed at the same database the app uses
AWS_PROFILE=larkfield AWS_REGION=us-west-2 VOCION_LLM_PROVIDER_CLASSIFIER=bedrock \
  ENABLE_FEEDBACK_WORKER=1 npm run worker:serve
# 2. the spec
LIVE_MODEL_E2E=1 DATABASE_URL=... npx playwright test --project=learning-live
```

Still never auto-committed: a person adopts or rejects every candidate at `/dashboard/learnings` or over `/api/v1/learning-candidates`. Both outcomes now land on the adoption stream (`learning.candidate_created`, `learning.candidate_duplicate`, `learning.candidate_decided`).

## Evals + budgets

- `npm run eval:run -- --dataset <slug>` — run a context-authored dataset through the agent and score each case via an LLM judge. CI exits non-zero if pass-rate < 0.8.
- `npm run eval:upgrade -- --dataset <slug> --baseline <model> --candidate <model>` — the model-upgrade test: the same dataset on two models, same judge, compared on **cost per passed case** (`services/evals/modelUpgradeTest.ts`, `POST /api/v1/evals/:slug/model-upgrade-test`, "Compare models" on `/dashboard/evals/<slug>`). Every eval case stores its token usage and cost (`eval_case_result.usage`); a run that named a model stamps it on `eval_run.model`. See `docs/guides/model-upgrade-test.md`. Cost reads 0 for a model missing from `libs/pricing.ts` — price it first.
- `agent_budget` caps per-period token + dollar spend, and since #279 it covers
  **everything an org spends on a model**, not just agent turns. One row is one
  scope: an agent's slug, `platform:all` (the workspace's whole spend — this is
  the row an org-wide cap goes on), or `platform:<feature>` for a non-agent
  surface such as `platform:retrieval.embed`. Every charge lands on its own
  scope AND on `platform:all`, so sum one or the other, never both.
- **Every paid model call charges.** Embeddings, rerank, the review queue's
  rewrite, transcript classification, chip synthesis, feedback classification
  and dedupe, skill turns, the eval judge and `generate_image` all call
  `chargeUsage` — most of them through `services/budget/chargeModelCall.ts`,
  which reads usage off the LangChain response and prices it by the model id
  the response reports rather than the role the trace span was named after.
  A new paid call site that does not charge is a bug.
- **Recording is universal; refusing is not.** A hard cap refuses only ingest-time
  embedding (`SourceSyncService` stops the run cleanly and leaves the watermark
  alone) and image generation. Rerank skips itself over a cap and returns the
  first-stage ranking; query embedding and the small classifier calls are
  charged and always proceed. The reasoning is in `BudgetService`'s docstring —
  read it before adding a refusal.
- **Usage is recorded even with no cap set.** A charge creates the row it lands
  on, so "what did this workspace spend" is answerable; budgets stay opt-in in
  the sense that matters, which is that nothing is refused without a limit.
- **The ledger (`model_call`, `services/spend/`).** `chargeUsage` also files one row per call:
  workspace, Org, agent, feature, person, conversation, run (`run_kind` + `run_id`), model,
  effort, tokens, micro-cents, latency, trace. The person, run and effort ride an
  AsyncLocalStorage call context (`withCallContext`) opened where work starts, so call sites pass
  nothing new. One call is one row even when it lands on two counters. `spendBy` reads it by any
  grouping, fenced to an Org or a workspace (Observability → Spend, `spend.by`,
  `GET /api/v1/spend`). A response the agent's own callback charged is marked (`markCharged`) and
  `chargeModelCall` skips it, so a classifier inside a tool is not counted twice. See
  `docs/guides/spend.md`.
- Spend accumulates in `current_micro_cents` and floors into `current_cents`.
  An embedding batch costs a fraction of a cent, and rounding each one up
  billed a $1 sync as $10.

## Daily usage review (the Workspace manager)

The `workspace-manager` plugin is on by default in every shared workspace (`defaultOn` in
`plugin.yaml`, `services/plugins/defaultPlugins.ts`: new workspaces at creation, existing ones
once by the boot pass beside the app upgrade; off sticks). Each morning in the workspace's zone a
code check (`usage-review-check`, no model) raises `usage.review_due` only on a day the workspace
was used, and the Workspace manager runs `run_usage_review` (`services/usageReview`): facts in
code (`facts.ts`: turns, time, spend, effort and model per turn from `model_call`, tool failures,
re-asks by trigram overlap and structure), a forced-tool-call judge (`judge.ts`, classifier, daily
cap `VOCION_USAGE_REVIEW_DAILY_CENTS`, most friction first) only for Orgs read with content, the
day published as a briefing under the `workspace-manager` team, and fixes filed as `org.change`
proposals (`request_capability`, `adopt_rule`, signal `usage`). Nothing is stamped on a thread.
Content vs metadata is decided in `privacy.ts` only: `VOCION_USAGE_REVIEW_CONTENT_ORGS` override,
then the Org's "Help improve Vocion" switch (`tenant_account.usage_review_content`), then
`VOCION_USAGE_REVIEW_DEFAULT` (`on` on Vocion Cloud, off when unset). Threads that read a person's
own connection are always metadata. The operator roll-up crosses workspaces only through the
`usageReview` extension seam. See `docs/guides/usage-review.md`.

## Observability

Self-hosted **Langfuse** (in `infra/docker-compose.platform.yml`) traces every LLM call with normalized tags — `feature:<name>`, `org:<orgId>`, `slug:<slug>` — plus `userId` and `sessionId`. UI at http://localhost:3200; admin login lives in `infra/.env.langfuse.local` (gitignored); project `demo`, keys `pk-lf-vocion-demo` / `sk-lf-vocion-demo`.

```bash
npm run langfuse:smoke      # verify the stack accepts + returns a trace
npm run langfuse:bootstrap  # one-time: register Claude 4.6 / 4.7 / Haiku 4.5 pricing
```

`libs/Langfuse.ts` exposes `traceFor({ feature, slug, orgId, userId })` — use it from any new LLM path so traces stay sliceable. See [`docs/guides/observability.md`](./docs/guides/observability.md).

## API credentials and which key an outbound call spends

Two different things share the `api_token` table, told apart by a `platform`
column, kept from mixing by the `api_token_shape_ck` CHECK constraint and kept
from crossing over afterwards by the `api_token_platform_immutable_tg` trigger
(`platform` cannot be updated; revoke and re-insert instead):

- **Minted** (`platform = 'vocion'`) — a `vcn_live_<id>_<secret>` Bearer token
  an outside caller presents *to* Vocion. Its SHA-256 is stored for
  authentication, plus the whole token AES-256-GCM encrypted under the org's DEK
  so an admin can show and copy it again from the dashboard. Tokens issued
  before that landed have the hash only and can never be shown again.
- **Supplied** (every other platform) — the key a workspace holds *with* a
  vendor, AES-256-GCM encrypted under that org's DEK so we can read it back and
  call out with it. How many an org may hold is the descriptor's
  `credentialsPerOrg`. An LLM platform, `aws` and `custom` hold one live key,
  enforced by a partial unique index, and saving a second revokes the first in
  the same transaction. A connector platform holds one live credential or
  several, also per `credentialsPerOrg` (most hold one; Strapi, Jira, Google,
  Slack and a few others hold several, told apart by `name`), and each source
  names the one it uses by row id. So a connector credential with fields to
  paste, one-live ones included, is edited in place by id
  (`rotatePlatformCredential`, `editsCredentialsInPlace`): only the fields sent
  change, an empty one clears that field, and the row id stays. Model keys,
  `aws`, tool providers that are not connectors and login apps are never
  edited: saving one replaces the row.

`src/libs/platforms/registry.ts` is the only list of platforms. Adding one is a
descriptor there — nothing in the service, router or UI enumerates them.

**Every outbound vendor call resolves its key the same way: the org's stored key
first, the server's env var second.** Reach for the helper, never
`process.env.<VENDOR>_API_KEY` directly:

- `buildChatModelForOrg(role, orgId, opts)` — LangChain chat models.
- `getLLMClientForOrg(provider, orgId)` — the provider-neutral `LLMClient`.
- `resolveOrgProviderKey(provider, orgId)` (`libs/llm/orgKey.ts`) — the raw key,
  for a call site that constructs its own SDK client. Returns null when the org
  supplied none; fall back to the env var then, do not fail.
- `resolveToolProviderKey(provider, orgId)` (`libs/tools/orgKey.ts`) — the same
  answer for a built-in tool provider (`tavily`, `brave`, `firecrawl`, and
  `openai` for image generation). `storedToolProviderCredential(provider, orgId)` answers
  the readiness question the Tools catalog asks, and answers it by resolving
  the key and dropping it rather than by counting rows — a live row whose
  document no longer carries the registry's field name decrypts fine and
  spends nothing, so counting rows put a green badge over keys no call could
  use. Both go through `spendablePlatformKey`, which is the single definition
  of a key a call can spend; a readiness check therefore pays for a decrypt.
  A tool provider reads the org off `opts.orgId`, so every tool that calls one
  has to hand its org down — `webSearch`, `fetchUrl`, `crawlSite` and their MCP
  twins in `interfaces/mcp/tools/capability-tools.ts` all do.

**Amazon Bedrock is the exception to "the key is one string."** Its credential
is an AWS access key pair, stored under the `aws` platform, so
`resolveOrgProviderKey('bedrock', …)` deliberately returns null — handing back
field one would hand back the access key id, which authenticates nothing. Use
`resolveBedrockCredentials(orgId)` (`libs/llm/bedrockCredentials.ts`), which
returns `{ source: 'org' | 'environment', keyPair }`. A null `keyPair` means
"leave the AWS SDK's credential chain in charge" — the only route by which
`AWS_BEARER_TOKEN_BEDROCK` or a host's instance role can sign the call, so never
substitute an empty pair for it.

Bedrock is also the one AWS call site allowed the platform-identity fallback
that `resolveAwsCredentials` refuses by default, and the reason is narrow:
`InvokeModel` on a foundation model reads and writes no Vocion resource, so the
blast radius is that we pay for the tokens — the same exposure OpenAI and
Anthropic already have. Anything touching KMS, AgentCore or a deploy role still
goes through `resolveAwsCredentials` with the fallback off.

**Per-agent vendor, per-workspace embeddings.** `harness.modelProvider` in agent
YAML (`anthropic` | `openai` | `bedrock`) picks the vendor for one agent's chat
model — a different axis from `harness.runsOn`, which picks where the loop
executes. Embeddings are **not** per-agent: `defaults.embeddingProvider` /
`defaults.embeddingModel` in `workspace.yaml` land on `project.embeddingConfig`
and apply workspace-wide. That asymmetry is deliberate. A query vector is only
comparable to vectors produced by the same model, so an agent embedding queries
on a different provider from the one that ingested the documents would degrade
search with no error anywhere.

Already wired: the five chat-model call sites, `libs/retrieval/embedder.ts`,
`libs/retrieval/reranker.ts`, `services/agents/tools/kitVision.ts`,
`libs/tools/image/openai.ts`, and the paid tool providers
`libs/tools/websearch/{tavily,brave}.ts` + `libs/tools/browse/firecrawl.ts`.
Deliberately still on the server's key, because no org is in scope where they
run: `DiscoveryDetectionService` and `services/feedback/classifier.ts`.

**Never cache a client keyed on anything less than the exact key in use.** A
per-provider singleton hands the first org's key to every org after it. Build
per call — the constructor is nothing next to the HTTP round trip, and a
rotated or revoked key then takes effect on the next call with nothing to
invalidate. Any new outbound path gets a test that runs two orgs in sequence and
asserts each got its own key.

**Only `CredentialValidationError` and `VaultDecryptionError` may reach a
client.** Both are written for a person and name no secret — the first from the
platform registry, the second from the vault, which is why that type exists at
all. Anything else carries whatever the database or vault produced: log it with
its `cause` and return something generic.

Supplied keys never take a Vocion-side expiry — the vendor owns the lifetime.

Encryption at rest is `VOCION_CREDENTIAL_VAULT`: `local` (wrapping key in
`VOCION_CREDENTIAL_VAULT_KEY`, same database as the wrapped key — development
only) or `kms` (AWS KMS under `VOCION_KMS_KEY_ARN`). On `local` with
`NODE_ENV=production`, an unset `VOCION_CREDENTIAL_VAULT_KEY` throws rather than
falling back to a per-process ephemeral key, which would orphan every
credential stored under the previous one.

## Multi-Tenancy

- **People call a tenant an Org.** In the schema it is a `tenant_account` row
  (people join through `account_membership`), and in code `orgId` means the
  WORKSPACE (`project.id`), not the Org — so identifiers keep saying
  "account"; only text a person reads says "Org". Never rename the code to
  match.
- One Org by default (`orgsMode()` in `src/services/OrgPolicy.ts`): one Org
  on the server and each person in at most one — creating a second Org
  (`newOrgProblem`) or accepting an invite into a second Org
  (`secondOrgProblem`) is refused, with a sentence saying why. Only an
  extension lifts that rule (`orgs.multiOrg`, `src/libs/extensions.ts`;
  `VOCION_ORGS=multi` is the conventional switch it reads). Core alone is
  always single-Org and ships no Org switcher.
- **One Personal per person per install** (`services/workspace/personalProject.ts`),
  on their home Org (the Org their Personal lives on; at first, their oldest
  membership). It reads in place across every Org they belong to, with their
  own access (`services/personal/reach.ts`, `acrossOrgs.ts`): waiting_on_me,
  briefs, query_state and asks, each item labelled with its Org. An Org whose
  "Include in members' Personal" is off (`tenant_account.include_in_personal`)
  reaches Personal only as counts with links. Results stay in Personal; an ask
  runs in the asked workspace and is charged there; Personal's own model use
  (its turns, briefs) is charged to Personal, so the home Org pays. A
  single-Org install reads its one Org, as before. Old per-Org Personals fold
  in with `npm run personal-projects:merge` (dry run first, then `--apply`).
- Tenancy is first-party, not delegated to an identity provider: a
  `tenant_account` owns one or more `project` rows (`src/models/Schema.ts`)
- Every Auth.js session carries `{ user: { id, accountId, projectId, role } }`
  (`src/libs/Auth.ts`); the active project is held in a `vocion_active_project`
  cookie that the JWT callback honors on the next issue. The cookie is written
  by the `/w/[workspace]` entry route (`app/[locale]/(auth)/w/…/route.ts`),
  which the sidebar switcher navigates through; build every outbound link with
  `workspaceUrl()` in `src/libs/links.ts` so it names the workspace
  (`docs/routing.md`)
- Data is scoped by project (via `auth()` → `projectId`). `guardAuth` in
  `src/routers/AuthGuards.ts` still returns `orgId` as an alias of `projectId`
  because the business-content tables keep their `org_id` column for now
- Roles: `org:admin`, `org:member` (defined in `src/types/Auth.ts`)
- Nothing to enable in a provider dashboard: set `AUTH_SECRET` and run the
  migrations. `VOCION_AUTH_PROVIDER` defaults to `local` (`src/libs/Env.ts`)
- **Sign-in stays invite-only** whatever the method. Google, Microsoft
  (`AUTH_GOOGLE_*`, `AUTH_MICROSOFT_ENTRA_ID_*`) and email links (when mail is
  on) go through one pure decision, `services/auth/signInDecision.ts`: a
  provider-verified address links to its login (and the person is told —
  "Google added to your sign-in methods"), or accepts its pending invites
  through `acceptInviteAsNewUser` (the invite form's own path), or — only where
  the operator listed its domain in `VOCION_AUTO_JOIN_DOMAINS`, single-Org
  installs only — joins the install's Org as a member (`services/auth/autoJoin.ts`).
  Everyone else is refused. The adapter never creates a user. Providers are
  descriptors in `libs/identity/signInProviders.ts`; what each is trusted for
  is in `libs/identity/trustedEmail.ts` and
  `docs/guides/sign-in-with-google-or-microsoft.md`.
- **Invites join at sign-in.** Every completed sign-in, password included,
  accepts the invites still open for the login's address
  (`joinPendingInvites`, `services/auth/joinInvites.ts`), choosing them with
  `invitesToJoin` — the same rule a first sign-in uses: every Org that asked on
  multi-Org, the one allowed Org on single-Org. Joined Orgs are told to the
  person as an `org-joined` notification. An invite to an address that already
  has a login is also told in the app (`org-invited`, `tellInvitee`) and listed
  on Profile → Invitations with one Join. With mail on, an invite is also
  emailed ("Join <Org> on Vocion", `services/InviteMail.ts`) and can be resent
  from its row; Copy link always works.
- **Forgot-password** mails a single-use, 30-minute, hash-only link in the URL
  fragment and never says whether an email has a login
  (`services/auth/passwordReset.ts`; needs mail on and `NEXT_PUBLIC_APP_URL`).
  Transactional mail renders through `libs/mail/templates.ts`. The dev mail
  sink (`VOCION_MAIL_SINK_DIR`, `libs/mail/sink.ts`) keeps a JSON copy of every
  message and is the transport when mail is on without Resend — Playwright
  reads it (`e2e/accounts`).
- **Two-step sign-in (TOTP)** is `services/auth/mfa.ts`; the secret is
  vault-encrypted under the scope `user:<id>`. Required by `VOCION_REQUIRE_MFA=1`
  or `tenant_account.require_mfa`. A session that still owes a code carries
  `session.mfa` and an EMPTY `user.id`, so every guard reads it as signed out;
  only the sign-in page and `/api/mfa/*` read it. The JWT callback clears it
  only on an in-process proof from `/api/mfa/verify` (`mfaCompletionProof`),
  never on data a browser posts to `/api/auth/session`. Guard on
  `session.user.id`, never on `session` alone. A hold lasts ten minutes
  (`HELD_SIGN_IN_TTL_MS`), then reads as fully signed out.
- **Ending sessions.** A change to a person's sign-in (a new password by reset,
  profile or script; two-step on, off or reset) calls `endOtherSessions`
  (`services/auth/sessionVersion.ts`), which raises `user.session_version`; the
  session callback reads a token stamped with an older number as signed out.
  The route the change came from keeps its own session with `keepThisSession`
  (`libs/Auth.ts`), never by trusting a browser's `/api/auth/session` update.
- **Rate limits and lockouts** all go through `libs/rateLimit` with the
  policies in one list (`policies.ts`): `hit` to count an attempt,
  `tooManyRequests` for the 429 with `Retry-After`. A lockout `hit`s BEFORE it
  checks the secret and `clear`s on success — never check-then-count-failures,
  which a parallel burst walks straight past; `peek` is only a cheap early
  refusal. Password checks go through `services/auth/passwordCheck.ts`, code
  checks through `countSecondFactorAttempt` (`services/auth/mfa.ts`). Limits
  guarding a secret count in Postgres (`rate_limit_hit`), throughput limits in
  memory. Per-IP subjects come from `libs/http/clientIp.ts` (right-most
  `X-Forwarded-For` hop, `VOCION_TRUSTED_PROXY_COUNT`; the value per topology is
  in `infra/aws/README.md`). A missing subject or a failing store allows;
  `VOCION_RATE_LIMIT=off` is for test runs.

## Database Schema

- **tenant_account** / **project** - first-party tenancy; Stripe subscription
  fields live on `tenant_account`
- **user** / **auth_account** / **session** / **verification_token** - Auth.js
  tables, wired through `@auth/drizzle-adapter` in `src/libs/Auth.ts`
- **account_membership** - user ↔ Org (`tenant_account`) membership and role
- **organization** - legacy tenancy row (plain text id, Stripe subscription
  fields, timestamps); superseded by `tenant_account` / `project`
- **todo** - Sample CRUD entity scoped to user/org

To modify: edit `src/models/Schema.ts`, then `npm run db:generate && npm run db:migrate`.

Migration conventions — index builds that must not take a write lock, and the
expand-and-contract rule for column changes — are in
`packages/core/migrations/CONVENTIONS.md`. `npm run check:migrations` enforces
the index rule and runs in CI.

## Environment Setup

Copy `.env.example` to `.env.local` and fill in your keys. Required:

1. **`AUTH_SECRET`** - Auth.js session signing secret. Required whenever
   `VOCION_AUTH_PROVIDER` is unset or `local`, which is the default
   (`src/libs/Env.ts`). Generate one with `openssl rand -base64 32`. Auth is
   self-contained — there is no 3rd-party auth service to sign up for.
2. **PostgreSQL** - Database (local via Docker or PGLite, production via Neon/Supabase/etc.)

Optional: Stripe (payments), Sentry, Better Stack, Checkly, Crowdin.

`VOCION_AUTH_PROVIDER` also accepts `clerk`, which reads `CLERK_SECRET_KEY` and
`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`. That path is reserved for the hosted
product and is **not wired in core** — leave the variable at its default.

## Key Directories (Infrastructure)

```
infra/
├── README.md                       # Full infrastructure docs
├── docker-compose.platform.yml     # Langfuse + OTel compose
├── otel/                           # OpenTelemetry collector config
├── aws/                            # AWS deploy stubs
└── terraform/                      # IaC

requirements/                       # Product specs and case studies
├── overview.md                  # Platform vision
├── architecture.md              # System architecture
├── sales-assistant-*.md                   # the Sales Assistant sales agent case study
└── ...
```

## Git history

- **After a history rewrite, reset to the remote — never pull or merge.** On
  2026-09-09 `docs/internal/` was purged from this repo's history and every
  branch was force-pushed, leaving every checkout on commits that no longer
  exist. Merging then reconciles two unrelated histories and re-adds every
  purged file, since the local side still has them. Tells: an absurd
  `git rev-list --count HEAD..origin/main`, or `forced-update` in
  `git reflog show origin/main`.
- **`git reset --hard origin/<branch>` is the user's call. Ask first, every
  time.** Two checks before it: `git status` clean, since `--hard` discards
  uncommitted work too; and your commits visibly present in
  `git log --oneline origin/<branch>` — read and match them yourself. If either
  fails it is recovery, not routine: unpushed commits need cherry-picking onto
  the new base, and a branch with no remote exists nowhere else.
- **A purge unpublishes nothing.** Clones and forks keep the files, and GitHub
  serves the old commits by SHA until it garbage collects. Treat the exposure
  as having happened.

## Conventions

- **Faster, then better, then safer when possible — in that order (Chris, 2026-09-30).** Every
  feature, and above all every agentic workflow and step, is built for speed first, quality
  second, and safety where it does not cost the speed. An agent gets the outcome and the freedom
  to reach it; a plan, contract or scope is where it starts, never a fence (`repo_read_diff`
  reports files outside a task's `allowedPaths` as a finding, never a refusal). The system
  finishes its own work: a reversible, low-risk action runs itself once the agent's confidence
  clears its bar, with Undo one move away (`libs/actions/autoAccept.ts`), and a failed run its
  action calls safe to repeat tries again on its own (`libs/actions/failureRecovery.ts`).
- **Accelerate, never block (Chris, 2026-09-29 — core, non-negotiable).** Vocion exists to
  speed a person up and raise quality, never to stop them (`docs/DESIGN-PRINCIPLES.md`,
  principle 13). In code that means:
  1. **The person's word runs.** What a person tells an agent to do runs as their action, with
     undo, and shows no card. Consent is a model's reading of their own words
     (`services/agents/turnJudge.saidToDecide`). Cards and review are for what an agent decides
     on its own.
  2. **Checks inform; they never hard-stop a person.** A quality check (capabilities, wiki, the
     proposal bar, declared gates) returns its finding as advice (`GateTurn.onPersonsWord`,
     `runProposal`'s advice). The person hears it only when it changes the ask, in one line.
  3. **Nothing fails silently; everything heals.** Every step delivers, or fails with its reason
     where the person is looking, retries itself carrying that reason, and asks once only when
     recovery runs out. A step that "completes" without its deliverable is a failure.
  4. **Meaning is read by a model, never matched.** Intent, consent, "did it answer", "did it
     claim work": a small model returns typed fields (`turnJudge.ts`), and code routes on them. No
     regexes, keyword lists or `includes()` over a person's words or an agent's reply, and no
     editing an agent's words after it writes them. Voice is the agent's `voice:` setting.
  5. **No concretions in core logic.** No type slugs, product names or tool names written into
     core behaviour. Read them from the record, the action's result (`result.record`), the
     automation's own config (`do.requireTool`), or the type's own declaration (a type's
     `status` field, read through `libs/objects/statusModel.ts`).

  Before shipping, answer six questions. Can this stop a person who asked for it? Can it fail
  without saying why? Does it read meaning from words? Does it name a type in core? Does it fence
  an agent in? Does it leave finished work for a person to push through? Any yes means it is not
  done.
- **Structural over prompting.** When a model behavior is a REQUIREMENT (cards must emit, raw
  data must never dump, events must be typed), do not iterate system-prompt wording. Prompt once,
  and if the behavior is still inconsistent, enforce it structurally. Levers in order of strength:
  1. typed contracts and events the UI consumes;
  2. a model read with typed output that code routes on (`turnJudge.ts`);
  3. a gated backstop pass that fires only on violation (the owed-write and owed-change passes);
  4. the right tool channel (results as tool messages, never pasted text);
  5. recency reminders inside tool outputs (weakest).

  Never rewrite the model's copy after the fact. Prove behavior with a harness or E2E run: "the
  prompt says so" is not evidence.
- **Principles first.** Product decisions are judged against `docs/DESIGN-PRINCIPLES.md` (see the section
  near the top). If a change cannot pass its test, it is not finished.
- Conventional Commits (enforced by commitlint + lefthook)
- ESLint with Antfu config
- Strict TypeScript
- T3 Env for validated environment variables
- All translations in `src/locales/` - developers maintain `en.json`
- **New dashboard pages use `components/patterns`** (List / Detail / Ledger — see
  `docs/design/patterns.md`); don't hand-roll list/detail/ledger layouts. Hairlines not
  boxes, one primary action per screen, numbers right-aligned in a `Column`.
- **The design system starts at `docs/design/README.md`**: colour, status, the spark, type,
  shape, motion and the one component per job (`docs/design/components.md`). Tokens only: no
  raw palette hues (`emerald-700`, `red-500/30`), no hex, no amber except brand, links, focus
  and "waiting on a person". The spark (the AI colour) appears only while an agent works.
- **Fixtures are fictional, and a test enforces it.** This repo is public. No
  real customer, prospect, contact, venue, email domain or live CRM/Zoom/Clerk
  id goes into a test, story, seed script, doc or screenshot — including in a
  filename. Reuse the fixture cast in
  `packages/core/src/libs/fixtures/realDataGuard.ts` (Northwind, Kestrel Capital,
  Larkfield Systems, Contoso Supply, Bellwater Hall, Acme …), keep each name's role
  the same everywhere, put email addresses at `.example`, and keep an id's
  shape but not its value. `realDataGuard.test.ts` scans every tracked file's
  contents and path on each unit run and fails with the file and line. It
  enforces two lists: `BANNED_NAMES` (specific identities, stored hashed, so
  adding one does not re-commit it) and `REAL_DATA_SHAPES` (patterns for things
  that are not names — a meeting-recording URL, a provider org id, a dialable
  phone number, a street address — so a *different* real value pasted next week
  is caught too). That file explains how to add to either. `Metacto` is
  deliberately not on the list — it owns the product — but it is the seller in a
  fixture, never the customer.
