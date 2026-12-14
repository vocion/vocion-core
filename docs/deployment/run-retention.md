# Run retention

Two settings let a deployment stop keeping the full payload of old work in
its own database: decided proposals (`action_run`) and finished mission runs
(`mission_run`). **Both are off unless the deployment sets them.** Unset, blank
or `0` means the job is not even scheduled, and nothing is read or changed.

```bash
VOCION_PROPOSAL_RETENTION_DAYS=90     # decided proposals keep their payload 90 days
VOCION_MISSION_RUN_RETENTION_DAYS=90  # finished runs keep their task output 90 days
```

Each takes a whole number of days, at least 30. Anything else — `9`, `90.5`,
`90 days` — is refused with a message naming the variable and the value: the
job fails with it, and the schedule is not created (the other deployment
schedules still are). The 30-day floor keeps the last month of decisions and
runs whole, so a typo cannot trim the work people are still reading, undoing
or reopening.

## When it runs

A daily durable schedule, `run-retention`, at 03:40 UTC. The executor creates
it on start while either setting is on and removes it once both are off, so it
needs the durable executor running (`VOCION_SCHEDULE_OWNER=1`). One run handles
at most 50 batches of 200 rows per table, oldest first; a first run on an
install with years of history leaves the rest for the next day, and its log
line says so (`moreRemaining: true`). Running it twice changes nothing the
second time: a trimmed row carries a stamp and is never read for trimming
again.

What each run did is logged as `Proposal retention pass` and
`Mission run retention pass`, with counts and the cutoff only.

## Nothing is deleted

Both tables are pointed at from elsewhere without a foreign key: a candidate's
record names the proposal that reviewed it, an ask names the run its answer
started, tool calls and automation runs name the mission run they came from,
and feature spend adds up every run's cost. Deleting rows would leave those
pointing at nothing and change totals people have already read. So every row
stays, and only its bulk goes.

## Decided proposals

A proposal is trimmed once it is `done`, `rejected`, `closed` or `undone`, and
its decision (or, for one the trust ladder ran, its execution) is older than
the period. A `pending` or `failed` proposal is the review queue and is never
touched, however old.

| Kept | Removed |
| --- | --- |
| id, org, action, dedup key, status | the proposer's argument: `rationale`, `evidence`, `suggestedDecisionReason`, `matchedRules`, gate findings (`gates`) |
| who decided and when, executed at, created at | the rewrite history (`revisions`) |
| error (a rejection's reason) and result | the input, except what the action declares it needs (below) |
| confidence, agent, recommendation, auto-approval stamps, labels, scores, reopen records | |

### Why the identity stays

A proposal for a record a person already judged answers `already_decided` and
never reaches the queue again — that is what stops a listing page, read every
day, from putting back everything ever approved or rejected on it. That check
reads only the run's dedup key, status, decider, decision time and result, and
none of those is trimmed. A rejected record does not become proposable again
because it was trimmed.

One more reader needs the input itself. When a source re-reads a page and
words a record a little differently ("Ashby Library [and online]" for "Ashby
Library"), the candidate extractor copies the identity fields from the card
that page filed before, decided or not, so the record keeps its key. An action
declares what of its input survives for that (`Action.keptOnTrim`); a proposed
candidate keeps its object type, title, `dedupOn` and the `dedupOn` fields.
Every other action's input is emptied, because its decided runs are matched on
the dedup key alone.

### What a trimmed proposal can no longer do

An undo of a trimmed `done` run, or a reopen of a trimmed `rejected` one, is
refused with "its details were removed by the retention period": either would
act on an input that is no longer the one a person decided on. Inside the
period both work as before.

The candidate extractor's list of records it already knows (`known`, the
upcoming approved cards it shows the model so a repeat date joins its series)
reads an approved card's date, series wording and series key from the input. A
card approved longer ago than the period, for a record still ahead, keeps only
its identity fields. It stays on that list only when the date field is one of
them, and then without its series wording or key, so a new date of that series
can start a group of its own. The record itself is still never proposed again.
A deployment that files records many months ahead should set the period
longer than that lead time.

Screens that show an old decided card show it without the proposer's argument
and, for most actions, without its payload. The decision ledger
(`decision_alignment`), which the agreement and decided-review reads use, is a
separate table and is not touched.

## Finished mission runs

A run is trimmed once it is `completed`, `failed` or `cancelled` and finished
(its `completed_at`, else its last update) longer ago than the period. A
`planning`, `running`, `paused` or `awaiting_review` run can still continue
and is never touched. A team thread is a mission run whose plan steps are the
posts people wrote, so it is never trimmed either.

| Kept | Removed |
| --- | --- |
| the run row: title, brief, status, team, cost, rating and feedback, times | each task's `output` |
| every plan step: title, owner, status, timings, error | |

The run's last-updated time is left as it was.
