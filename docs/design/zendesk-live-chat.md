# Zendesk live chat (AG-3688)

A generic, per-project way to hand an end user to a human support rep through
Zendesk, with the user never seeing Zendesk. Reps work only in Zendesk Agent
Workspace; they never log into Vocion. This is live chat only: there is no AI
mode in this module. Wiring it into an app, the UI, and any "AI or human" toggle
are a separate ticket.

## What it does

- Vocion API: start a chat, send a message, end a chat, read a chat's state and
  messages by our own `chatId`. The caller polls Vocion; Vocion never polls
  Zendesk on the request path.
- Zendesk pushes rep activity to a signed webhook; the webhook updates the stored
  chat. A scheduled sweep ends idle chats and reconciles any chat whose webhook
  was lost.
- A project turns it on with an optional `liveChat` block on its Zendesk source
  config (YAML). Off, or absent, means `start` is refused.

## States (stored, so a page refresh resumes)

`waiting` (asked for a rep, none has answered) -> `connected` -> `ended`.
`failed` is terminal and carries `last_error`. A user can end a chat from
`waiting` or `connected`. Ending also closes the Zendesk side, so reps never
answer an abandoned chat.

## Decisions taken (from the architect review)

- Our own `chat_id`, with a partial unique index so one user has at most one
  open chat per project (a double click cannot open two tickets).
- Messages are stored in both directions with a unique key on
  `(chat_id, zendesk_message_id)`, so two copies of one webhook cannot both
  insert. The client reads them with a cursor.
- `passControl` to the Agent Workspace switchboard happens before the first
  message is posted, otherwise Zendesk's default responder can answer.
- A rep reply is a `business` message from the Agent Workspace source, not from
  our own integration and not an automation.
- Retries only for 429 and connection errors, with backoff and jitter. A send
  that times out after the request left is not retried, because the POST is not
  idempotent and the rep would see it twice. Defaults are in code; the YAML can
  override them.
- The idle timeout and the reconcile run in one durable scheduled job, not an
  in-process timer.
- The webhook route is per project and compares the shared secret in constant
  time.

## Where it lives

- `libs/zendesk/conversations.ts`: the Conversations API client (app-scoped
  key over Basic auth, retry rules, the rep-reply test).
- `libs/zendesk/liveChatSettings.ts`: the `liveChat` YAML block.
- `services/liveChat/liveChat.ts`: start, send, end, read, the webhook and the
  sweep.
- `app/api/v1/_routes/live-chats/`: the four API calls.
- `app/api/webhooks/live-chat/[project]/[source]/route.ts`: the webhook.
- `live-chat.sweep`, every two minutes (`services/background/deploymentSchedules.ts`).
- Setup for an admin: `docs/guides/zendesk.md`, "Live chat with a rep".

The key lives on the existing `zendesk` credential as four optional fields,
so a workspace has one Zendesk credential, not two. Each chat stores the
source it was opened through (`source_slug`), so ending and reconciling still
work after live chat is switched off.

## Choices made while building

- `waiting` -> `connected` on the first rep reply: the one event whose meaning
  is certain. An assignment or join event, if Zendesk sends one, can replace it.
- A rep reply is `author.type: business` with `source.type: zd:agentWorkspace`.
  Anything else (the user's own messages echoed back, a bot) is ignored.
- The webhook ends a chat on `switchboard:releaseControl`. The sweep ends one
  only when Zendesk says nobody holds the conversation: a holder name this
  code does not recognise never ends a chat a rep may be answering.
- Ending calls `releaseControl`, which is replay-safe. A failed release leaves
  `zendesk_released_at` null and the sweep retries it every ten minutes until
  it succeeds, for ended and failed chats alike (a start that failed after
  making the conversation lets it go too). A 404 counts as released: the
  conversation is gone. The reconcile reads a 404 the same way and ends the
  chat as Zendesk's side (`rep`), with nothing left to let go.
- A rep reply is stored on an open chat, or on one Zendesk's side ended within
  the last ten minutes, since Zendesk does not promise to deliver a closing
  reply before the release that follows it.
- The sweep is bounded for a slow or down Zendesk: an advisory lock keeps it to
  one run at a time, it starts no Zendesk work after 90 seconds, and a source
  that fails to answer (no answer, 429, 5xx) or refuses the key (401, 403)
  is skipped for the rest of the run. Each chat visited moves to the back
  (`updated_at`), so nothing starves.
- What the sweep costs Zendesk: each open chat a minute past opening takes two
  Conversations API reads a run (its recent messages and who holds it), so
  with the 200-chat batch the reconcile makes at most 400 reads every two
  minutes, before retries. Each ended chat due a release retry takes one call,
  at most 200 a run.
- Every message insert locks its chat's row first, so one chat's messages
  commit in id order, and the poll cursor never moves past a `pending`
  message. A crash that leaves one pending is cleaned up by the sweep after
  five minutes.
- Stored errors and API answers are fixed sentences; Zendesk's words, which
  name the account and the calls, go to the server log.
- Retention: chats and messages are kept. No purge is built; that is a
  decision for when a client asks.
- Migration 0238 was amended in place while unmerged; 0239 adds its three new
  columns with `IF NOT EXISTS` for a database that ran the first version. That
  database keeps the first version's indexes, which only matters for speed.
- Rolling back: the schedule is applied when the durable executor starts
  (`services/background/deploymentSchedules.ts`) and kept in the durable
  store. Moving its id to that file's `unwanted` list removes it on the next
  boot; `npm run durable:schedule -- remove live-chat-sweep`
  (`src/scripts/durable-schedule.ts`) stops it at once but only until a boot
  applies the schedule again. A plain revert of the code must run that first:
  nothing removes a schedule the code no longer names, and a build without the
  job fails every tick. A schedule that fails to apply is only logged
  (`applyDeploymentSchedules`), so check it after a deploy with
  `npm run durable:schedule -- status live-chat-sweep`.
- Who may call `/api/v1/live-chats`: any tenant API token or member session,
  with no capability beyond that, the same as `/api/v1/conversations`,
  `/api/v1/feedback` and `/api/v1/push`. The calling app is trusted to name its
  own end users; a chat is read only with the `callerId` that started it.
- `zendesk_opened_at` is stamped when control reaches Agent Workspace. Until
  then a message is refused (`CHAT_NOT_READY`), so a client that repeats a
  start and sends at once cannot reach Zendesk's default responder, and the
  sweep never reconciles the chat, so a `passControl` still in flight is never
  read as "nobody holds it". A chat is reconciled from a minute after it.
  A start not opened once its calls could all have run out (4 calls, each
  `maxAttempts` × 15 s plus the waits between, and never under five minutes)
  is failed and its conversation let go. As a second guard, a start whose chat
  ended while it ran lets the conversation go again after `passControl`.
- The reconcile skips rep replies already stored (one read per chat), so a
  page of replies already seen costs no transactions.
- The idle end is conditional on `last_activity_at` still being before the
  cutoff, so a message sent after the sweep read the chat keeps it open.
- A failing release is retried every ten minutes, not every run: a missing
  key or a refusing Zendesk will not fix itself in two minutes, and each try
  is logged. One still failing seven days after the chat ended is given up:
  stamped and logged, so the sweep stops picking it. A refusal Zendesk would
  repeat (a 4xx other than 401, 403, 404, 408 or 429) is given up at once the
  same way, and a 2xx whose body cannot be read counts as released.
- A rep reply is dated by when Zendesk received it (`received`, never later
  than the clock read after the page that found it), so one the sweep
  recovers late keeps its time; messages are still ordered by id.
- Before an idle chat ends, the sweep stores any rep reply a lost webhook
  missed, so a reply near the cutoff keeps the chat open rather than being
  dropped with it. If Zendesk cannot be read the chat still ends.
- Logs quote only Zendesk's words (key blanked out) and this module's fixed
  sentences; any other error, a database error above all, is logged by name
  and code only, because its text can carry a query's parameters.

## Not verified yet (needs a spike on the real account)

Each of these is coded to the documented behavior; the spike confirms it.

- Whether our integration still receives `conversation:message` after
  `passControl` (standby events), or needs `deliverStandbyEvents`.
- Whether Agent Workspace replies carry `source.type: zd:agentWorkspace`
  exactly (`isRepReply`).
- Whether `passControl` before any message makes Agent Workspace open the
  ticket, or the ticket waits for the first message.
- Whether `releaseControl` closes or solves a human agent's ticket. Zendesk
  documents that for AI agent tickets only.
- Whether a solved ticket releases control, or only a closed one does, and
  whether the conversation then reads with no `activeSwitchboardIntegration`.
- Whether `GET .../messages` returns the newest page by default (the sweep
  reads one page).
- Whether a conversation reads with `activeSwitchboardIntegration` null while
  `passControl` is still pending on Zendesk's side. If so, the sweep would end
  a chat a minute after it opened; the 60-second grace covers only our side.
- The Conversations API's rate limit for this account, against the sweep's
  reads above; a 429 stops the sweep calling that source for the rest of the
  run, and so does a refused key (401, 403).
- Plan: the Conversations API key is assumed available on Suite Professional
  or above; not confirmed against the account's plan.
