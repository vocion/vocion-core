# Vocion docs

## Start here

- [**Product Design Manifesto**](./DESIGN-PRINCIPLES.md) — why Vocion exists and the bar every product decision is held to: outcomes over activity, accountability with an owner, automation that is earned, complexity hidden without hiding the truth. Ends with the five-question test.
- [**Getting started in a new workspace**](./guides/getting-started-in-a-workspace.md) — what a person meets first: the workspace's lead core seeds into every new shared workspace, its one-sentence introduction and three starters, the short interview, the setup plan as one-click cards that run as the person's own action with Undo, and the sidebar's Getting started · N of 5 checklist read from what is really there.
- [**Branding: your Org's logo and colours**](./guides/branding.md) — the Org's logo, mark, accent, heading font and mail sender, worn by the sidebar, sign-in, the browser tab and outbound mail: "Make it yours" from chat (a preview card drafted from the company's site), Brand settings, or a workspace `brand.yaml` adopted once; accents checked for AA in both themes; workspaces' documents inherit it. White-label is an enterprise extension.
- [**Goals and sprints**](./guides/goals.md) — an outcome a person owns past one conversation, measured by a saved view counted live, by milestones, or as a sprint: 2 to 10 weekly targets with a scorecard the agent logs with evidence and the person's own number always wins.
- [**Spend: every model call in one ledger**](./guides/spend.md) — one `model_call` row per paid call, written where every charge already lands, carrying the workspace, Org, agent, feature, person, conversation, run, model and effort; read by any of them over any period on Observability → Spend, over oRPC and at `GET /api/v1/spend`; the dozen calls that never charged now do, once.
- [**Automations: teach it once, it runs for every row**](./guides/automations.md) — a specialist records the work in Slate and narrates why; Vocion drafts the automation, its expert approves it, and it runs for a whole list in parallel, escalating exceptions to the expert, reading back every change, and reporting what it did and what it found.
- [**Browser runs: work on sites with no API**](./guides/browser-runs.md) — an agent does a task in a web browser while the person watches beside the conversation: asked in words or with `@browser`, steps with their reasons, approval before anything that submits, sends, pays, saves or deletes, secrets kept from the model, its own container, and a checkpoint that survives a restart.
- [**Getting started — build an agent workforce from zero**](./getting-started.md) — the tutorial. Explains the configuration-driven model, then builds a complete workforce file by file, with a worked example of every entity type. Read this first.
- [**Workspaces (workspace-as-code)**](./workspace.md) — what a workspace is, how to create one, how to author and apply changes, and how base packs layer underneath.
- [**Plugins — capability you turn on**](./plugins.md) — `plugins: [wiki, data-rooms, proposals]`: a directory of agents, skills, pages, missions, automations, teams and trust rules that composes under the workspace like the base pack; the Plugins page and the chat both switch one on; how the three shipped plugins are built and how to write one.
- [**Company — a company function stood up in one move**](./apps/company.md) — the Company app: pick a template (Software Company, Marketing Agency, Support Org), answer two or three questions, and the workspace gets the teams, measures, missions, automations, trust rules and budgets that function runs on, with you accountable; how templates are built and what an install guarantees.
- [**Entity reference**](#entity-reference) — every authored file type, field by field.
- [**Where an agent turn runs**](./agent-execution.md) — the loop, the model, and the AWS account, kept apart. Read it before touching `harness.runsOn`, `harness.modelProvider`, or anything named AgentCore. Includes what the `provider` → `runsOn` rename changes for an existing workspace (nothing, unless you want it to).
- [**Object model**](./object-model.md) — the lookup table: where each object is authored, its schema symbol, its table, its runtime, its UI surface. Includes runtime-only objects (tool calls, runs, events).
- [**Artifacts — one live thing beside the conversation**](./artifacts.md) — `render_*` / `read_artifact` / `update_artifact`, the `artifact` + `artifact_version` tables, the pane a person and an agent both edit, the version rules (restore never rewrites, human saves collapse), the log at `/dashboard/artifacts`, and exporting one as a workspace page.
- [**Routing — the workspace in the URL**](./routing.md) — why `/w/<slug>/…` exists, what the entry route does, and the phase-2 design for `/{account}/{workspace}/…` as the canonical URL.
- [**Design system**](./design/README.md) — the one place to start for anything visual: the 60-second version, colour and status tokens, the spark (the AI colour), type, shape, motion, and the one component per job.
- [**Dashboard patterns — List, Detail, Ledger**](./design/patterns.md) — the UI pattern library every dashboard page composes from: which archetype for which page, anatomy, do/don't, and the migration checklist for the remaining pages.
- [**The API reference — generated from the handlers**](./api-reference.md) — how the OpenAPI document is read out of `/api/v1`, how to regenerate it, and how to write a route's doc comment so it reads well.
- [**Review operations in the base pack**](./review-ops.md) — the review-queue agents and approval-drafting skills that ship in `core@2.1.0`, how to activate them, and how to override one.

## Dashboard map

The sidebar has two views, both derived from one registry
(`packages/core/src/features/navigation/dashboardNav.ts` — groups, order, labels,
icons, admin gating; the ⌘K palette and the breadcrumb read the same list).

| View | Section | Pages |
|---|---|---|
| **Work** | Workspace | Chat `/dashboard/chat` · Needs you `/dashboard/inbox` · Briefings `/dashboard/briefings` · Search `/dashboard/search` |
| | Pinned · Pages · surfaces | This person's pins; the workspace's own pages (`/dashboard/p/<slug>`) and saved canvases; surfaces the workspace switched on |
| **Manage** | Team | Teams & agents `/dashboard/teams` (tabs: Agents `/dashboard/agents`, Hire an agent `/dashboard/hire`; `/dashboard/marketplace` 308s there) · Missions `/dashboard/missions` · Workflows `/dashboard/workflows` · Schedules `/dashboard/schedules` |
| | Knowledge | Connectors `/dashboard/connectors` · Objects `/dashboard/objects` · Learnings `/dashboard/learnings` · Context `/dashboard/workspace` |
| | Build | Skills & tools `/dashboard/skills` (tabs: Tools `/dashboard/tools` — every tool the workspace's agents can reach, by family: built-ins, records, each connected source, each REST source with its reads and writes, who holds each and whether it can run; Vision models `/dashboard/models`) · Evals `/dashboard/evals` · Apps `/dashboard/apps` (one card per app; each app's page has its features as On/Off switches; `/dashboard/plugins` and `/dashboard/marketplace/plugins` 308 here) |
| | Insights | Team report `/dashboard/team-report` · Activity `/dashboard/activity` · Observability `/dashboard/observability` · Autonomy `/dashboard/autonomy` · Adoption `/dashboard/adoption` (admins) |
| | Organization | Members `/dashboard/members` · Developers `/dashboard/developers` (MCP + REST endpoints, API credentials, docs) · System `/dashboard/admin` |
| **You** | avatar menu | Profile `/dashboard/profile` |

Old URLs redirect: `/dashboard/api-tokens` → Developers; `/dashboard/sources` →
Connectors; `/dashboard/logs` → Activity; `/dashboard/playbooks` → Skills.

## Entity reference

One page per authored entity type. Each page lists every field with its type,
default, and effect, plus a worked example and the rules the loader enforces.

| Entity | Authored at | What it is |
|---|---|---|
| [Workspace manifest](./entities/workspace-manifest.md) | `workspace.yaml` | The workspace's identity, defaults, lead, surfaces, plugins, and base-pack pin |
| [App manifest](./entities/app-manifest.md) | `packages/core/templates/apps/<id>/app.yaml` | An app in the rail: its plugins, its nav sections, and the home it opens on (tiles, what needs you, each project's figures) |
| [Base pack](./entities/base-pack.md) | `packages/core/templates/base/pack.yaml` | The reusable layer that loads underneath a workspace, and how activation and overrides work |
| [Agent](./entities/agent.md) | `agents/<slug>.yaml` | An LLM orchestrator: prompt, hierarchy, what it may reach, harness settings |
| [Team](./entities/team.md) | `teams/<slug>.yaml` | A group of agents under a lead, with an accountable human, a goal, and the KPIs it is graded on |
| [Skill](./entities/skill.md) | `skills/<slug>/SKILL.md` | A unit of work the agent reads on its own judgement |
| [Playbook](./entities/playbook.md) | `playbooks/<slug>/SKILL.md` | Standing context attached to a skill or an agent by name |
| [Mission](./entities/mission.md) | `missions/<slug>.yaml` | A standing responsibility: goal, success criteria, autonomy |
| [Workflow](./entities/workflow.md) | `workflows/<slug>/workflow.yaml` | A deterministic procedure with human gates |
| [Automation](./entities/automation.md) | `automations/<slug>.yaml` | The only place time and events live: when, then do |
| [Object type](./entities/object-type.md) | `objects/<slug>/type.yaml` | The definition of a business entity, and how to classify into it |
| [Source](./entities/source.md) | `sources/<slug>.yaml` | A connection to outside data, its sync cadence, and who may retrieve from it |
| [Trust rules](./entities/trust.md) | `trust.yaml` | Which actions may auto-execute, above what confidence, and where each kind stands on the autonomy ladder — see the [earned autonomy guide](./guides/earned-autonomy.md) |
| [Learning step](./entities/learning-step.md) | `learnings/<name>.yaml` | A named bucket of accumulated rules an agent reads |
| [Eval dataset](./entities/eval-dataset.md) | `evals/<slug>.yaml` | Test cases for one agent, graded on substance |
| [Ask](./entities/ask.md) | runtime — `POST /api/v1/asks` | One question waiting on a person, answered on the Needs-you page or over the API |
| [Workspace page](./workspace-pages.md) | `pages/<slug>.yaml` | A tenant-defined dashboard page, derived from a core page archetype |

Workspace pages keep their own page because they are file-only: nothing is
written to the database and `workspace:check` / `workspace:apply` do not know
about them.

## Guides

- [Getting started in a new workspace](./guides/getting-started-in-a-workspace.md) — the seeded workspace's lead, the setup interview, `setup_options` / `propose_setup` and the `setup` card, `app.install` and `members.invite`, and the Getting started checklist.
- [Sign-in](./guides/sign-in.md) — every way in (password, Google, Microsoft, email link, two-step sign-in), how invite-only holds and the order the decision runs in, invites joined at every sign-in, limits and lockouts, ending other sessions on a password change, and how one person's login works on several environments.
- [Password reset](./guides/password-reset.md) — "Forgot password?": a single-use, 30-minute link in the URL fragment, the same answer for every address, what a reset ends and lifts, the limits, and the operator's fallback.
- [Invites](./guides/invites.md) — inviting from Members, the "Join <Org> on Vocion" email with Copy link as the fallback, Resend and Re-invite, accepting with a password, Google, Microsoft or an email link, an existing login joining with one click or at its next sign-in, auto-join domains (`VOCION_AUTO_JOIN_DOMAINS`), and the dev mail sink.
- [Connect your systems](./guides/connect-your-systems.md) — the docked walk-through that ranks what to connect from evidence (apps, mail host, the Org, what was named), connects each by login or inline key, verifies each with a test call and a first-sync preview, and ends with what each unlocks; `connect_system` and its four ways in.
- [Branding](./guides/branding.md) — `tenant_account.brand` (migration 0199), `OrgBrandService`, `org.brand_apply`, `propose_brand` and the `brand` card, `/dashboard/brand`, public logo files at `/api/media/brand/…`, `MailMessage.brand`, and the `branding.whiteLabel` seam.
- [Sign in with Google or Microsoft](./guides/sign-in-with-google-or-microsoft.md) — "Continue with Google", "Continue with Microsoft" (work or school accounts) and emailed sign-in links, all still invite-only: the settings, the redirect URIs to register (`/api/auth/callback/google`, `/api/auth/callback/microsoft-entra-id`), setup in the Google Cloud console and an Entra app registration, exactly which address each provider is trusted for, and linking or unlinking from the profile.
- [Agents in Slack](./guides/slack.md) — mention an agent in a channel, it answers in the thread.
- [Extensions](./guides/extensions.md) — how a deployment builds in `@vocion/enterprise`, and the neutral seams it adds through (budget guard and observer, `ext` routes and pages, slots, the Org policy hook).
- [Workflows](./guides/workflows.md) — a fixed procedure that needs agents: `agent` steps (one agent, one bounded task, a typed result validated and retried once), a bounded `repeat` (`until`, `max`, `onExhausted`), `when` to skip a step, run and step labels a person reads everywhere, approvals decided as Decisions, `workflow.start` for one run per item, and an SEO page pipeline worked through.
- [Schedules](./guides/schedules.md) — one register per workspace: every automation a row that names the app that installed it, filtered by app on `/dashboard/schedules` and drawn by the same rows in each app's "How it is doing" panel; `visibility: system` keeps an app's internal hand-offs out of the list until an admin shows them.
- [GitHub as an event source](./guides/github.md) — pull requests, checks, reviews, merges and failed deploy runs on the repositories a workspace lists become `pr.*` and `run.failed` events automations act on; the read-only token and its permissions, the payload shapes, dedupe keys that make a re-poll idempotent, the optional webhook at `/api/webhooks/github`, and an example `when: { event: pr.checks_completed, filter: { conclusion: failure } }`.
- [Team threads](./guides/team-threads.md) — a lead puts one question to its specialists together: they post in rounds and answer each other, it ends on a settle rule (the lead's word, every member complete, the round or budget cap), the lead writes the outcome, and the whole thread is one run with its cost. Opened by `open_team_thread` or the `team-thread` job; works on both loops.
- [Team performance](./guides/team-performance.md) — the measurement model behind `/dashboard/team-report`: measures with provenance (verified · observed · human-confirmed · agent-reported), what Vocion derives (attainment, trend, cost per outcome, human load), the setup state, evidence chains and outcome lineage.
- [Any REST API as a live source](./guides/rest.md) — declare a token-authenticated API's endpoints (Bearer by default, or the header and scheme the API asks for) in `sources/<slug>.yaml` with `kind: rest`: each read becomes a live agent tool (`<prefix>_<name>`), each write is proposed through the `rest.request` action onto the review queue, and `trust.yaml` grants autonomy one endpoint at a time (`rest.request.<source>.<action>`). The YAML contract, the templating rules, the input-schema subset, and what every failure reads as.
- [QuickBooks Online as a knowledge source](./guides/quickbooks.md) — a company's accounts, invoices, bills, payments and journal entries as read-only documents, one per record with its numbers on metadata; log in once per company (no key to paste, since Intuit rotates the refresh token), or turn on sample data to try it with a fictional company and no login.
- [Finance and HR systems](./guides/finance-and-people.md) — the two connector families behind `finance_list` / `finance_get` (Stripe, QuickBooks, Xero, NetSuite, Ramp, BILL) and `people_list` / `people_get` (Gusto, Rippling, Workday): read-only, the org's own credential per call, one draft-invoice action with Undo, and personal data never returned. One page per vendor: [Stripe](./guides/stripe.md), [Xero](./guides/xero.md), [NetSuite](./guides/netsuite.md), [Ramp](./guides/ramp.md), [BILL](./guides/bill.md), [Gusto](./guides/gusto.md), [Rippling](./guides/rippling.md), [Workday](./guides/workday.md).
- [GitLab as a code host](./guides/gitlab.md) — the repo family's second host, on gitlab.com or a self-managed instance: merge requests, pipelines, approvals and merges on the projects a workspace lists become the same `pr.*` and `run.*` events as GitHub's (keyed `gitlab:`), agents read and write merge requests through the same tools and actions, and the software factory pushes branches and opens merge requests; Connect with GitLab or a pasted access token, and the optional webhook at `/api/webhooks/gitlab`.
- [Zendesk](./guides/zendesk.md) — one Zendesk account through a Confidential OAuth client (client credentials grant, since Zendesk is retiring API tokens): the subdomain, client ID and secret as a `zendesk` credential, Test connection checks the token and which user the client acts as, tokens cached per scope set with one retry on a 401, nothing synced; plus two anonymous live tools that list and read the public Help Center articles (`zendesk_list_help_center_articles`, `zendesk_get_help_center_articles`).
- [App stores](./guides/app-stores.md) — an iOS app through an App Store Connect team API key and an Android app through a Google Play service account, one source per app: every review filed as a document with its rating, reply, storefront, language and app version as filters; Test connection lists the apps the credential sees; Play's API returns only the last week of reviews, so its source never deletes and needs a schedule more often than weekly; `app_store.reply_review` posts the developer's reply, with Undo; `app_releases`, `app_builds`, `app_stability` and `app_sales` read releases, rollouts, builds, TestFlight, crash and ANR rates, error issues, diagnostics, downloads, proceeds and ratings; `app_store.set_rollout` pauses, resumes, widens or completes a rollout, always approved by a person. Releasing, App Review, What's New and TestFlight are actions too (`app_store.release`, `app_store.submit_for_review`, `app_store.set_release_notes`, `app_store.testflight_add_build`, `app_store.testflight_invite`).
- [Squarespace](./guides/squarespace.md) — a client's Squarespace site: pages read through the public JSON, and pages published as a draft post by a browser run in the site's editor, live only on a second approval. Repository sites get a pull request instead: [GitHub, publishing a page](./guides/github.md#publishing-a-page-to-a-site-in-a-repository).
- [Webflow](./guides/webflow.md) — a client's Webflow site: Log in with Webflow (a site API token under Advanced), the blog collection's field mapping learned from its schema and latest post for a person to apply, pages saved as draft CMS items through the Data API and updated in place by slug, live only on a second approval.
- [PostHog as a knowledge source](./guides/posthog.md) — one document per day of event counts, unique users, totals and error counts from a PostHog project, read with `search_knowledge` and summed with `posthog_event_counts`; the personal-key-not-project-token rule, what is and is not stored (aggregates only), and how the day window and checkpoint work.
- [Web analytics as a measure source](./guides/web-analytics-measures.md) — read qualified traffic, users, conversions and signups from GA4 so an adoption number carries a **verified** chip instead of an agent's own count; the service-account role it needs, and why an unconfigured measure shows "not connected" rather than 0.
- [Email](./guides/email.md) — outbound mail (Resend), the `daily-team-report` and `notify-asks` jobs, and a mailbox per workspace: mail `revenue@…` and the workspace's lead answers in a threaded reply.
- [Evals in Vocion](./guides/evals.md) — **start here.** What an eval is, the four kinds of test you can run and when to reach for each, a worked tutorial graded first by Vocion and then by AWS, how the grader plugs in so a third one could be added, where to read the results, and what to do when a number looks wrong.
- [Evals graded by AWS AgentCore](./guides/agentcore-evals.md) — point a dataset at Amazon Bedrock AgentCore instead of Vocion's own judge: the IAM key it needs, the workspace YAML, which ground truth each evaluator level accepts, what costs tokens and what does not, and what AWS's refusal messages actually mean.
- [Prompt caching](./guides/prompt-caching.md) — **nothing to configure; it is on.** The prefix of every agent turn is cached at the vendor by default: what that saves (measured at 7.2x on a warm turn; a cache read is 10% of the input rate **and** does not count toward the Bedrock tokens-per-day quota), the per-model minimum below which a prompt is ignored rather than charged, the one case where turning it off is worth it (an agent called less often than once every five minutes), how to read cache counts in Langfuse and CloudWatch, and the three levels of off switch.
- [The model-upgrade test](./guides/model-upgrade-test.md) — run one role's eval dataset on today's model and a new release, compare on cost per passed case.
- [The weekly org review](./guides/org-review.md) — once a week the team looks at itself: idle agents, spend that is not paying, corrections people keep making, teams behind on their measure. Each finding is filed on Needs you as an `org.change` proposal (retire, re-scope a budget, hire, adopt a standing rule) with its evidence, waiting for a person, with Undo; and the rulebook is compacted — near-duplicates merged with their counts kept, unused and contradicted rules retired, never deleted. `defaults.orgReview` sets the cadence and thresholds.
- [Needs you — the one decision surface](./guides/needs-you.md) — every kind of thing waiting on a person (proposals, asks, stopped runs, suggested rules) in one list; the detail by kind, the verbs and keys, and how each decision feeds learning and autonomy. `/dashboard/review` forwards here.
- [Acting from context](./guides/act-from-context.md) — structured page/record context on every turn, the `page_context` tool, `<AskAboutThis>`, opening the surface with intent, recommended-action status streaming back, and the `act-within-bounds` autonomy path.
- [Agent tools that write](./guides/agent-tools.md) — every tool an agent has that changes something, and the action it rides: `propose_action` for connector writes, `file_ask` / `withdraw_ask` for a question to a person, `update_object` for a record's fields, the self-improvement tools; how each is gated, undone and switched off per agent.

## Deployment

- [Multiple environments](./deployment/multiple-environments.md)
- [Parent project pattern](./deployment/parent-project-pattern.md)

## Decision records

- [ADR 0001 — LangChain / deepagents](./internal/adr/0001-langchain-deepagents.md)
- [ADR 0002 — context execution interface](./internal/adr/0002-context-execution-interface.md)
- [ADR 0003 — skill, playbook, operation](./internal/adr/0003-skill-playbook-operation.md)
- [ADR 0005 — factory engines, the scoreboard, the router, rollback](./adr/0005-factory-engines-and-scoreboard.md)
- [ADR 0006 — dynamic routing with Jev: a key turns it on](./adr/0006-dynamic-routing-with-jev.md)

Internal working notes (roadmap, changelog, use cases) live in
[`internal/`](./internal/).

- [Lists and the CRM starter](./guides/lists.md) — personal Lists, shared schemas, chat tools, permissions and storage.
