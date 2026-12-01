# Factory desk

Vocion in front of a delivery factory. People ask where they talk; the factory builds; the desk carries
everything between the two.

| Step | Who | How |
| --- | --- | --- |
| Asked | a person, in a thread or the app's chat | mention the desk |
| Clarified | the desk | at most one round of questions, only for what the ticket cannot start without |
| Filed | the desk | `mcp_act` → the factory's filing tool; the ticket link is posted in the thread |
| Needs a person | the factory | it pings the workspace, which reads its updates then; the desk answers from the thread when the thread settled it, else asks the thread |
| Answered or approved | a person, in the thread | the desk passes it on with `mcp_act` → the factory's `decide_ticket`, in their name: every step, to the merge |
| Handed over | a person says "answer it for me" | the desk reads it, decides with its own judgment, records it as theirs decided by the desk, and says why |
| Shipped | the factory | the release page is posted in the thread |

## Setting it up

1. Turn the plugin on. In the app: **Apps → Workforce → Features → Factory desk**. In a workspace folder:
   `plugins: [factory-desk]`. Either way it brings the `factory` source (`sources/factory.yaml` in this plugin),
   with the Metacto Factory's tool names.

   A factory fits when it has a tool that files a request and takes an `origin` object, one that answers what a
   ticket waits on, and a read that returns `{updates: [{id, conversation, text, url, asks}]}` and takes
   `{ack: [ids]}`. If yours names its tools differently, give the workspace its own `sources/factory.yaml`: it
   replaces the plugin's whole.
2. On Connectors, click **Connect** on the factory's MCP server row and paste the factory's MCP endpoint as the
   API base URL and a token that reaches only this team's tickets as the bearer token. For the Metacto Factory,
   both come from the client's Setup page, Vocion card, **Make a Vocion token**.
3. To take requests from Slack too, bind the channel to `factory-desk`.
4. To let the desk answer the factory on its own when the thread already settled the question, add to the
   workspace's `trust.yaml`:

   ```yaml
   - action: mcp.act.factory.answer_ticket
     autoApproveAbove: 0.85
     enabled: true
     rung: execute-within-bounds
     risk: low
   ```

   That rule covers facts only. A decision (`decide_ticket`) never gets a rule: it runs on a person's word, and
   the desk's own is always a card. Without the rule the desk's own answer is a card too. What a person says in the thread is passed on
   either way: their word runs.
