# Permissions: what an agent may never do

Every action an agent, a workflow or a person runs needs a grant, and the autonomy gate decides when a person has to approve. This guide is about the third tool: the **grants deny list**, a short list of things that must never run, whatever else says yes.

With nothing set, nothing changes. The list is only there when you want it.

The full list of actions you can name is generated from the registry: [Actions reference](../reference/actions.md).

## What you write

```yaml
# workspace.yaml: blocks every agent, workflow, MCP call, API token and person
defaults:
  grants:
    deny: [finance, mcp:billing-mcp]
```

```yaml
# agents/support-lead.yaml: blocks this agent only
harness:
  grants:
    deny: [gmail, rest.request, chat]
```

## What an entry can name

| Entry | Example | Blocks |
| --- | --- | --- |
| An action id | `gmail.send` | That action. A former id (an alias) works too. |
| A service | `gmail` | Every action whose id starts with `gmail.` |
| A grant word | `send_email` | Every action that needs that grant. One word can cover many actions. |
| One kind of change | `org.change.hire_agent` | Only that kind of org change. This is the key trust rules use. |
| An MCP server | `mcp:billing-mcp` | Actions on that source: `mcp.call` and `mcp.act` (`mcp:<sourceSlug>`). Reading it (`mcp_read`, `mcp_list_tools`) is not an action, so it is unchanged: to stop an agent reading a source, leave the source out of that agent's sources. |
| All browser runs | `browser` | Browser runs from starting at all. |

MCP calls go through the `mcp.call` and `mcp.act` actions, so the entries that block them are `mcp` (their service), `mcp_call` (their grant word) or `mcp:<slug>` (one server). A service entry such as `gmail` does not block an MCP call to a mail server. An entry on a service also closes that service's websites to a browser run (see the site map below); a grant word does not.

## A deny always wins

There is no "allow" list to fight with. If an entry names an action, it is blocked, and nothing later can turn it back on: not a trust rule, not a high autonomy level, not a person approving it.

The workspace list and an agent's list **add together**. An agent cannot allow back what the workspace denies.

## Workspace list or agent list?

Deny per agent by default. The agent list says "this agent is not the right one for this job", and the other agents carry on.

Use the workspace list only for actions no agent should ever have, because it also blocks people: approving in Review, API tokens, card taps, and a person's own ask through an agent.

## Why missions and workflows have no list

A mission or workflow acts through an agent, so that agent's list applies. A workflow with no agent uses the workspace list. A workflow whose `agent:` fills to something that is not an agent's slug, or names an agent the workspace does not have, refuses its steps rather than run them without that agent's list. This keeps it to one list per actor, so there is no third place to look when something is refused.

## Which lists are checked where

| Route | Lists checked |
| --- | --- |
| Agent chat: cards, tools, proposals, skills | workspace + that agent |
| Missions | workspace + the mission's agent |
| Workflows naming an agent | workspace + that agent |
| Workflows with no agent | workspace (plus the agent a step's `by: agent:<slug>` names, if any) |
| A teammate a lead consults | workspace + the lead (the teammate acts as the lead, with the lead's grants and credit) |
| Durable flows (`agent:` on the flow) | workspace + that agent; none named: workspace, plus the agent a step's `by: agent:<slug>` names |
| MCP calls (`mcp.act`, `mcp.call`) | workspace + agent, via `mcp:<slug>`, `mcp_call` or `mcp` |
| End user taps a card | workspace + the card's agent |
| Approve in Review | workspace + the agent that proposed it |
| Undo | workspace + the agent that proposed it |
| API tokens | workspace |
| People | workspace |
| Browser runs | workspace + agent, via the site map or `browser` |

Denied actions are not offered as cards and are left out of the ACTIONS list in the agent's prompt. The cards and every run read the lists fresh. The prompt list is cached with the agent's compiled blueprint, and a turn that reads lists different from the ones the cached list was built with rebuilds it first.

## Browser runs and the site map

A browser run can do by hand what an action does through an API, so a denied service also closes its websites. The map is a starter set for the common services:

| Service | Sites |
| --- | --- |
| `gmail` | `mail.google.com` |
| `zendesk` | `*.zendesk.com` |
| `chat` | `app.slack.com` |
| `repo` | `github.com` |
| `hubspot` | `app.hubspot.com` |
| `google_ads` | `ads.google.com` |
| `app_store` | `appstoreconnect.apple.com` |

(`BROWSER_SITE_MAP` in `packages/core/src/libs/actions/browserSites.ts`; `*.` also matches the bare domain.) A service with no sites in the map is blocked as an action only. Deny `browser` to stop browser runs altogether.

## What is not covered

- The permission words API routes use (`approve`, `manage_sources`, `pause_workspace`, `pause_automation`) are unchanged. The deny list touches action checks only.
- An agent's own replies inside a conversation, like a Slack thread or an email it is answering in, are not actions.

Later, not built yet: assisted browser approvals, and growing the site map.

## How apply and check help

- **Apply rejects an entry that matches nothing**, like `gmial`, so a typo cannot leave something unblocked.
- `mcp:<slug>` is checked against the YAML being applied. Removing a source and its deny together passes. Removing only the source fails and names both.
- Retired action ids stay valid, so a deny written before an upgrade still applies after it.
- A misspelled setting name like `grant:` gets a warning, not a rejection.
- `workspace:check` prints each agent's blocked actions and the entry that blocked each.

## What a refusal looks like

A run that hits the list stops with the reason, naming the entry and the list to change. Start of the sentence: `Not allowed to run <action id>:`, then one of these.

Workspace list:

> "gmail" is on the workspace's deny list (defaults.grants.deny in workspace.yaml), which blocks it for every agent, workflow, API token and person.

Agent list:

> "gmail" is on the deny list of the agent support-lead (harness.grants.deny in that agent's YAML).

Browser runs say it in their own words:

> Browser runs are not allowed here: "browser" is on the deny list of the agent support-lead (harness.grants.deny in that agent's YAML).

> The browser did not open mail.google.com: "gmail" is on the workspace's deny list (defaults.grants.deny in workspace.yaml), and browser runs may not open its sites.
