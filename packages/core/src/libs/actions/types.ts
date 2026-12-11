/**
 * Action framework — connector-*writes*, the mutation counterpart to the
 * read-only source connectors.
 *
 * A connector yields documents in (discovery); an **action** changes the
 * outside world (mutation): send an email, update a CRM record, create a task.
 * Actions are narrow and declarative — they declare the authz grant they need,
 * whether they're `external` (so the autonomy gate can require approval), and
 * which source's vault credentials to run with. `ActionService` handles the
 * gating (authz → review queue → execute-on-approval); the action just does
 * the write.
 */

import type { z } from 'zod';

/**
 * WHO TAPPED A CARD (or the app's Talk to a person button), as the app that
 * drew it knows them: an end user of that app, not a member of the workspace.
 * Supplied by the calling app on `run_workspace_card` or `talk_to_a_person`
 * and by nothing else — never by a model, never read from a card's or a
 * written request's input (`libs/actions/cardRunnable.ts` holds the decision).
 *
 * One action also uses this shape for a person who is NOT an end user:
 * `zendesk.create_ticket` builds one for the workspace member testing it from
 * the dashboard (`workspaceMemberTesting`), with id `member:<Vocion user id>`.
 * That one never travels as `ctx.caller`.
 */
export type ActionCaller = {
  /** The caller app's own id for the person. */
  id: string;
  name: string;
  /**
   * The person's address, only when the calling app has a real one. An app
   * that knows a person by name alone (a demo golfer) leaves it out, and an
   * action that would mail them must handle its absence. Never a placeholder.
   */
  email?: string;
};

/**
 * A caller whose address is known: the workspace member who tests a hand-off
 * from the dashboard (`workspaceMemberTesting`). Their Zendesk user is found by that address alone.
 */
export type MemberCaller = ActionCaller & { email: string };

export type ActionContext = {
  orgId: string;
  /** Decrypted credentials for `action.sourceSlug`, resolved from the vault. */
  credentials?: Record<string, unknown>;
  /** `agent:<slug>` / `token:<id>` / user id — for provider audit fields. */
  invokedBy?: string;
  /**
   * The end user whose tap ran this, when `run_workspace_card` or
   * `talk_to_a_person` ran it (`Action.cardRunnable`). Present on `execute`
   * only, and only for a run such a tap started; an action that needs it fails
   * loudly when it is absent rather than guessing a person. Never part of the
   * action's input.
   */
  caller?: ActionCaller;
  /**
   * WHOSE DECISION THIS IS, by the principal proposing it: `agent:<slug>` for
   * an agent's own proposal — even one filed in a person's turn, where
   * `invokedBy` names the person whose thread it was — and the person's id
   * when they asked for it themselves (their tap, or their words read by
   * `saidToDecide`). Present on `precheck` and `underway`. A check that lets a
   * person through and holds an agent to its seat reads this, never
   * `invokedBy` (action 5949, 2026-10-01: a product manager's revert card,
   * filed in a person's turn, passed the pipeline-owner check as the person).
   */
  proposedBy?: string;
  /** The human who decided the run, when it came through the review queue. */
  reviewedBy?: string;
  /**
   * The `action_run` being executed. Present on `execute` only — actions that
   * keep a domain row per run need it to find that row again on approval.
   */
  runId?: number;
  /**
   * The record the approving caller created in its own system, handed over in
   * the same decide call. Lets an action link its domain row to a downstream
   * record without core ever calling that system.
   */
  externalRef?: { system: string; id: string };
  /**
   * Where the proposal was made, when a conversation made it: the thread and
   * the person whose turn it was. Present on `execute` only.
   */
  origin?: { conversationId?: number | null; userId?: string | null; byPerson?: boolean };
  /**
   * What the agent turn proposing this has read (`GateTurn`), when a turn is
   * proposing. Present on `precheck` only: a gate that asks for a source read
   * in this turn (`readThisTurn`) checks it here, at the door.
   */
  turn?: import('@/libs/gates/handoffGate').GateTurn;
  /**
   * When the recommendation's basis was read (`basisFor`), else when it was
   * proposed. Present on `stillHolds` only: a check whose basis could not be
   * read still compares the world against this moment.
   */
  proposedAt?: Date;
  /**
   * What changed that the person was told and proceeded past ("Proceed
   * anyway" on a stale check). Present on `execute` only, and only then. An
   * action that refuses to do something silently (replace a sequence the
   * contact is already in) does it only when this names it, by its `code`.
   */
  proceededPast?: StaleFinding;
  /**
   * The run executes on a person's own word: they asked for it themselves
   * (their tap, their words in chat, their token), not through a review card
   * and not on an agent's, the ladder's or a clock's decision. Present on
   * `execute` only. A condition an action would hold an agent's run for is
   * advice here: the run goes ahead and says what it found in one line
   * (`result.advice`), because the person's word runs.
   */
  onPersonsWord?: boolean;
  /**
   * The card is being drawn for its one decision screen
   * (`services/inbox/pendingAction.ts`), not for a page of the queue: a
   * presenter may read the slower evidence a person decides on there (a
   * reply's whole thread). Present on `reviewCard` only.
   */
  detail?: boolean;
  /**
   * The person the card is drawn for, on its decision screen: evidence read
   * from a source (a mailbox) is read through their grants, and a source they
   * may not read contributes nothing. Present on `reviewCard` with `detail`.
   */
  viewerId?: string;
};

/**
 * WHAT CHANGED SINCE A RECOMMENDATION WAS PROPOSED, in one plain sentence.
 * The answer of an action's `stillHolds` when the world moved under it: the
 * other side wrote again, the contact is already in a sequence, a field it
 * would overwrite was changed by someone else.
 */
export type StaleFinding = {
  /** One sentence a person reads: "Dana Reyes wrote again on Oct 30". */
  line: string;
  /** Where to see it, in one move. */
  href?: string;
  /** Each value that moved, old to new, when there are values to show. */
  changed?: Array<{ label: string; from?: string; to?: string }>;
  /**
   * The recommendation is still owed or still a person's call, so the review
   * sweep marks it stale rather than closing it: a reply whose thread moved
   * is redrafted by its agent's next pass, and an enrollment over a sequence
   * the contact is already in is a person's to replace or decline. Absent, a
   * stale item is closed by the sweep with this line as the reason.
   */
  keepOpen?: boolean;
  /**
   * The action's own name for what it found, opaque to core. Read back off
   * `ActionContext.proceededPast` by the action's `execute`, never by core.
   */
  code?: string;
};

/**
 * The structured review card — the ONE definition of how a pending proposal
 * of this action reads, on every surface that renders it (the review queue
 * and any domain console deciding the same run). Fields render as labeled
 * rows; `summary` is the work in plain language; `nextAction` says what
 * approving does. Actions without one fall back to the generic card.
 *
 * v2 widens the card into a template any object type reuses: a subject block,
 * provenance rows, a recommendation, a typed content zone (renderer per
 * `ReviewContent.kind`), deep links, and per-object verbs. Every v2 field is
 * optional so v1 cards render unchanged. Confidence and the lane status are
 * NOT here on purpose: the card shell renders them from the run itself
 * (`action_run.proposal.confidence` + `action_run.status`), so no object type
 * can omit them.
 */
export type ReviewCard = {
  /** Plain-language "what am I approving", e.g. `Discovery call detected: Acme <> Metacto intro`. */
  title: string;
  /** System badge, e.g. `Discovery` / `Gmail`. */
  system?: string;
  /**
   * The thing this decision is ABOUT, named for a human. Set it when the
   * record has a name of its own and the generated "<action> — <subject>"
   * title would put an internal identifier where the page's name belongs
   * (`docs/specs/discovery-ledger-v2.md`): the H1 becomes `title`, the line
   * under it `subtitle`, and the middle breadcrumb `section`.
   */
  object?: { title: string; subtitle?: string; section?: string };
  /**
   * What the proposal's confidence is IN, for the meter beside it —
   * "Not discovery", "Enrollment fit". Defaults to "Recommendation"; a score
   * is never drawn without one.
   */
  confidenceSubject?: string;
  /**
   * ONE plain sentence saying what approving does, for the decision header
   * the shell draws above the tabs — "Register stampsend.com in Route 53 for
   * the Stamp rename." Setting it is what opts a card into that header: the
   * sentence, the `badges` beside it, and the recommendation said once as an
   * inline line under them, so Run details need not repeat who recommended
   * it, how sure they were, or what they suggest. Chris, 2026-09-20, on the
   * first hand-off read from a phone: simpler and clearer.
   */
  headline?: string;
  /**
   * The facts a person checks before reading further, as short chips beside
   * the headline: the system, whether it can be undone, what it costs, which
   * account it touches. `warn` is for the one that should stop a thumb —
   * Irreversible. Rendered only with a `headline`.
   */
  badges?: Array<{ label: string; tone?: 'default' | 'warn' }>;
  /**
   * Set by the hand-off presenter (`libs/actions/manual.ts`): the run is
   * approved here and DONE elsewhere, by a person. The shell reads it to draw
   * the lifecycle — Approve → a person runs the steps → Mark done — and to say
   * who runs it; the verbs and the states themselves come from the run.
   */
  handoff?: { reversible: boolean };
  /** Who/what the item is about, e.g. the lead: name / role / company, deep-linked. */
  subject?: { name: string; role?: string; company?: string; href?: string };
  /** Where the item came from: source, campaign, MQL date. Labeled, no links. */
  /**
   * Header facts. `handle: true` marks a value that is an internal id the
   * presenter could not name (a campaign id): the shell does not show it.
   */
  provenance?: Array<{ label: string; value: string; handle?: boolean }>;
  /** The recommended action, front and center. `ref` names the thing approving acts on (e.g. the existing sequence it enrolls into). */
  recommendation?: { headline: string; detail?: string; ref?: string };
  /**
   * What the recommendation IS, as the meta row's label over it — "Sequence to
   * enroll", "Record to update". Defaults to "Recommended action", so a
   * presenter that says nothing still reads.
   */
  recommendationLabel?: string;
  /** Heading over the content zone, e.g. `Outreach · 3 sends` / `9 days`. */
  contentHeading?: { label: string; meta?: string };
  /** Typed payload the reviewer decides ON — rendered by the registered renderer for each item's `kind`. */
  content?: ReviewContent[];
  /** Labeled rows, in display order. `href` deep-links into the source system. */
  fields: Array<{ label: string; value: string; href?: string }>;
  /** Evidence links, e.g. `View Research` into the domain console. */
  links?: Array<{ label: string; href: string }>;
  /** Per-object verb labels, e.g. approve `Enroll`, reject `Decline`. */
  verbs?: { approve?: string; reject?: string };
  /** Summary of the work behind the proposal. */
  summary?: string;
  /** Recommended next action — what approving does. */
  nextAction?: string;
  /**
   * THE MESSAGE THIS CARD SENDS, when what approving does is put words in
   * front of someone: an email, a reply draft, a Slack post, a CRM note. The
   * shell then draws the one outbound artifact (`features/review/
   * OutboundMessageArtifact.tsx`) — who it goes to, the thread it answers,
   * the copy, the signature, and a short Why — instead of a tab per item.
   * The body itself is still the content item `contentId` names, so editing,
   * regenerating and the history work as they do for every card.
   */
  outbound?: OutboundMessage;
  /**
   * A MULTI-TOUCH SEQUENCE this card queues: which one, for whom, sent from
   * which inbox. The shell draws its content items as a step timeline under
   * these enrolment details. Never set beside `outbound`: a reply is one
   * message in a thread, a sequence is several to someone not in one.
   */
  sequence?: SequenceEnrolment;
  /**
   * Whether the card offers Regenerate. Stamped by the SERVER from the
   * action's declared `regenerate` capability at card-build time — never set
   * by a presenter, so no object type can claim a capability its action does
   * not implement.
   */
  canRegenerate?: boolean;
};

/**
 * One outbound message, as the review card shows it. The words are channel-
 * neutral so an email, a chat post and a CRM note share one artifact; a
 * presenter fills in only what its channel has.
 */
export type OutboundMessage = {
  /** `email` has a subject, Cc and a signature; `chat` and `note` have neither. */
  channel: 'email' | 'chat' | 'note';
  /** What approving does: write a draft the person sends, or deliver it now. */
  mode: 'draft' | 'send';
  /** The system it lands in: "Gmail", "Slack", "HubSpot". */
  system: string;
  /** Recipients — addresses (`Name <address>` is fine), a channel, a record. */
  to: string[];
  cc?: string[];
  /** Who it goes out as, when known. */
  from?: string;
  /** Whether To and Cc take the reviewer's edits (`ReviewContentEdit.to` / `cc`). */
  recipientsEditable?: boolean;
  /** The content item that carries the subject and body. */
  contentId: string;
  /** The sender's signature, appended on approval, when known. */
  signature?: string;
  /** The conversation this answers, when it answers one. */
  thread?: {
    subject?: string;
    /** Opens the thread in its own system. */
    href?: string;
    /**
     * The messages as lines, oldest first: the last 1–3 synced snippets, or on
     * the decision screen every message but `latest`, each one line.
     */
    messages: Array<{ from: string; at: string; snippet: string }>;
    /** The other side's latest message, whole, when the thread was read (the decision screen). */
    latest?: { from: string; at: string | null; body: string };
  };
  /**
   * The files that go with the message, each one the approver can open before
   * deciding. One that cannot go carries `problem`, said on the card.
   */
  attachments?: OutboundAttachment[];
  /**
   * The approver picks at approval time whether it is sent or written as a
   * draft, whatever `mode` the proposal named (`mode` is then only the
   * proposal's suggestion). The choice rides the approval as a content edit
   * (`ReviewContentEdit.mode`), mapped back by the action.
   */
  modeChoice?: boolean;
  /** What the receipt says once it lands: "Draft created", "Sent", "Posted". */
  doneLabel: string;
  /** The link on the receipt: "Open in Gmail". The URL comes from the run's result (`result.link`). */
  openLabel?: string;
};

/** One file an outbound message carries, as its review card shows it. */
export type OutboundAttachment = {
  /** The artifact that goes; opens in the preview panel. */
  artifactId: number;
  title: string;
  /** What it goes as: "PDF · 2 pages", "43 KB". */
  meta?: string;
  /** The artifact's page, for a link out. */
  href: string;
  /** Why it cannot go, when it cannot. */
  problem?: string;
};

/** A HubSpot (or any) sequence enrolment, as the sequence card shows it. */
export type SequenceEnrolment = {
  /** The existing sequence. */
  name: string;
  /** The contact enrolled. */
  contact: string;
  /** The inbox the steps go out from. */
  sender: string;
  /** The system it is queued in: "HubSpot". */
  system: string;
};

/**
 * A typed content item on a review card. Kinds register renderers the way
 * actions register presenters (`features/review/contentKinds.tsx`); adding a
 * kind never touches the card shell. `email` reviews inline and is editable
 * (edit-then-approve, mapped back via `Action.applyContentEdits`); `document`
 * renders as summary + preview + open-side-by-side with a version stamp so
 * nobody decides on a stale render.
 */
export type ReviewContent
  = | {
    kind: 'email';
    /** Stable id the shell reports edits against, e.g. `send-1`. */
    id: string;
    /** e.g. `Day 0`, numbered by position. */
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    subject?: string;
    body: string;
  }
  | {
    kind: 'document';
    id: string;
    /** e.g. `Proposal v3 · 12 pages`. */
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    href: string;
    format?: 'pdf';
    version?: string;
    summary?: string;
    /** Inline preview; `href` opens side-by-side. */
    previewHref?: string;
  }
  | {
    kind: 'image';
    id: string;
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    /** Image URL — in-app (`/api/v1/s3/object?…`) or absolute. */
    url: string;
    caption?: string;
    /** Short finding lines rendered under the image. */
    findings?: string[];
  }
  | {
    /**
     * A recording the reviewer watches before deciding — the feature demo
     * recorded from the branch before merge (backlog 058), so the approval is
     * of something seen working, not of a verdict's word. Vocion's own
     * player, first frame until pressed.
     */
    kind: 'video';
    id: string;
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    /** The recording, served by Vocion (`/api/media/…`). */
    url: string;
    /** `video/mp4` or `video/webm`. */
    contentType?: string;
    caption?: string;
    /** The second the preview frame is taken at, when the recording has a script. */
    posterAt?: number;
  }
  | {
    /**
     * A message a person will read where it is posted — a Slack post, a
     * channel notice. Editable (edit-then-approve), like `email`, because
     * the words are copy a reviewer vouches for; unlike `email` it has no
     * subject line and renders as the plain text the channel will show.
     */
    kind: 'message';
    id: string;
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    body: string;
  }
  | {
    /**
     * A block of text the reviewer reads as written — a recipe of commands,
     * a release note, a config excerpt. Read-only: nothing here is copy a
     * person vouches for line by line, so it never joins the walk.
     */
    kind: 'text';
    id: string;
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    body: string;
    /** Render in a monospace block with whitespace kept — commands, YAML, a diff. */
    preformatted?: boolean;
    /**
     * The body as the page will read, rendered on the server from markdown by the escaping
     * renderer (`services/reports/markdownToEmailHtml.ts`: every character of the source is
     * escaped, links are http(s) only), for a draft about to be published. Drawn in place of
     * `body` when present.
     */
    html?: string;
  }
  | {
    /**
     * Numbered steps a person performs — the structured recipe of a hand-off.
     * Each step says what to do in words; the command, when there is one, sits
     * in its own monospace block with a copy button, and a link opens where
     * the step happens. Read-only, like `text`: it never joins the walk.
     */
    kind: 'steps';
    id: string;
    label: string;
    /** What the item's tab is called, when `label` is not what a tab should read. */
    tabLabel?: string;
    steps: Array<{ say: string; run?: string; url?: string }>;
  };

/**
 * What a regenerate pass is scoped to.
 *
 * `contentId` is the id of the single `ReviewContent` item the reviewer typed
 * their instruction beside (`send-3`). Absent on a card with one body, which
 * is every non-sequence action.
 */
export type RegenerateOptions = {
  contentId?: string;
};

/**
 * One reviewer edit to a content item, keyed by the item's `id`. `to` and
 * `cc` are an outbound message's recipients, comma-separated, for a card
 * whose `outbound.recipientsEditable` says they take edits; `mode` is the
 * approver's send-or-draft choice on a card whose `outbound.modeChoice` is set.
 */
export type ReviewContentEdit = {
  id: string;
  subject?: string;
  body?: string;
  to?: string;
  cc?: string;
  /** On a card whose `outbound.modeChoice` is set: what the approver chose — send it, or write a draft. */
  mode?: 'draft' | 'send';
};

/**
 * The kinds of failure a person can do something about. `not_authorized`: the
 * outside app refused the workspace's sign-in to it (a revoked or expired
 * token, a missing permission), so trying again fails the same way until the
 * connection is fixed. `unavailable`: the app could not be reached or was
 * busy, which usually passes.
 */
export type ActionFailureKind = 'not_authorized' | 'unavailable';

export type Action<S extends z.ZodType = z.ZodType> = {
  /** Stable id, e.g. `gmail.send`. */
  id: string;
  /**
   * Ids this action used to be registered under, still accepted by
   * `getAction` and by a trust rule or a grant that names one of them. An
   * action renamed from its vendor's name to its family's (`github.open_pull`
   * → `repo.open_pull`) keeps the runs, rules and ledgers written under the
   * old id; a new run is always recorded under `id`.
   */
  aliases?: readonly string[];
  name: string;
  description: string;
  /** Native connector kinds this action can execute against; MCP uses its own declared actions. */
  sourceKinds?: readonly string[];
  /**
   * The systems this action is the step that needs connected (`github` for a
   * page published as a pull request). A connect card for one of them is in
   * order when this action could not run for want of it; a system a plugin
   * names `publishOnly` is asked for at no other step
   * (`services/connect/connectAskGate.ts`). Unlike `sourceKinds`, it never
   * hides the action.
   */
  connects?: readonly string[];
  /** Validates the action input at propose-time. */
  inputSchema: S;
  /**
   * THIS ACTION CAN BE RUN BY AN END USER'S TAP ON A CARD, over MCP
   * (`ask_workspace` returns the card, `run_workspace_card` runs it).
   *
   * Opting in is the whole contract, and it is one field on the existing
   * registry entry rather than a second registry:
   *   - the card an agent writes for it is returned to the calling app (only
   *     cards for a `cardRunnable` action are; every other card keeps going to
   *     Review);
   *   - the call supplies `{ id, name }` and, when the app has one, `email` for the person, `callerSchema`
   *     checks it (tighten it here: an action that mails the person can demand
   *     a real address), and the action reads it as `ctx.caller` in `execute`,
   *     the ONE channel it arrives on (`ctx.origin` does not repeat it). The
   *     identity is never part of the action's `inputSchema`, so the model that
   *     writes the card cannot see the field in the input hints and cannot
   *     forge it;
   *   - a workspace turns it off for its end users by putting the action
   *     below `execute-with-approval` on its autonomy ladder (`trust.yaml`
   *     `rung: observe`): the card is not shown and a tap does not run.
   *
   * A TAP IS NOT A WORKSPACE PERSON'S APPROVAL, unless the action sets `tapIsApproval`
   * (below). The card's input was written
   * by an agent that may have read untrusted text, and the end user is not a
   * workspace member, so the tap is proposed as the card's agent proposing it
   * (`origin.byPerson: false`), and the declared gates, holds and the autonomy
   * ladder apply as they do to any agent's proposal. At the
   * `execute-with-approval` rung (the default for a kind, with or without a `trust.yaml` row)
   * the run WAITS in Review for a workspace person and the tap returns
   * `pending` without calling `execute`. A tap runs the action at once only
   * where the ladder lets an agent's proposal run on its own: a rung that
   * automates (`execute-within-bounds` or `autonomous`) with the agent's
   * confidence in the card at or above the rung's floor, or a kind the ladder
   * says nothing about that is undoable and low-risk, with the agent's confidence
   * at or above the default bar (`DEFAULT_AUTO_ACCEPT_CONFIDENCE`, or the kind's own bar) (the
   * platform's done-for-you default). A declared gate's hold, or a card the agent gave no
   * confidence for, keeps it waiting at any rung. `execute` therefore runs
   * either at once on the tap or later when a person approves, and in both
   * cases `ctx.caller` is the end user who tapped.
   *
   * ONE CARD, ONE RUN. `run_workspace_card` proposes under a key built from
   * the conversation and the card id (`CARD_DEDUP_PREFIX`), so a second tap or
   * an app's retry never starts a second run. A tap on a card whose earlier
   * run is `done`, `rejected`, `undone`, `executing` or `awaiting_execution`
   * gets that run back unchanged (`outcome: already_decided`). A tap while the
   * run is `pending`, or after it `failed`, refreshes that same run in place
   * and it is `pending` for a person again (`outcome: refreshed`): a workspace
   * person decides it in Review. The one exception is TRY AGAIN
   * (`retryableFailure` below): after a failure the action calls safe to
   * repeat, the next tap is judged by the autonomy ladder again and can run
   * the same run at once, up to `MAX_AUTOMATIC_ATTEMPTS` failures. The
   * action need not dedupe for that, but still says in its docstring what its
   * `execute` does when a person approves a run that failed before.
   *
   * CANNOT BE COMBINED WITH `ownsDedupKey`: the action's own key would win over
   * the card's key and its refresh path could execute, so "one card, one run"
   * would not hold. An action that sets both is treated as not card-runnable
   * (`cardRunnableOf` in `cardRunnable.ts`): its cards are not handed to the
   * app, they are filed to Review as the agent's own proposals, and they carry
   * no end-user marker, so a tap on one is `CARD_NOT_FOUND`. (`CARD_NOT_RUNNABLE`
   * is only for a card stored while the action was card-runnable whose action
   * has since been removed or changed.)
   *
   * WHAT LEAVES THE WORKSPACE: a tap answers an outside app, so three things
   * the action writes reach that app's end user word for word: what `execute`
   * returns (`result`), the `line` from `underway`, and a `precheck` refusal's
   * reason (as `VALIDATION_FAILED: <reason>`). Keep all three end-user safe:
   * no internal ids, links into the workspace, other people's data or error
   * text from a downstream system. The action's thrown errors do not leave: a
   * failed run answers fixed text.
   */
  cardRunnable?: {
    callerSchema: z.ZodType<ActionCaller>;
    /**
     * The end user's own tap IS the approval, so the run executes at once
     * instead of waiting in Review (`proposeEndUserRun`). For an action whose
     * whole point is the person asking for it ("Create a ticket", "Talk to a
     * person"): a workspace member approving it afterwards adds nothing but a
     * delay the end user sits through. It skips only the autonomy ladder's wait
     * and the missing-confidence hold. The workspace can still turn the action
     * off (a rung below `execute-with-approval`), and a declared gate's hold
     * still keeps it waiting, because that guards what an agent wrote from
     * untrusted text, which a tap does not change. Only a new run runs on the
     * tap: a run already waiting (held by a gate, or after a failure the action
     * does not call safe to repeat) stays waiting for a person; Try again after
     * a failure that is safe to repeat still runs, within its attempts.
     * Ignored for an action on the never-auto list (`libs/actions/neverAuto.ts`).
     * Leave it off for an action that does something the end user never saw spelled out.
     */
    tapIsApproval?: true;
    /**
     * The action runs only for the end user who tapped it: it reads
     * `ctx.caller` and has nothing to do without one (`third_party_live_chat.start` opens
     * a chat FOR that person). A proposal with no tap behind it (an agent's
     * card in the web app or Slack, `propose_action`, a mission) is refused
     * before anything is filed (`proposeAction`), because a member approving
     * it in Review could only watch it fail. And a tap runs it at once or not
     * at all: a tap that is not the approval (`tapIsApproval`), a gate that
     * holds the run, a paused workspace, or an earlier failure that is not safe
     * to repeat refuses the tap (`RUNS_ONLY_ON_TAP`) and keeps nothing, and a
     * later decision (Review, an ask, a decision clock) never runs it, since by
     * then the end user it acts for has gone.
     */
    tapOnly?: true;
    /**
     * What a model writing this action's input from a conversation, with no
     * card (`talk_to_a_person`), must know about this workspace that the input
     * schema cannot say, such as the names a field has to be one of. Read per
     * workspace at the tap; null when there is nothing to add.
     */
    inputGuide?: (orgId: string) => Promise<string | null>;
  };
  /**
   * Whether a failed run's stored error (`action_run.error`, the message
   * `execute` threw) is one that is safe to run again at once with the same
   * input: nothing was written, or the action makes a repeat land on the same
   * record (an idempotency key, a lookup before the create). Leave it out
   * unless that is true of the failure it names.
   *
   * What it changes: an agent's proposal that refreshes a failed run of this
   * action (a card tapped again, `run_workspace_card`) is judged by the
   * autonomy ladder again, as the first proposal was, so it can run now
   * instead of always waiting for a person in Review, up to
   * `MAX_AUTOMATIC_ATTEMPTS` failures (`mayTryAgainAutomatically`). Every
   * other failed run still goes back to Review. A card's answer also tells the
   * app it may offer Try again (`retryable` on `run_workspace_card`).
   *
   * Not `failureRecovery()`, which says whether a person may edit and approve
   * a failed run again: this says whether it may repeat with nobody looking.
   */
  retryableFailure?: (error: string) => boolean;
  /**
   * What kind of failure a failed run's stored error (`action_run.error`) is,
   * when it is one a person can act on. The action reads its own errors, so
   * core never has to know an outside app's wording.
   *
   * What it changes: the agent that hears a failed run is told the kind, never
   * the error's own text on a card's path, so it can say "the connection is
   * not authorized, an admin has to reconnect it" instead of "it failed"
   * (`failureKindOf`, `decisionForModel`). Leave it out, or answer null, for a
   * failure that is neither.
   */
  failureKind?: (error: string) => ActionFailureKind | null;
  /** authz action grant required to run it, e.g. `send_email`. */
  grant: string;
  /** Touches the outside world → the autonomy gate can require approval. */
  external: boolean;
  /**
   * Every run an agent proposes waits for a person, at any autonomy and even
   * for internal work. A person invoking it themselves (a tap, their own
   * token) is that approval and runs. For a kind whose run costs something
   * Undo cannot give back, such as `source.connect`, whose save starts
   * reading a vendor's data at once, and for anything that moves money,
   * changes books or ad spend, or reaches people outside.
   *
   * A person decides, always: the trust ladder never runs it at any rung,
   * trust rule or confidence, a decision clock never applies its default,
   * "Always allow" is never offered, and execution refuses a run a machine
   * approved (`libs/actions/neverAuto.ts`, `ActionService.executeAction`).
   */
  approvalRequired?: boolean;
  /** Chat intent cannot substitute for an explicit human Review decision. */
  requiresReviewDecision?: boolean;
  /**
   * This kind changes what the SYSTEM knows about how to work — a rule it
   * adopts from a correction, a standing preference it files — rather than
   * the outside world or a customer's record.
   *
   * Declaring it puts the kind on the workspace's learning dial
   * (`defaults.learningEagerness`, `libs/actions/eagerness.ts`): its default
   * bar comes from how eager this workspace is to improve itself, instead of
   * the platform's flat 0.8. A named threshold on a trust rule still wins.
   *
   * The class, not a special case: anything reversible whose only effect is
   * on the system's own knowledge belongs here, and the next such noun costs
   * this one line.
   */
  selfImproving?: boolean;
  /** Which source's vault credentials this action needs (e.g. `gmail`). */
  sourceSlug?: string;
  /**
   * Which source's vault credentials THIS input needs, for an action that
   * serves any source rather than one — `rest.request` names its source in
   * the input, and there may be several REST sources in a workspace. Read
   * wherever `sourceSlug` is (the run row, execute, undo) and wins over it
   * when it returns a slug; `undefined` falls back to `sourceSlug`.
   * `sourceSlugOf` (`libs/actions/sourceSlug.ts`) is the one reader.
   */
  sourceSlugFor?: (input: z.infer<S>) => string | undefined;
  /**
   * A HAND-OFF: the execution is performed by a person or an external system
   * after approval, never in this process. Approving one does not call
   * `execute`; the run moves to `awaiting_execution` and stays on the queue
   * until whoever did the work marks it done (`ActionService.completeAction`)
   * or says it could not be done (a rejection). The trail — recommendation,
   * decision, execution — lands on the same `action_run` every other kind
   * writes, so a merge a person performed reads back beside a CRM update an
   * agent performed.
   *
   * `reversible` is what "can be put back" means for a kind with no `undo`
   * to declare: a pushed branch is deleted with one command, a deploy is
   * not. It informs the ladder's default the way `undo` does for in-process
   * kinds; it does not put an Undo button on the run.
   *
   * Build one with `libs/actions/manual.ts`, which owns the shared input
   * shape (title, headline, summary, steps or recipe, cost, target, sources,
   * evidence, externalRef) and the card.
   */
  manual?: { reversible?: boolean };
  /**
   * A HARD STOP THE RECORD DECLARES (Chris, 2026-10-05, on Slate: "a HARD STOP waiting for human
   * approval before anything goes to main or production"). The reason this input waits for a
   * person whatever the trust rules say, or null. Read before every rung of the ladder; a hold that
   * cannot be read holds. A person's own word still runs: this stops only what an agent proposes.
   */
  holdForPerson?: (ctx: { orgId: string }, input: Record<string, unknown>) => Promise<string | null>;
  /**
   * The id the trust ladder keys on for THIS input, when one action id serves
   * several ledgers. An update is one action with an `objectType`, and
   * updating an incident is not the decision updating an invoice is — so the
   * rule, the risk tier and the evidence live under
   * `objects.update_meta.<objectType>` while the proposal still names
   * `objects.update_meta`. Absent, the action id is the key. Must return a
   * stable string for the same input; `libs/actions/policyKey.ts` applies it.
   */
  policyKeyFor?: (input: z.infer<S>) => string;
  /**
   * Every key `policyKeyFor` can return, for an action whose keys are a fixed
   * list (`org.change` → `org.change.hire_agent`, `org.change.retire_agent` …).
   * A grants deny entry may name one, and workspace apply accepts only the
   * keys listed here (`libs/actions/denyList.ts`). Leave it out when the key
   * depends on workspace data, such as a source slug or a type slug.
   */
  policyKeys?: readonly string[];
  /**
   * Other registered actions this one runs inside its own `execute` or
   * `undo`, keyed by the run's policy key (`policyKeyForRun`; an action with
   * no derived keys uses its own id): `org.change` runs `team.hire_agent` for
   * `org.change.hire_agent`. The grants deny check covers them before this
   * action runs or is undone, so denying the inner action blocks the outer one
   * too, and workspace:check lists the outer key as blocked
   * (`libs/actions/denyList.ts`). An action that calls another action's
   * `execute` or `undo` must list it here; the guard test
   * `actionExecuteGuard.test.ts` keeps that list short.
   */
  innerActionIds?: Readonly<Record<string, readonly string[]>>;
  /**
   * Whether a rule on THIS action's bare id governs a derived key that has
   * no rule of its own. Opt-in, because the two families want opposite
   * defaults: a reply wants one rule ("a reply is a person's") to cover
   * every kind until a kind earns its own, while `objects.update_meta`
   * wants each object type's ledger to stand alone, so a bare rule binds to
   * nothing there (2026-09-24).
   */
  parentRuleGoverns?: boolean;
  /**
   * Canonical dedup key derived from the input. Applied when the proposer
   * passes none, so structurally-identical proposals collapse into one PENDING
   * queue item however the proposal was made (job, agent tool, API).
   *
   * Return `undefined` when THIS input carries nothing that identifies it —
   * every such proposal then stands as its own queue item. Never return a
   * constant for that case: a shared key would collapse unrelated proposals
   * into one, and the reviewer would only ever see the last one to arrive.
   */
  dedupKeyFor?: (input: z.infer<S>) => string | undefined;
  /**
   * THE RECORDS THIS ACTION IS ABOUT, as record keys: `gmail-thread:<id>`
   * for a mail thread, `deals:<id>` / `contacts:<id>` / `companies:<id>` for
   * a CRM record (the mirror's own external ids). Review lists the other open
   * decisions about the same records beside this one
   * (`services/inbox/relatedItems`), matched on these keys exactly. Only the
   * record the action changes or answers: never a sequence, a sender, a
   * channel or a project it merely names. Absent, nothing is related.
   */
  subjectRefs?: (input: z.infer<S>) => string[];
  /**
   * How many records approving this changes, when it changes more than one
   * (a bulk decline: its refs). The turn that reports the approval reads it,
   * so Auto never answers "approve" on a hundred records at Quick
   * (`agents/effort.ts` `answerFloor`).
   */
  recordCount?: (input: z.infer<S>) => number;
  /**
   * `dedupKeyFor` names the ONE thing this action is about, so it wins over a
   * key the caller passed — a chat card's own `card:` key included. Without
   * it a card proposes under its label's hash, and two cards for the same
   * record are two runs: one record got three runs of the same action in 35
   * seconds (one from its intake, two from an agent's cards), two of which
   * executed. With it, a second proposal for the same record
   * refreshes the open run instead, and that refreshed run is judged by the
   * trust ladder as the new proposal would have been.
   */
  ownsDedupKey?: boolean;
  /**
   * Input fields only core's own steps may set (`proposeAction({ internal:
   * true })`) — a trigger that picks a different trust key, a counter that
   * says a run was automatic. Stripped from every other proposal, so a model
   * writing a card cannot claim to be the factory's automatic start (the
   * PM's card for #224 carried `trigger: "request"`, which moved it onto the
   * intake's trust key and out of the dedup key the intake's card used).
   */
  internalInput?: readonly string[];
  /**
   * Collapse a repeat proposal into an already-DECIDED run as well as a
   * pending one. Off unless the action sets it, because for most actions the
   * dedup key names a target rather than a one-off record: `gmail.send` keys
   * on the recipient, so blocking decided runs there would bar that address
   * for good after a single send.
   *
   * Set it on actions where the key names a specific record a person judged
   * once — an extracted candidate, a detected event. Those are re-extracted
   * every time their page is read, and without this each pass hands the
   * moderator back everything they already approved or rejected.
   *
   * `statuses` are the decided statuses that block a fresh card (default
   * `done` and `rejected`; an action that wants a rejection re-proposable
   * sets `['done']`). `reproposeAfterDays` lets a decision go stale, so the
   * same record may be offered again once the decision is that old; omit it
   * and a decision stands for good.
   *
   * What happens when a record comes back CHANGED depends on which fields
   * changed, and it is worth knowing before turning this on:
   *
   * - An identity field changed (whatever `dedupKeyFor` reads — for a
   *   candidate, its `dedupOn` fields). That is a different key, so it is a
   *   different record: a new card. An event moved to another night reads as
   *   new, which is the intent.
   * - Any other field changed, card still pending: the pending row is
   *   refreshed in place and `onProposed` runs again, so the reviewer decides
   *   on the new payload. One card, no duplicate.
   * - Any other field changed, record already decided: the proposal is
   *   blocked and **the change is dropped**. A price that moved on an event
   *   someone already approved does not reach them, and no row records that
   *   it was seen. That is the deliberate trade for a queue that does not
   *   refill; an action that needs those late edits should either narrow
   *   `statuses`, set `reproposeAfterDays`, or handle the update itself
   *   rather than through the review queue.
   *
   * This is a source constant on the action, the same for every org — there
   * is no workspace YAML or per-tenant override behind it. Changing it for
   * one client means changing it here, for all of them.
   */
  dedupAgainstDecided?: {
    statuses?: Array<'done' | 'failed' | 'rejected'>;
    reproposeAfterDays?: number;
    /**
     * Whether THIS input's key identifies one record well enough to answer
     * for it. Return false and the decided-run block is skipped: the record
     * still reaches a human, the way it did before this option existed.
     *
     * For a candidate, the key is built even when the extractor found
     * nothing for a `dedupOn` field — the missing value leaves an empty
     * slot, so two different records can carry one key. Blocking on a
     * decision then answers for a record nobody ever saw. Omit this and
     * every key is trusted.
     */
    keyIsTrustworthy?: (input: z.infer<S>) => boolean;
    /**
     * Whether the decided run's decision still answers for this key. A
     * decision is about the record it produced; once that record is
     * superseded, a new filing under the same key is a new record (#201,
     * 2026-09-29: the replacement for stale plan #215 was refused because
     * plan #215 had been approved the day before).
     */
    decisionStillStands?: (orgId: string, decidedResult: Record<string, unknown> | null) => Promise<boolean>;
  };
  /**
   * Last check before anything is written, once the caller is known to be
   * allowed. For conditions the input schema cannot see because they depend
   * on tenant state — an object type the org never defined, a source with no
   * credentials. Return a plain-language reason to refuse the proposal, or
   * nothing to let it through.
   *
   * For a card-runnable action, `judgeCard` (`services/chat/workspaceCards.ts`)
   * also asks it when an agent puts the card up, with `{ orgId }` alone (no
   * tap yet, so no caller and no turn), and drops the card on a refusal or a
   * throw. A card-runnable action's precheck that needs more than the
   * workspace must let that call through, or its card never shows.
   *
   * Refusing here leaves no queue item behind. That matters: an action whose
   * `onProposed` quietly gives up still reports success to its caller, and an
   * agent told "queued for approval" will say so to a person, having stored
   * nothing.
   */
  precheck?: (ctx: ActionContext, input: z.infer<S>) => Promise<string | void>;
  /**
   * IS WHAT WAS ASKED FOR ALREADY HAPPENING? (2026-09-30, conversation 394:
   * "Finish the plan and build" came back "Proposal refused: already
   * building", and the agent told the person the build "did not go out"
   * while it was queued.) When it returns a line, the proposal is not a
   * refusal: it answers `already_underway` with that line and the run's
   * link, and nothing new starts. Checked before `precheck`.
   */
  underway?: (ctx: ActionContext, input: z.infer<S>) => Promise<{ line: string; href?: string | null } | null>;
  /**
   * WHAT THIS RECOMMENDATION ASSUMED ABOUT THE WORLD, read when it is
   * proposed: the thread's latest message, the contact's lifecycle stage, the
   * current values of the fields an update would write. Stored on the run's
   * proposal as `basis` (with `basisAt`) and refreshed when the run is
   * re-proposed. A failing read never blocks a proposal: the run is stored
   * with no basis, and `stillHolds` compares against when it was proposed.
   * Declare it together with `stillHolds`.
   */
  basisFor?: (ctx: ActionContext, input: z.infer<S>) => Promise<Record<string, unknown> | null>;
  /**
   * DOES THIS RECOMMENDATION STILL MAKE SENSE? Asked of a waiting run at
   * approval, when a person opens it, and by the review sweep
   * (`services/proposals/staleness.ts`). Null when it still holds; else one
   * plain sentence saying what changed since `basis` was read. A check that
   * cannot reach its system returns null (or throws, which core reads as
   * null) so one dead API never freezes the queue. A person told what changed
   * may proceed anyway; an agent's approval does not, and the run goes back
   * to Review with the line.
   */
  stillHolds?: (ctx: ActionContext, input: z.infer<S>, basis: Record<string, unknown> | null) => Promise<StaleFinding | null>;
  /**
   * Fields a refinement requires that the shape marks optional — so the
   * input hints a model reads (`actionInputHints`) can mark them required.
   * `objects.propose_candidate` requires `dedupOn` this way (2026-09-25:
   * the last refusal standing on walk 17).
   */
  inputRequired?: readonly string[];
  /**
   * Called once per created action_run, right after the row exists (pending or
   * about to execute). For back-linking the run onto the domain record it
   * reviews (e.g. discovery_candidate.reviewActionRunId). Must be idempotent.
   */
  onProposed?: (ctx: ActionContext, input: z.infer<S>, runId: number) => Promise<void>;
  /**
   * What an open run stores when it is proposed again with the same dedup key.
   * Absent, the new input and proposal replace the stored ones whole. For an
   * action whose re-proposals can come from a less complete source than the
   * one that wrote the run. The regeneration stamps and the decision fields
   * are cleared either way, so a run whose hook kept its payload still reads
   * as refreshed.
   * @param previous - The open run's stored input and proposal.
   * @param previous.input - The stored input, as read back from the row.
   * @param previous.proposal - The stored proposal, or null.
   * @param next - The new proposal: its parsed input and its proposal in stored shape.
   * @param next.input - The parsed input.
   * @param next.proposal - The proposal as it would be stored, or null.
   */
  refresh?: (
    previous: { input: Record<string, unknown>; proposal: Record<string, unknown> | null },
    next: { input: z.infer<S>; proposal: Record<string, unknown> | null },
  ) => { input: Record<string, unknown>; proposal: Record<string, unknown> | null };
  /**
   * The proposal's title, in the words a person reads on every surface that
   * lists it (the review queue, the dock, a decision sheet), when the input
   * alone does not say it: `Publish "Choosing a heat pump" → Northwind blog`,
   * never the action id spelled out. Resolved once, when the run is proposed,
   * and stored on its proposal (`proposal.title`); null keeps the default.
   * Must tolerate missing data and never throw.
   */
  proposalTitle?: (ctx: ActionContext, input: z.infer<S>) => Promise<string | null>;
  /**
   * Build the structured review card for a pending run of this action.
   * Runs server-side at queue-list time, so it may resolve fresh context
   * (record labels, deep links) from the input. Must tolerate missing data —
   * return what resolves. Errors fall back to the generic card.
   */
  reviewCard?: (ctx: ActionContext, input: z.infer<S>) => Promise<ReviewCard>;
  /**
   * Map reviewer edits to this card's content items back onto the action
   * input (edit-then-approve for typed content). The result is re-validated
   * against `inputSchema` before it is persisted, same as any edited input.
   * Required for any action whose card carries editable content.
   */
  applyContentEdits?: (input: z.infer<S>, edits: ReviewContentEdit[]) => z.infer<S>;
  /**
   * Called when a pending run of this action is rejected — for flipping the
   * domain record's lane (e.g. lead_brief → held). Must be idempotent.
   */
  onRejected?: (ctx: ActionContext, input: z.infer<S>, runId: number, reason?: string) => Promise<void>;
  /**
   * Re-run the work behind a pending run, guided by the reviewer's feedback.
   * The action owns what "regenerate" means for its domain (e.g. send the
   * lead's brief back to be researched and drafted again), the same way
   * `applyContentEdits` owns its input mapping. The run itself stays pending:
   * the next pass updates the same queue item through the dedup key, so the
   * reviewer meets the regenerated version, never a duplicate. Declaring this
   * is what puts the Regenerate button on the card (`ReviewCard.canRegenerate`).
   */
  regenerate?: (ctx: ActionContext, input: z.infer<S>, runId: number, feedback: string, opts?: RegenerateOptions) => Promise<void>;
  /** Do the write. Returns a result object persisted on the action_run. */
  execute: (ctx: ActionContext, input: z.infer<S>) => Promise<Record<string, unknown>>;
  /**
   * Put the write back, given what `execute` returned. Declaring this is what
   * makes a kind REVERSIBLE, and reversible is what lets it run on its own by
   * default (`libs/actions/autoAccept.ts`): done for you, with Undo one move
   * away. `execute` has to record whatever undo needs — the previous values,
   * the created id — in its result. Return what undo did, for the run.
   */
  undo?: (ctx: ActionContext, input: z.infer<S>, result: Record<string, unknown>) => Promise<Record<string, unknown> | void>;
  /**
   * Whether THIS done run can be put back, for a kind whose `undo` covers
   * some results and not others: a Gmail draft is deleted, a sent email is
   * not unsent. Absent, every done run of a kind with `undo` can be.
   */
  canUndo?: (result: Record<string, unknown>) => boolean;
  /**
   * The same question asked BEFORE it runs, of the input: what a card may
   * promise ("with Undo") about a run it has not made yet. Absent, every
   * input of a kind with `undo` can be put back.
   */
  undoableFor?: (input: z.infer<S>) => boolean;
};
