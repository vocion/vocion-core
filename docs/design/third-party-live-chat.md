# Third-party live chat with a human rep (AG-3688)

A per-workspace way to hand an end user to a human support rep in the
workspace's own support desk, with the user never seeing the desk. Reps work
only in their desk; they never sign in to Vocion. Zendesk (Agent Workspace,
through the Sunshine Conversations API) is the first provider. This is live
chat only: there is no AI mode in this module. Wiring it into an app, the UI,
and any "AI or human" toggle are a separate ticket.

Setup for an admin, the API and what to alert on are in
`docs/guides/zendesk.md`, "Third-party live chat with a rep".

**Two nouns that sound alike.** A *Vocion conversation* is the thread an end
user has with the AI assistant. A *third-party live chat* is a chat with a
person, carried by an outside support tool (Zendesk first) and opened from a
conversation. A chat belongs to the one conversation it opened from and never
spans two: a person has at most one open chat per conversation, and a tap in a
second conversation opens a second chat with its own messages. A chat started
over `POST /api/v1/third-party-live-chats` has no conversation; those share one
open chat per person.

## What it does

- Vocion API: start a chat, send a message, end a chat, read a chat's state and
  messages by our own `chatId`. The app polls Vocion. Vocion doesn't read
  messages back from the desk; its one read is whether a rep still holds the
  conversation, before each of the person's messages.
- The desk pushes rep activity to a webhook with a shared secret: a rep's
  reply, and the rep closing the chat. Every event in a delivery is applied.
  A second webhook on the same secret takes the desk's own business rules,
  for a rep finishing a chat in a way the first never reports (Zendesk: a
  solved ticket).
- A scheduled sweep ends chats by their timeouts and closes, on the desk,
  every chat that ended or failed and is not closed there yet.
- A workspace turns it on with an optional `thirdPartyLiveChat` block on a source whose
  connector kind has a third-party live chat provider. Off, absent or unparsable means
  `start` is refused.

## States (stored, so a page refresh resumes)

`waiting` (asked for a rep, none has answered) -> `connected` (a rep replied)
-> `ended`, with `ended_reason` `user`, `idle`, `no_rep` or `rep`. `failed` is
terminal and carries `last_error`. Ending or failing a chat owes a close on
the desk; `provider_closed_at` and `provider_close_outcome` (`closed`,
`already_gone`, `refused`, `gave_up`) record how it went.

## Providers

A provider is one support desk, registered by connector kind
(`libs/thirdPartyLiveChat/registry.ts`, the kind from `connectorKindOf`). The interface
is `libs/thirdPartyLiveChat/types.ts`. Nothing in `services/thirdPartyLiveChat/` names a desk: a
second provider is a new file in `libs/thirdPartyLiveChat/` and one line in the
registry. The tests prove this with a fake second provider
(`libs/thirdPartyLiveChat/fakeProvider.ts`) that has its own payload shape, header and
failure statuses.

**How the desk is chosen.** There is one action,
`third_party_live_chat.start`, with one grant, `start_third_party_live_chat`,
and neither names a desk. The grant is held by the caller's token (a token
whose role is admin or member holds every grant, `ROLE_GRANTS` in
`services/authz.ts`). On every tap the action's precheck reads the workspace's
source with third-party live chat on (`enabledThirdPartyLiveChatSource`,
`services/thirdPartyLiveChat/sources.ts`), and `startThirdPartyLiveChat` takes
that source's provider from `libs/thirdPartyLiveChat/registry.ts` by its
connector kind (`zendesk`) and connects with the source's own credential. A
second desk is a new provider and a source of its kind, not a second action.

A provider gives:

- `connect(credential, retry, deps)`: a connection made per use from the
  source's credential (never cached, so a rotated key is used at once and one
  workspace's key never serves another), with `start` (which posts the
  person's first message before handing the conversation to reps),
  `sendUserMessage`, `stillWithReps` (whether a rep still holds the
  conversation, asked before each send), `tellRep` (a note in the
  conversation, posted before Vocion lets go of one it ended), `close` and,
  when the desk has one, `closeMany` for a bulk close.
- `webhookSecretMatches(credential, headers)` and `webhookEvents(body)`, which
  reads its own payload into `rep_replied` and `rep_closed` events, and,
  optionally, `deskRuleEvents(body)`, which reads a desk-rules delivery into
  `rep_resolved` events naming our own chat ids.
- `failureOf(err)`: what a failed call means, as the sweep and the start need
  it: whether a close is `closed`, `already_gone`, `refused` (the desk would
  repeat it), `try_again`, or `source_failing` (stop calling this source this
  run); whether a start was refused or the desk was unavailable; whether a
  send may have left; whether it was a rate limit.
- Its defaults: `defaultConcurrency`, `defaultRetry`, `maxPerBulkClose`,
  `longestStartMs` and `longestSendMs`, the longest its start, and one
  message with its check, can take under the most patient retry the YAML
  allows.

Each chat stores its `provider` and `source_slug`, so it is ended and closed
by the provider it was opened on, even after the source's kind changes or
third-party live chat is switched off.

For end-to-end runs, `VOCION_THIRD_PARTY_LIVE_CHAT_SCRIPT` swaps each provider's calls out
for scripted answers while keeping its webhook check and parsing
(`libs/thirdPartyLiveChat/scripted.ts`); refused in production without
`VOCION_ALLOW_SCRIPTED_THIRD_PARTY_LIVE_CHAT=1`.

## Where it lives

- `libs/thirdPartyLiveChat/`: the provider interface, registry, settings (`thirdPartyLiveChat` YAML
  block), webhook secret check, Zendesk provider, scripted and fake providers.
- `libs/zendesk/conversations.ts`: the Conversations API client (app-scoped key
  over Basic auth, retry rules, the rep-reply test).
- `services/thirdPartyLiveChat/thirdPartyLiveChat.ts`: start, send, end, read.
- `services/thirdPartyLiveChat/webhook.ts`: the webhook's events.
- `services/thirdPartyLiveChat/sweep.ts` and `close.ts`: the sweep and closing on the desk.
- `services/thirdPartyLiveChat/chats.ts` and `sources.ts`: the chat row and its source.
- `app/api/v1/_routes/third-party-live-chats/`: the four API calls.
- `app/api/webhooks/live-chat/[project]/[source]/route.ts`: the webhook, and
  `desk-rules/route.ts` beside it for the desk's business rules; both run
  `handleDelivery.ts`.
- `live-chat.sweep`, every two minutes (`services/background/deploymentSchedules.ts`).
- Migration `0238_live_chat.sql`: both tables.

## Decisions

- Our own `chat_id`, with partial unique indexes so one user has at most one
  open chat per Vocion conversation, plus one open chat started over REST with
  no conversation (a double click cannot open two tickets). Until AG-3726 it was
  one open chat per workspace, which handed a tap in a second conversation the
  first conversation's chat.
- Messages are stored in both directions with a unique key on
  `(chat_id, provider_message_id)`, so two copies of one webhook cannot both
  insert. The app reads them with a cursor.
- Zendesk: a chat opens with the person's first message, so `message` is
  required on start. The message is posted, then `passControl` hands the
  conversation to Agent Workspace: Agent Workspace lets go of a conversation
  with no messages about 240 ms after `passControl`
  (`empty_history_on_passcontrol`; AG-3688 spike). Until the pass, any other
  message is refused (`CHAT_NOT_READY`).
- Zendesk: only a `switchboard:releaseControl` with `source.type:
  zd:agentWorkspace`, and a `__zendesk.reason` other than
  `empty_history_on_passcontrol`, is a rep ending the chat (seen from a rep:
  `AGENT_END_SESSION`). Vocion's own release comes back with `source.type:
  api` and is ignored.
- Zendesk: a solved ticket ends the chat (Drew, 10 Dec 2026), though Zendesk
  sends nothing for it: Agent Workspace keeps the conversation. `passControl`
  puts `dataCapture.systemField.tags` (`vocion_live_chat vocion_chat_<id>`) on
  the ticket, and a Support trigger on Solved posts the tags to the
  desk-rules webhook. Each `vocion_chat_<id>` ends that chat as `rep`, scoped to
  the delivery's workspace, source and provider. The webhook answers without
  calling the desk: the close stays owed and the sweep releases the
  conversation on its next run (within about two minutes), with no note. A
  rep reply stored after the solve, in the late-reply window, leaves
  `updated_at` alone, so it does not push that close back by the ten minute
  retry spacing.
- Two installs on one Zendesk account (dev and production) each number their
  chats from 1, so a `vocion_chat_<id>` tag alone can name a chat in either.
  The source's optional `thirdPartyLiveChat.environmentTag` is added to the ticket's
  tags at handoff (`ticketTagsFor`), and each install's Solved trigger also
  requires its own tag, so a solve only reaches the install that opened the
  chat. The desk-rules route itself does not check the tag; the trigger's
  condition is what keeps the installs apart.
- Before each message the provider is asked whether a rep still holds the
  conversation (Zendesk: `GET /conversations/{id}`, held while
  `activeSwitchboardIntegration.name` is `zd-agentWorkspace`). A message
  posted after the rep's End session opens a new ticket the person never sees
  answered, and the release webhook can be late or lost. So when no rep holds
  it, the message is kept as failed, the chat ends as `rep` (already closed),
  and the API answers `CHAT_CLOSED`. When the check itself fails, the message
  is not sent (`MESSAGE_NOT_SENT`, safe to send again). A "not held" answer is
  read once more a second later before it counts (Zendesk), since it ends the
  chat. One extra read per message; its time wasn't measured. The check
  narrows the race, it doesn't close it: an End session landing between the
  read and the post still opens a new ticket, and the release webhook then
  ends the chat as `rep`.
  Right after a start: a message is refused (`CHAT_NOT_READY`) until the
  start has answered, which is after `passControl` answered. In the spike's
  one timed start (polled every 100 ms, an earlier start that sent no first
  message, 9 Dec 2026), `zd-agentWorkspace` was already active at +709 ms,
  before the start answered at +823 ms; a direct API run (message, then
  `passControl`) also left Agent Workspace holding the conversation. So the
  first check should see it held; see "Not verified yet".
- When Vocion ends a chat (`user`, `idle`, `no_rep`), it posts a note for the
  rep before `releaseControl`, because the release leaves the rep's ticket open
  and looking live. Only on the first close try (`updated_at <= ended_at`), so
  a close the sweep retries for seven days posts it once. A failed note is
  logged and the release goes out anyway. No note for `rep` (the rep ended it)
  or `failed` (no rep ever had it).
- Zendesk: a rep reply is `author.type: business` with `source.type:
  zd:agentWorkspace`. Anything else (the user's own messages echoed back, a
  bot) is ignored.
- `waiting` -> `connected` on the first rep reply, which stamps
  `first_rep_reply_at`: the one event whose meaning is certain.
- Retries only for 429 and connection errors, with backoff and jitter (except
  a 429 `switchboard_too_many_actions`, reported at once). A send
  that times out after the request left is not retried, because the POST is
  not idempotent and the rep would see it twice. Defaults are the provider's;
  the YAML can override them.
- The timeouts are per chat: `idle_minutes` and `waiting_minutes` are copied
  from the source when the chat opens, so the sweep needs no source to end a
  chat, and a YAML change never moves a chat already open.
- No polling of the desk for replies. The webhook is how rep activity
  arrives; a rep closing a chat arrives as `rep_closed` (Zendesk:
  `switchboard:releaseControl`) and is recorded as already closed on the desk.
  The check before each message is the only read, and it also catches a lost
  close.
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
- Who may call `/api/v1/third-party-live-chats`: any tenant API token or member session,
  with no capability beyond that, the same as `/api/v1/conversations/{id}/records`. The
  app is trusted to name its own end users; a chat is read only with the
  `callerId` that started it, and the list by conversation only lists that
  `callerId`'s chats. A token scoped to one end user, so Vocion checks who is
  asking itself, is vocion/vocion-core#1643.

## The sweep

Built to keep working when thousands of chats end at once or the desk is slow
or down.

- One run at a time (a Postgres advisory lock), every two minutes.
- Ending is bulk SQL: one `UPDATE ... RETURNING` for idle chats, one for
  unanswered ones, each bounded by a constant five minutes first so the
  partial index skips every recent chat, then by the chat's own window.
- A start not opened on the desk after the longest any registered provider's
  start can take (Zendesk: about 16 minutes for its five calls; never under five minutes) is failed, and the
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
  401, 403, a 429 for the account, 5xx) gets no more closes that run. A limit
  on one conversation (Zendesk: 429 `switchboard_too_many_actions`) is
  `try_again`: only that chat waits for its next try.
- No per-conversation limiter, on purpose. Zendesk allows 10 switchboard
  actions per conversation per 60 seconds (AG-3688 spike, with no
  `Retry-After`). Vocion makes 2 per chat (`passControl` in start,
  `releaseControl` in close; 6 at most with the default 3 tries, 10 with the
  YAML's most patient 5, if every one were sent again after a dropped
  connection) and every chat opens its own conversation, so the limit can't
  be passed. This 429 is not retried inside the call (it has no `Retry-After`
  and the window is 60 seconds): it is reported at once. A feature that hands one
  conversation off again (reconnect, transfer) would need one. The same note
  sits by `ZENDESK_CLOSE_CONCURRENCY` in `libs/thirdPartyLiveChat/zendesk.ts`.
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
- A user message a crash left `pending` is marked failed with "may or may
  not have reached the rep", so the poll cursor moves on. It waits out the
  longest a provider's send or start can take under the most patient retry
  policy (`longestSendMs`, `longestStartMs`; Zendesk: about 16 minutes, the
  start's), and never less than five minutes.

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

`0241_third_party_live_chat.sql` (AG-3726) renames the tables to
`third_party_live_chat` and `third_party_live_chat_message`, keeping every row,
and replaces the one-open-chat-per-person index with one open chat per Vocion
conversation. It leaves a view under each old table name, and the source's old
`liveChat` settings key, so the previous release keeps working while the
containers roll. The release after it drops the views and the key; the
statements are in the migration's header. A workspace YAML that still says
`liveChat:` fails its apply with a message naming the new key, since the
apply replaces the whole config and would otherwise turn third-party live
chat off without a word.

Rolling back: the schedule is applied when the durable executor starts and
kept in the durable store. Moving its id to `deploymentSchedules.ts`'s
`unwanted` list removes it on the next boot; `npm run durable:schedule --
remove live-chat-sweep` stops it at once but only until a boot applies it
again. A plain revert of the code must run that first: a build without the
job fails every tick.

## Checked on a live account (AG-3688 spike, 9 and 10 Dec 2026)

- Rep replies reached the webhook while Agent Workspace held control, about
  200 ms after they were written, as `author.type: business` with
  `source.type: zd:agentWorkspace` (`isRepReply`).
- `passControl` on a conversation with no messages: Agent Workspace releases
  it at once (`empty_history_on_passcontrol`) and opens no ticket. With a
  message first, it keeps control and opens the ticket about a second later.
- A rep gets a messaging reply box only with the Chat entitlement on ("Enable
  Chat entitlements for user", Chat role Agent). Without it, only an internal
  note. On the test account (Support Professional, no Suite, no Chat plan)
  it turned on with no billing prompt; whether it costs anything on other
  plans isn't known.
- Solve does not release the conversation and sends nothing; End session
  does, within about half a second (`AGENT_END_SESSION`). After End session, a
  new customer message opens a new ticket.
- Vocion's `releaseControl` leaves the rep's ticket open, and its echo comes
  back with `source.type: api`. A business message posted while Agent
  Workspace holds the conversation shows in the rep's log as from "Vocion";
  one posted after a release never shows in Agent Workspace.
- `dataCapture.systemField.tags` in `passControl` metadata lands on the ticket.
- Webhook retry: a delivery answered 500 on purpose was not sent again in
  about 16 minutes, though Zendesk's Conversations API reference ("Retry
  policy", https://developer.zendesk.com/api-reference/conversations/)
  describes up to 5 retries over 15 minutes. A lost delivery is the accepted
  risk (Drew, 8 Dec 2026, recorded in `services/thirdPartyLiveChat/webhook.ts`).
- Rate limits: `releaseControl` from 1 to 25 calls at once had p95 under
  300 ms, and 0 of 165 calls got a 429. The limit found is per conversation
  (above).
- The Conversations API key worked on that account, which is not on Suite.
- The Support trigger and desk-rules webhook, end to end on a dev install
  (10 Dec 2026): a chat's ticket was solved, the chat ended as `rep` 1.8 s
  later, Zendesk recorded the delivery as a success, and the sweep released
  the conversation about 87 s after that.
- The desk-rules webhook sends the same `X-API-Key` as the Conversations
  webhook (one secret on the credential), and the route accepted it. Kept on
  purpose; the cost and the three places to change it are in
  `docs/guides/zendesk.md`, step 5.

## Not verified yet

- How Zendesk joins `{{ticket.tags}}`: it is split on spaces and commas, or
  read as a list, since Zendesk doesn't document it. The live check below
  worked, so whatever Zendesk sent was read.
- The note to the rep and the check before each message against a live
  account; both use calls the spike made by hand.
- A ticket going from Solved to Closed (`ticketClosed` in the API spec): not
  tried, since closing a ticket can't be undone.
- A person who ends the chat while it is still starting: the note to the rep
  goes into the conversation before Agent Workspace takes it, and the start's
  own close then releases it with no second note. Whether the rep sees that
  note on the ticket wasn't checked.
- A message sent within moments of a start: whether Zendesk can still show
  someone other than Agent Workspace as active after `passControl` answered.
  One timed run saw it active before the start answered, which doesn't prove
  every case. If it ever showed late by more than the one-second re-read, the
  check would read "not held" and end a third-party live chat as `rep`.
- Posting the first message before `passControl` on an account with an AI
  agent turned on: whether it answers in the moment before the pass lands. The
  test account was not checked for one.
