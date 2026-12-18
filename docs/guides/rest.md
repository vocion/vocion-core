# Any REST API as a live source

A workspace with an internal REST API — a delivery tracker, a billing system, a
headless CMS — can give its agents live tools over it, and let them propose
writes to it, by declaring the endpoints in one source file. No code: the
source is `kind: rest`, its `config` lists the endpoints, and the credential
is a base URL plus a bearer token kept in the vault.

Each entry under `tools` becomes one agent tool, called live at chat time.
Each entry under `actions` is a write the agent can only reach through the
`rest.request` action, which lands on the review queue and the
[trust ladder](../entities/trust.md) like every other connector write — a
person approves it until the workspace's `trust.yaml` says an endpoint has
earned autonomy.

It is one mechanism, not a connector per product (design principle 12): the
paths, the arguments and the review wording all come from the workspace.

Not to be confused with the `strapi` connector: `strapi` syncs a Strapi
instance's collections into search on a schedule (read-only, indexed, found
with `search_knowledge`), while `rest` calls any bearer-token API live at the
moment of the question and can propose writes to it — nothing is indexed. A
Strapi instance can be both, as two sources.

## The source file

```yaml
# sources/acme-delivery.yaml
slug: acme-delivery
name: Acme Delivery API
kind: rest
config:
  toolPrefix: delivery # default: the slug with '-' turned into '_'
  healthPath: /api/users/me # GET used by Test connection; default '/'
  tools: # READ endpoints — one agent tool each: <toolPrefix>_<name>
    - name: list_projects
      description: List projects visible to the account. Filter by status.
      method: GET
      path: /api/projects
      input: # JSON Schema (the subset below) → the tool's arguments
        type: object
        properties:
          status: {type: string, enum: [active, archived], description: Project status}
          search: {type: string, description: Substring of the project name}
        required: []
      query: # argument → query parameter; one whose template resolves to nothing is left out
        'filters[status][$eq]': '{status}'
        'filters[name][$containsi]': '{search}'
        'pagination[pageSize]': '100'
      response:
        pick: data # optional dotted path into the JSON to return
        select: ['[].documentId', '[].name', '[].status'] # optional: only these leaves, after pick
        maxChars: 40000 # default 40000, measured on the compact JSON; past it the text is cut and says how long it was
    - name: get_project
      method: GET
      path: /api/projects/{documentId} # path parameters come from the input, and must be required
      input: {type: object, properties: {documentId: {type: string}}, required: [documentId]}
  actions: # WRITE endpoints — reachable only through the rest.request action
    - name: update_milestone
      description: Change a milestone's name or due date.
      method: PUT
      path: /api/milestones/{documentId}
      input:
        type: object
        properties:
          documentId: {type: string}
          name: {type: string}
          dueDate: {type: string, format: date}
        required: [documentId]
      body: {data: {name: '{name}', dueDate: '{dueDate}'}} # template; a key whose value resolves to nothing is dropped
      reversible: false # false puts an Irreversible badge on the card
      review: # review card wording, templated from the input
        title: Update milestone {documentId}
        fields:
          - {label: Name, value: '{name}'}
          - {label: Due, value: '{dueDate}'}
```

`npm run workspace:check` validates every entry at apply, with the entry
named: a mistyped key, an input schema outside the subset, a `{placeholder}`
that names no argument, a path parameter that is not required, two tools with
one name. Nothing reaches an agent until the file is right.

### Fields

| Field | Default | What it does |
|---|---|---|
| `toolPrefix` | the slug, `-` → `_` | The first word of every tool name. |
| `healthPath` | `/` | What Test connection GETs with the token. Any 2xx counts. |
| `endUserHeader` | none | A header that carries the calling app's end-user token on every read — see [Reads for one end user](#reads-for-one-end-user). |
| `tools[]` | `[]` | Live reads. Each becomes `<toolPrefix>_<name>` for every agent that holds the source. |
| `actions[]` | `[]` | Writes. Reachable only through `rest.request`. |

Every tool or action:

| Field | Required | What it does |
|---|---|---|
| `name` | yes | snake_case. The tool suffix, or the action name `rest.request` takes. `list_actions` is reserved. |
| `description` | no | What the model reads. Defaults to `<METHOD> <path>`. |
| `method` | yes | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. |
| `path` | yes | Under the credential's base URL. `{param}` segments are substituted from the input, URL-encoded; each must be a required input property. |
| `input` | no | The arguments, as JSON Schema — see the subset below. Default: no arguments. |
| `query` | no | Parameter name → template, on a tool or an action alike. A parameter whose template resolves to nothing is not sent. |
| `response.pick` | no | Dotted path into the JSON to return, e.g. `data.items`. A missing path is reported, not papered over. |
| `response.select` | no | The leaves to keep, applied after `pick` — see [Selecting fields](#selecting-fields). Anything not named is dropped. |
| `response.maxChars` | 40000 | Longest text handed back, measured on the compact JSON the model reads (no indentation). Past it the text is cut and ends with a notice giving the total length. |

An action also takes:

| Field | Default | What it does |
|---|---|---|
| `body` | none | The JSON body as a template. Keys whose value resolves to nothing are dropped. |
| `reversible` | `false` | Whether a person could put the write back by hand. `false` badges the card Irreversible. |
| `review.title` | `<description> — <source name>` | The card's title, templated. |
| `review.fields[]` | `[]` | `{ label, value }` rows, templated. A row whose value resolves to nothing is left off. A list reads as words (`AB-1, AB-2`), an empty list as `none`. |
| `verify[]` | `[]` | Reads made through this source's own `tools[]` before a proposal becomes a card — see [Checking a write before it is a card](#checking-a-write-before-it-is-a-card). |

### Selecting fields

An API serves what it serves. A custom Strapi route ignores `fields[]`, so a
list of projects comes back with every row's brief, its notes and its history
inline — a page of JSON per row that the model never asked for and that hits
`maxChars` after three rows. `response.select` names the leaves the contract
wants, and nothing else reaches the model:

```yaml
- name: list_projects
  method: GET
  path: /api/projects
  response:
    pick: data
    select: ['[].documentId', '[].name', '[].status', '[].company.name']
```

For a page shaped `{ data: [ { documentId, name, status, company: { name, notes: {…} }, brief: {…} }, … ], meta: {…} }`
the tool returns `[ { documentId, name, status, company: { name } }, … ]`.

The rules:

- A path is dotted: `name`, `company.name`. `[]` after a key means every
  element of that array: `data[].documentId`, `data[].company.name`. A segment
  that is only `[]` means every element of the value itself, for an endpoint
  whose `pick` already lands on an array, as above.
- The output keeps the original nesting of the selected leaves. Selecting
  `data[].documentId` and `data[].name` yields `{ data: [ { documentId, name }, … ] }`;
  `meta`, or any other key, is kept only if a path names it (`meta.pagination.total`).
- A path that resolves to nothing is simply absent: no error, no `null`. A row
  none of whose selected fields exist stays as `{}`, so the row count is still
  the API's.
- A path that ends on an object or an array keeps that whole subtree.
- No `*`: the contract names its fields. A path may use letters, digits, `_`,
  `-`, `.` and `[]`; anything else, an index like `[0]`, or an entry that is not
  a string is refused at apply with the entry named.

It applies after `pick` and before `maxChars`, on a read tool and on the
result `rest.request` records alike.

### Templates

`{argName}` inside any string is filled from the validated input. Three rules:

1. A string that is exactly one placeholder keeps the argument's own type —
   `'{count}'` sends `3`, not `"3"` — so numbers and booleans survive into a body.
2. An argument that was not supplied resolves to nothing: a lone placeholder
   becomes nothing, a mixed string whose every placeholder is missing becomes
   nothing (so `Due: {dueDate}` vanishes from the card), and a mixed string
   with some arguments present renders the missing ones empty.
3. An object key, an array entry or a query parameter that resolved to nothing
   is dropped — and an object whose every key dropped is dropped with them,
   recursively, so `priority: { name: '{priority}' }` with no priority never
   sends `priority: {}`. A literal `{}` in the template is kept; an emptied
   array stays `[]`.

A path is stricter: a missing path parameter refuses the call, because
`/api/projects/` is a different endpoint from `/api/projects/{id}`.

#### Built-in dates

Agents never do date arithmetic, and an API takes absolute dates, so a
template can name a date the server works out at call time, in the
workspace's timezone (`defaults.timezone`; the person's own zone for a chat
turn; UTC when neither is set), as `YYYY-MM-DD`:

| Placeholder | Resolves to |
|---|---|
| `{$today}` | today |
| `{$today-7d}`, `{$today+30d}` | today plus or minus a whole number of days |
| `{$weekStart}` | the Monday of this week |
| `{$monthStart}`, `{$monthEnd}` | the first and last day of this month |

They work anywhere an input placeholder does — a path, a query value, a body,
a review row — and beside one: `'{$today-7d}..{$today}'`. They are not
inputs: nothing about them reaches the model's tool schema, and the model
passes nothing for them. Any other `{$…}` is refused at apply.

```yaml
- name: due_this_week
  method: GET
  path: /api/milestones
  query:
    'filters[dueDate][$gte]': '{$weekStart}'
    'filters[dueDate][$lte]': '{$today+7d}'
```

### The input schema subset

An object whose properties are `string`, `number`, `integer`, `boolean`, or an
`array` of one of those; `enum` (strings) and `format` (`date`, `date-time`,
`email`, `uri`) on strings; `required`; `description` everywhere. Nothing
else — a nested object is refused with a message pointing at the `body`
template, which is where shape belongs. The subset is what converts to every
model provider's tool schema without a transform.

A list of identifiers needs a little more, so a string (or an array's `items`)
may also carry `pattern` (a regular expression the whole value must match;
anchor it yourself) and `normalize` (any of `trim`, `uppercase`, `lowercase`,
in order), and an array may carry `maxItems` and `uniqueItems`:

```yaml
epicKeys:
  type: array
  maxItems: 10
  uniqueItems: true # repeats are dropped, first kept: the list is a set
  items:
    type: string
    normalize: [trim, uppercase]
    pattern: '^[A-Z][A-Z0-9_]+-[1-9][0-9]*$'
```

On a write, `normalize` and `uniqueItems` are applied first, then `pattern`
and `maxItems` are checked, and the card and the request both carry the
normalized list — `[" ab-1", "AB-1"]` is proposed, shown and sent as
`["AB-1"]`. These keywords are not put on the schema a model is bound with
(not every provider takes `pattern`); `list_actions` shows them as declared.

## Connecting it

1. Apply the workspace, or add the source at `/dashboard/connectors` → REST API
   (the form asks only for the prefix and the health path; the endpoints come
   from the file).
2. **Connect the credential** — two values kept together because a token is
   issued for one API:

   | Field | Shown |
   |---|---|
   | API base URL, e.g. `https://api.acme.example` | in full |
   | Bearer token | masked |

   The token goes out as `Authorization: Bearer <token>` on every call and
   nowhere else: never in a tool result, a card, a log line or an error. Give
   it read rights for the reads, and write rights only for the endpoints the
   source declares as actions. It is stored AES-256-GCM encrypted under the
   workspace's key (KMS-backed on a deployed install) and never written to
   the YAML.

   A workspace holds as many REST credentials as it has REST APIs, told apart
   by name — the connect form names one `REST API (bearer token) — <source>`
   by default — and each source calls with the one it is connected to. Two
   sources never share a credential: a token issued for one API authenticates
   nothing against another, so pointing a second source at a credential
   already in use is refused rather than half-working.

3. **Test connection** GETs the health path with the token and reports three
   checks: the API answered, the token was accepted, and what the source
   declares. Nothing is saved.
4. Give the source to an agent: `connectorSources: [acme-delivery]` in its
   YAML. An agent without the source has no such tool to call.

## What the agent gets

For the example above, an agent holding `acme-delivery` has:

| Tool | What it does |
|---|---|
| `delivery_list_projects` | `GET /api/projects` with the query built from its arguments; returns `data` as text. |
| `delivery_get_project` | `GET /api/projects/{documentId}`. |
| `delivery_list_actions` | The write catalog: each action's name, description, input schema and reversibility, and how to propose one. |

### Where the tools show up

The same tools, wherever a person looks for them:

- **The Tools page** (`/dashboard/tools`) lists the source under its own
  name, after the built-ins: its reads as cards, each saying which agents
  hold it, and beneath them the writes reachable through `rest.request`. The
  chip at the top says whether the source has a credential connected; a
  source with none says so and links to the Connectors page, and a source no
  agent holds yet says that. Each read has its own page with the endpoint,
  the query template and the arguments as a field table.
- **In chat**, a step reads as the source, then the act — *Acme Delivery API ·
  Listing projects…* — and a proposed write as *Proposed update milestone on
  Acme Delivery API*, so a person watching knows which system was asked.
- **Over MCP** (`/api/mcp`), the same reads are served for the configured
  agent, from the same registry.

A read tool returns the API's own answer as compact JSON — no indentation,
so a page costs half the characters it would pretty-printed, against
 and against the model's context alike. A failure is data
the model can say out loud, never a thrown error:

| `error` | When |
|---|---|
| `no_credentials` | Nothing is connected for the source — names the Connectors page. |
| `http_401`, `http_403` | The token was refused: it may have expired or lack rights. |
| `http_404` | Nothing at that path — check the identifier. |
| `http_4xx`, `http_5xx` | The API rejected the request, or failed on its side. |
| `timeout` | No answer within 15 seconds. |
| `invalid_json` | A 2xx whose body is not JSON. |
| `missing_path_param` | A call without a required path parameter; refused before any request. |
| `pick_missing` | The answer has no `response.pick` path; names the top-level keys it does have. |
| `no_end_user_token` | The source sets `endUserHeader` and the turn came with no end-user token for this source's slug; refused before any request. |

### Reads for one end user

Some APIs need to know whose data they serve as well as which app is
calling: a shopper's orders, a member's bookings. Set `endUserHeader` to the
header that API reads, e.g. `x-northwind-user-token`. The calling app passes
its user's token per message in `ask_workspace`'s `end_user_tokens`, under the
source's slug ([Asking the workspace](agent-tools.md#asking-the-workspace)); every read on
the source then sends that token in that header, beside the credential's own
`Authorization`.

- **Reads only.** A source with `endUserHeader` declares no `actions`: a
  write runs after review, when no end user's turn is open.
- **One token per source, chosen by the caller.** A source sends only the
  token under its own slug, so which API gets which token is the calling
  app's choice, never the model's choice of tool. A slug that is not a REST
  or MCP source with `endUserHeader` the agent reads refuses the whole call
  (`END_USER_TOKEN_SOURCE`) before the agent runs. An MCP source takes the
  same key ([MCP sources](mcp-sources.md#reads-for-one-end-user-enduserheader)).
- **No token, no call.** A turn with no token for the source — the
  dashboard, Slack, a mission, an app that left it out — gets
  `no_end_user_token` and the API is never called.
- **The name** is letters, digits and dashes, and never one the client or the
  transport sets (`Authorization`, `Proxy-Authorization`, `Accept`,
  `Content-Type`, `Content-Length`, `Content-Encoding`, `Host`, `Cookie`,
  `Connection`, `Keep-Alive`, `Transfer-Encoding`, `TE`, `Upgrade`, in any
  case).
- **Test connection** sends no end-user token, so point `healthPath` at an
  endpoint the credential alone may read. An `http_401` from a read may be
  the end-user token expiring, not the credential.

The token is never stored, logged or shown to the model. On the container
runtime it rides the turn's signed tool claim, which is signed, not
encrypted: whatever holds the claim can read it for the claim's life. Mint
the token short-lived — the length of a turn, not a session.

**Minting the token (the calling app).** Vocion forwards whatever string it
is given and checks nothing in it, so these rules live in your app:

- **Fresh for every `ask_workspace` call.** Your backend knows the user is
  signed in, so it mints the token there, per call, never once per session.
- **Scoped to that one user**, and read-only if your API has scopes.
- **A few minutes of expiry.** Your API checks the user and the expiry on
  every read. A turn that outlives its token gets `http_401` on its next read
  and the agent says it can't look that up; there is no refresh token, so
  Vocion holds nothing longer-lived than the token itself.

A turn that carries end-user tokens (or end-user cards) gets no AgentCore
Memory: every end user reaches core as the one calling app, so a memory
keyed on the caller would mix one person's facts into another's turn.

## Writing: the `rest.request` action

An agent proposes a write with `propose_action`:

```json
{
  "action_id": "rest.request",
  "action_input": {
    "sourceSlug": "acme-delivery",
    "action": "update_milestone",
    "input": { "documentId": "m-12", "name": "Kickoff", "dueDate": "2026-10-01" },
    "summary": "Move the kickoff milestone to 1 October."
  },
  "confidence": 0.9,
  "rationale": "The client asked for it on Monday's call."
}
```

The why, the evidence and the confidence ride the proposal envelope, as they do
for every action; `action_input` carries only what the endpoint needs plus the
one-line `summary`. `input` is checked against the endpoint's declared schema
before any row is written: a source that does not exist or is not a REST source, an action the
source does not declare, an argument outside the schema, a missing path
parameter, or a `verify` read that does not answer as declared is refused
with a sentence the model can act on.

The proposal lands on Needs you as a card built from the endpoint's `review`
hints — the templated title, the rows that resolved, then Method and Path —
with the source name as its system badge, an Irreversible badge unless the
endpoint says `reversible: true`, and the exact request (method, path, query
and the rendered body) as a code block. Approving sends it with the source's
credential. A non-2xx is a failed run whose reason is the API's own answer;
a success records `{ status, method, path, body }` with the response picked
and capped the same way the reads are.

`rest.request` is external and has no undo, so by default every run waits for
a person. It carries no fixed source: the credential is the one connected to
the source the input names (`Action.sourceSlugFor`).

## Checking a write before it is a card

The schema can say an argument is a list of at most ten ticket keys. It
cannot say each key is the right KIND of ticket, or that the "currently" a
card shows is what the record holds. An action may declare reads to make
first, through tools the same source already declares:

```yaml
verify:
  # One read per entry; {item} names it. The array must declare maxItems (≤ 25).
  - each: epicKeys
    tool: get_issue
    input: {projectId: '{projectId}', issueKey: '{item}'}
    expect: {path: fields.issuetype.name, in: [Epic]} # case-insensitive
    also: {parent: fields.parent.key} # more words for the refusal
    refuse: '{item} is a {found}, not an Epic (its parent: {parent}).'
  # Once, only when epicKeys was sent: the card's "now" must be the record's.
  - when: epicKeys
    tool: get_milestone
    input: {documentId: '{documentId}'}
    expect: {path: 0.epicKeys, sameItemsAs: previousEpicKeys} # as sets; absent = empty
    refuse: 'The milestone currently links {found}; pass exactly that as previousEpicKeys.'
```

`path` walks the read's answer after the tool's own `response.pick`; digits
index arrays. `{found}` is the value there, in words (`none` when absent).
Every failing entry is reported in one refusal, so the proposer fixes them in
one pass, and nothing is queued. A read that fails — the API refuses, the
credential is missing, an argument the read needs was not sent — refuses
too, with the API's own words: a check that could not be made is not a check
that passed. An empty list makes no `each` reads. Apply refuses a check that
names an unknown tool or argument, leaves one of the tool's required
arguments unpassed, or fans out over an uncapped list.

## Granting autonomy per endpoint

The trust ladder keys each run on `rest.request.<sourceSlug>.<action>`, so a
workspace promotes one endpoint while every other still waits:

```yaml
# trust.yaml
rules:
  - action: rest.request.acme-delivery.update_milestone
    autoApproveAbove: 0.95
    enabled: true
    rung: execute-within-bounds
```

A rule on the bare `rest.request` binds to nothing — each endpoint's ledger
stands alone, and earns its own evidence. An endpoint nobody has written a
rule for reads the action's default: external, high risk, execute with
approval.

## Where it lives

| | |
|---|---|
| Connector | `packages/core/src/libs/sources/rest.ts` |
| The contract and its validation | `packages/core/src/libs/rest/spec.ts`, `jsonSchema.ts`, `template.ts` |
| The HTTP client | `packages/core/src/libs/rest/client.ts` |
| The read tools | `packages/core/src/services/agents/tools/restDirect.ts` |
| The write action | `packages/core/src/libs/actions/rest.ts` |
| The credential platform | `rest` in `packages/core/src/libs/platforms/registry.ts` |
