# Live chat with a human rep (AG-3688)

A per-workspace way to hand an end user to a human support rep in the
workspace's own support desk, with the user never seeing the desk. Reps work
only in their desk; they never sign in to Vocion. Zendesk (Agent Workspace,
through the Sunshine Conversations API) is the first provider. This is live
chat only: there is no AI mode in this module. Wiring it into an app, the UI,
and any "AI or human" toggle are a separate ticket.

Setup for an admin, the API and what to alert on are in
`docs/guides/zendesk.md`, "Live chat with a rep".

## What it does

- Vocion API: start a chat, send a message, end a chat, read a chat's state and
  messages by our own `chatId`. The app polls Vocion; Vocion never reads chats
  back from the desk.
- The desk pushes rep activity to a webhook with a shared secret: a rep's
  reply, and the rep closing the chat. Every event in a delivery is applied.
- A scheduled sweep ends chats by their timeouts and closes, on the desk,
  every chat that ended or failed and is not closed there yet.
- A workspace turns it on with an optional `liveChat` block on a source whose
  connector kind has a live chat provider. Off, absent or unparsable means
  `start` is refused.

## States (stored, so a page refresh resumes)

`waiting` (asked for a rep, none has answered) -> `connected` (a rep replied)
-> `ended`, with `ended_reason` `user`, `idle`, `no_rep` or `rep`. `failed` is
terminal and carries `last_error`. Ending or failing a chat owes a close on
the desk; `provider_closed_at` and `provider_close_outcome` (`closed`,
`already_gone`, `refused`, `gave_up`) record how it went.

## Providers

A provider is one support desk, registered by connector kind
(`libs/liveChat/registry.ts`, the kind from `connectorKindOf`). The interface
is `libs/liveChat/types.ts`. Nothing in `services/liveChat/` names a desk: a
second provider is a new file in `libs/liveChat/` and one line in the
registry. The tests prove this with a fake second provider
(`libs/liveChat/fakeProvider.ts`) that has its own payload shape, header and
failure statuses.

A provider gives:

- `connect(credential, retry, deps)`: a connection made per use from the
  source's credential (never cached, so a rotated key is used at once and one
  workspace's key never serves another), with `start`, `sendUserMessage`,
  `close` and, when the desk has one, `closeMany` for a bulk close.
- `webhookSecretMatches(credential, headers)` and `webhookEvents(body)`, which
  reads its own payload into `rep_replied` and `rep_closed` events.
- `failureOf(err)`: what a failed call means, as the sweep and the start need
  it: whether a close is `closed`, `already_gone`, `refused` (the desk would
  repeat it), `try_again`, or `source_failing` (stop calling this source this
  run); whether a start was refused or the desk was unavailable; whether a
  send may have left; whether it was a rate limit.
- Its defaults: `defaultConcurrency`, `defaultRetry`, `maxPerBulkClose` and
  `longestStartMs`, the longest its start can take under the most patient
  retry the YAML allows.

Each chat stores its `provider` and `source_slug`, so it is ended and closed
by the provider it was opened on, even after the source's kind changes or
live chat is switched off.

For end-to-end runs, `VOCION_LIVE_CHAT_SCRIPT` swaps each provider's calls out
for scripted answers while keeping its webhook check and parsing
(`libs/liveChat/scripted.ts`); refused in production without
`VOCION_ALLOW_SCRIPTED_LIVE_CHAT=1`.

## Where it lives

- `libs/liveChat/`: the provider interface, registry, settings (`liveChat` YAML
  block), webhook secret check, Zendesk provider, scripted and fake providers.
- `libs/zendesk/conversations.ts`: the Conversations API client (app-scoped key
  over Basic auth, retry rules, the rep-reply test).
- `services/liveChat/liveChat.ts`: start, send, end, read.
- `services/liveChat/webhook.ts`: the webhook's events.
- `services/liveChat/sweep.ts` and `close.ts`: the sweep and closing on the desk.
- `services/liveChat/chats.ts` and `sources.ts`: the chat row and its source.
- `app/api/v1/_routes/live-chats/`: the four API calls.
- `app/api/webhooks/live-chat/[project]/[source]/route.ts`: the webhook.
- `live-chat.sweep`, every two minutes (`services/background/deploymentSchedules.ts`).
- Migration `0238_live_chat.sql`: both tables.

## Decisions

- Our own `chat_id`, with a partial unique index so one user has at most one
  open chat per workspace (a double click cannot open two tickets).
- Messages are stored in both directions with a unique key on
  `(chat_id, provider_message_id)`, so two copies of one webhook cannot both
  insert. The app reads them with a cursor.
- Zendesk: `passControl` to the Agent Workspace switchboard happens before the
  first message is posted, otherwise Zendesk's default responder can answer.
  Until then a message is refused (`CHAT_NOT_READY`).
- Zendesk: a rep reply is `author.type: business` with `source.type:
  zd:agentWorkspace`. Anything else (the user's own messages echoed back, a
  bot) is ignored.
- `waiting` -> `connected` on the first rep reply, which stamps
  `first_rep_reply_at`: the one event whose meaning is certain.
- Retries only for 429 and connection errors, with backoff and jitter. A send
  that times out after the request left is not retried, because the POST is
  not idempotent and the rep would see it twice. Defaults are the provider's;
  the YAML can override them.
- The timeouts are per chat: `idle_minutes` and `waiting_minutes` are copied
  from the source when the chat opens, so the sweep needs no source to end a
  chat, and a YAML change never moves a chat already open.
- No polling of the desk. The webhook is the only way rep activity arrives;
  a rep closing a chat arrives as `rep_closed` (Zendesk:
  `switchboard:releaseControl`) and is recorded as already closed on the desk.
  A rep reply up to ten minutes after the rep closed the chat is still stored,
  since Zendesk does not promise to deliver a closing reply before the release
  that follows it.
- The webhook is per workspace and source, compares the secret in constant
  time, refuses a body over 1 MB, applies every event (no count cap; more than
  100 is logged), and never touches a chat in another workspace, source or
  provider.
- Ending a chat closes it on the desk at once (Zendesk: `releaseControl`,
  which is replay-safe). A close that fails leaves the chat owed, for the sweep.
- Stored errors and API answers are fixed sentences; the desk's words, which
  name the account and the calls, go to the server log only. Any other error,
  a database error above all, is logged by name and code only, because its
  text can carry a query's parameters.
- Retention: chats and messages are kept. No purge is built; that is a
  decision for when a client asks.
- Who may call `/api/v1/live-chats`: any tenant API token or member session,
  with no capability beyond that, the same as `/api/v1/conversations`. The
  app is trusted to name its own end users; a chat is read only with the
  `callerId` that started it.

## The sweep

Built to keep working when thousands of chats end at once or the desk is slow
or down.

- One run at a time (a Postgres advisory lock), every two minutes.
- Ending is bulk SQL: one `UPDATE ... RETURNING` for idle chats, one for
  unanswered ones, each bounded by a constant five minutes first so the
  partial index skips every recent chat, then by the chat's own window.
- A start not opened on the desk after the longest any registered provider's
  start can take (Zendesk: 13 minutes; never under five) is failed, and the
  conversation it made, if any, is closed. As a second guard, a start whose
  chat ended while it ran closes the conversation again after `passControl`.
- Closing is the only call the sweep makes to the desk: chats whose close was
  never tried (`updated_at` still equals `ended_at`: chats ended this run, and
  ones an earlier run's budget or a failing source left untried) and failed
  closes due a retry, oldest
  first, grouped by source so each source's credential is read once. At most
  the source's `concurrency` (default 5) calls are in flight per source and 25
  across all; a provider with a bulk close gets batches of its
  `maxPerBulkClose`.
- No new close starts after 90 seconds; the rest are counted as deferred and
  left for the next run. A source whose answer is `source_failing` (no answer,
  401, 403, 429, 5xx) gets no more closes that run.
- A failed close is retried every ten minutes, not every run: a missing key or
  a refusing desk will not fix itself in two minutes, and each try is logged.
  "Never tried" is read from `updated_at <= ended_at`, so every end stamps both
  with one clock read, and on a closed chat only a close try moves `updated_at`
  (`markCloseTried` stamps past `ended_at`); a
  start still running when its chat was failed records its ids without
  touching `updated_at`, so that close is still owed at once. A separate
  `provider_close_tried_at` column would state this outright, and is open
  for Drew to choose (AG-3688 PR).
  One still owed seven days after the chat ended is given up (`gave_up`). A
  refusal the desk would repeat is recorded once as `refused`. A 404 is
  `already_gone`; a 2xx whose body cannot be read counts as closed.
- Each run logs one line with its counts, the close calls' median and longest
  time, and how many were rate limited.
- A user message a crash left `pending` for five minutes is marked failed
  with "may or may not have reached the rep", so the poll cursor moves on.

## Migration

`0238_live_chat.sql` creates both tables in their final shape. It replaces an
earlier pair (0238 and 0239) that never left this branch. Wherever the old
pair ran, reset before migrating: the drizzle runner (`migrate-prod.ts`) stops
on "relation already exists", but the psql applier
(`infra/aws/apply-migrations.sh`) keys on file name, so it would skip the new
0238 silently and leave the old columns. To reset such a database, drop `live_chat_message` and
`live_chat`, then delete the two old rows from `drizzle.__drizzle_migrations`
(`created_at` 1796700000000 and 1796786400000) or, for the psql applier, from
`__pgsql_migrations` (`0238_live_chat.sql`, `0239_live_chat_columns.sql`).

Rolling back: the schedule is applied when the durable executor starts and
kept in the durable store. Moving its id to `deploymentSchedules.ts`'s
`unwanted` list removes it on the next boot; `npm run durable:schedule --
remove live-chat-sweep` stops it at once but only until a boot applies it
again. A plain revert of the code must run that first: a build without the
job fails every tick.

## Not verified yet (needs a spike on the real account)

Each of these is coded to Zendesk's documented behavior; the spike confirms
it.

- Whether our integration still receives `conversation:message` after
  `passControl` (standby events), or needs `deliverStandbyEvents`.
- Whether Agent Workspace replies carry `source.type: zd:agentWorkspace`
  exactly (`isRepReply`).
- Whether `passControl` before any message makes Agent Workspace open the
  ticket, or the ticket waits for the first message.
- Whether `releaseControl` closes or solves a human agent's ticket. Zendesk
  documents that for AI agent tickets only.
- Whether a rep solving or closing the ticket sends `switchboard:releaseControl`
  to the webhook. With no polling, this is the only way a rep closing a chat
  reaches Vocion; without it such a chat ends by the sweep instead.
- Whether our own `releaseControl` sends a `switchboard:releaseControl` back to
  the webhook. Harmless if it does: the chat is already ended.
- Whether Zendesk retries a webhook delivery that failed, and for how long.
- The Conversations API's rate limit for this account, against the sweep's
  five closes at once per source.
- Plan: the Conversations API key is assumed available on Suite Professional
  or above; not confirmed against the account's plan.
