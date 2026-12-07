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

## Not verified yet (needs a spike on the real account)

- Whether our integration still receives `conversation:message` after
  `passControl` (standby events), or needs `deliverStandbyEvents`.
- Which Zendesk event marks `waiting` -> `connected`.
- Whether a solved ticket releases control, or only a closed one does.
- How Zendesk authenticates a Conversations API call for the included tier.
