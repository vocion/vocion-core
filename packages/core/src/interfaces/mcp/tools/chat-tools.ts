/**
 * Chat tools — ask the WORKSPACE over MCP, rather than work AS one agent.
 *
 * The bridged domain tools (`agent-tools.ts`) let an MCP client act as an
 * agent: its sources, its grants, its tool exclusions. What they could not do
 * is ask a question and get judgement back, and the natural thing to ask is
 * the workspace, not a slug: `ask_workspace` routes the message to the
 * registered agent that handles it (`services/agents/router.ts`), runs one
 * real turn through `services/chat/workspaceTurn.ts` — the same harness,
 * tools, trust gating, plugin gating and wiki mount the dashboard chat runs —
 * and returns the reply with the routing decision beside it, persisted as a
 * conversation the caller can continue here and a person can open there.
 *
 * The reply also carries `cards`: the buttons the agent put up for actions an
 * end user may run themselves (`Action.cardRunnable`), each with a stable id.
 * `run_workspace_card` runs one when the calling app's user taps it, with that
 * user's `{ id, name, email? }` supplied by the app and never by the model.
 * A tap is proposed as the agent's own proposal, not as a workspace person's
 * word, so the autonomy ladder decides whether it runs now or waits in Review
 * for a person, unless the action says the end user's tap is the approval
 * (`cardRunnable.tapIsApproval`, `zendesk.create_ticket`). One card is one run: a second tap gets the earlier run back
 * (`services/chat/workspaceCards.ts`). Cards come back only when the caller
 * asks with `end_user_cards: true`; otherwise every card is filed to Review as
 * it always was.
 *
 * `list_agents` is the roster the router chooses from, with what each agent
 * `handles` and its `initiative`, so a caller can read a decision against it
 * or name a slug to skip the router. `teams_list` stays the org chart.
 *
 * Identity: the turn runs as the caller — `token:<id>` over HTTP, `mcp` on
 * stdio — and that is what the conversation records. The agent's own
 * identity is attributed the way the app does it: anything it files rides
 * its agent principal at working autonomy, so a proposal from here lands in
 * the review queue exactly as one from the dashboard would.
 */

import type { McpConfig } from '../config';
import type { Principal } from '@/services/authz';
import { z } from 'zod';
import { CardCallerSchema } from '@/libs/actions/cardRunnable';
import { logger } from '@/libs/Logger';
import { MAX_IDEMPOTENCY_KEY_CHARS } from '@/services/chat/askRequest';
import { failureForLog, talkToAPerson } from '@/services/chat/talkToAPerson';
import { runWorkspaceCard, WorkspaceCardError } from '@/services/chat/workspaceCards';
import { askWorkspace, listAgentRoster, MAX_DISPLAY_TEXT_CHARS, MAX_MESSAGE_CHARS, WorkspaceTurnError } from '@/services/chat/workspaceTurn';
import { MAX_END_USER_ID_CHARS } from '@/services/ConversationService';
import { WorkspacePausedError } from '@/services/workspacePause';
import { mcpCaller } from './mcpCaller';

/**
 * A tap's `external_id`: the calling app's own id for the tap, kept on the
 * tap's message so the end user's history can hand it back (`externalId`).
 * One schema for both tap tools, so the two read the same way.
 */
const TapExternalIdSchema = z.string().trim().min(1).max(MAX_IDEMPOTENCY_KEY_CHARS).optional().describe('Your app\'s own id for this tap, such as the message id your app made when your user tapped. It is kept on the tap\'s message and comes back as `externalId` in your user\'s history (GET /api/v1/conversations/:id/messages), so your app can match the copy it drew while the tap ran. Send the same id when you retry the same tap. It does not decide whether the tap runs: a tap never starts a second run anyway. A tap that made or ran nothing keeps no message, so its id is not kept either.');

/** Longest end-user token `ask_workspace` takes: room for a signed JWT, not for a document. */
const MAX_END_USER_TOKEN_CHARS = 4096;

/** Most sources one `ask_workspace` call may carry an end-user token for. */
const MAX_END_USER_TOKEN_SOURCES = 20;

type ToolModule = {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  handler: (input: Record<string, unknown>) => Promise<unknown>;
};

/**
 * @param config - MCP runtime config (orgId scopes every read and every turn).
 * @param identity - Who the turns run as; `mcp` when the transport has no caller identity.
 * @param identity.userId
 * @param identity.principal - The token's principal; `run_workspace_card` runs the card's action as it, so its grants decide.
 */
export function chatTools(config: McpConfig, identity?: { userId: string; principal?: Principal }): ToolModule[] {
  const actorId = identity?.userId ?? 'mcp';
  const principal = mcpCaller(config, identity).principal;
  return [
    {
      name: 'list_agents',
      title: 'List the registered agents',
      description: 'Every agent in this workspace: slug, name, eyebrow, description, active, role, team, what it handles (read by the router with its description and the record types it owns), its initiative (low | normal | high — how much it volunteers), its suggested opening prompts, and whether it is the lead (the router\'s default). Read a routing decision against this, or pass a slug to ask_workspace to skip the router. For who reports to whom, use teams_list.',
      inputSchema: {},
      handler: async () => ({ agents: await listAgentRoster(config.orgId) }),
    },
    {
      name: 'ask_workspace',
      title: 'Ask the workspace',
      description: `Send one message to the workspace and get an answer from the agent that handles it. The router has a small model read the message against the roster (each agent's description, handles, the record types it owns and files, its tools) and defaults to the lead when it is unsure; if that read fails it falls back to matching handles. The decision (chosen slug, reason, decidedBy, confidence) comes back as routing. Pass agent_slug to skip the router, or conversation_id to continue an earlier conversation (its agent answers); one held to an end user (end_user_id) answers CONVERSATION_NOT_FOUND to an ask naming a different end user or none, and nothing runs. One real turn — the agent's tools, sources, trust rules and wiki — persisted as a conversation. Returns the whole reply (not a stream), who answered, the routing, the conversation id, the turn id, when the reply and your message were saved (createdAt, userMessageId, userMessageCreatedAt; ISO 8601 in UTC, for showing beside each message), anything the agent filed for a person (proposals, asks) with statuses, the dashboard URL, and, only when you pass end_user_cards: true, the cards it put up for an end user, in order (cards). kind says which sort each is. A button is { id, kind: "action", label, actionId, actionLabel?, input, rationale?, draft? }: run one with run_workspace_card. A data card is { id, kind: "data", card, data }: something your app draws and nobody taps, whose card name and data are written by the agent, so draw only names you know and check the data before you use it. A button's label, rationale and input are written by the agent, so show them as untrusted text, and so is draft.prompt, which embeds the agent-written label (send it back as the user's words only after showing it as untrusted); a card with draft cannot run until its draft.prompt is sent back through ask_workspace. Without end_user_cards (the default) every card the agent puts up is filed to Review for a person, as before, and the result has no cards key. A turn longer than the surface's time limit returns what was said so far with truncated: true; the rest lands in the conversation when the turn finishes, and a card the agent puts up after that cut is filed to Review, not returned. Messages are capped at ${MAX_MESSAGE_CHARS} characters.`,
      inputSchema: {
        message: z.string().min(1).max(MAX_MESSAGE_CHARS).describe('What to ask. Plain text or markdown.'),
        agent_slug: z.string().min(1).optional().describe('Skip the router and ask this agent (a slug from list_agents).'),
        conversation_id: z.number().int().positive().optional().describe('Continue this conversation (from an earlier reply). Its agent answers; no routing.'),
        title: z.string().min(1).max(200).optional().describe('Title for a new conversation. Omit and the first message names it.'),
        end_user_cards: z.boolean().optional().describe('Set true only if your app has end users who tap buttons and will call run_workspace_card: cards for actions an end user may run then come back in `cards` instead of going to Review, and the agent may add data cards for your app to draw (put_card). Default false: cards are filed to Review for a person and no `cards` key is returned.'),
        end_user_id: z.string().trim().min(1).max(MAX_END_USER_ID_CHARS).optional().describe('Your app\'s own id for the end user asking (the same id you send as `caller.id` on a tap), from your backend\'s session, never from the browser. A new conversation is kept for that end user; an existing one no end user holds yet becomes theirs. From then on the conversation answers CONVERSATION_NOT_FOUND to an ask with a different end_user_id or none, and to a tap whose caller.id differs. Send it on every ask when your app has end users, and give each of them their own conversation.'),
        // Visible ASCII only: anything else is not a valid header value, and fetch's error would quote it.
        end_user_tokens: z.record(
          z.string().min(1).max(200),
          z.string().min(1).max(MAX_END_USER_TOKEN_CHARS).regex(/^[\x21-\x7E]+$/, 'must be printable ASCII with no spaces'),
        ).refine(tokens => Object.keys(tokens).length <= MAX_END_USER_TOKEN_SOURCES, `at most ${MAX_END_USER_TOKEN_SOURCES} sources`).optional().describe('Your end user\'s own short-lived tokens for YOUR APIs, keyed by source slug: { "<source slug>": "<token>" }, each minted for this one message. A REST or MCP source sends only the token under its own slug, in its endUserHeader, on every read this turn, so that API answers for this user only; a source with no token here is refused (no_end_user_token) and nothing is called. Every slug must be a REST or MCP source with an endUserHeader that the agent answering can read, or the whole call is refused (END_USER_TOKEN_SOURCE) before the agent runs. Never stored, logged or shown to the agent. Mint each to outlive the turn by little: they travel in the signed tool claim for the turn.'),
        idempotency_key: z.string().trim().min(1).max(MAX_IDEMPOTENCY_KEY_CHARS).optional().describe('Your app\'s own id for this one send, such as the message id your app made when the user pressed Send. Send the same key again when you retry the same send (your request failed or timed out), and a new one for every new message. A repeat runs nothing and is not charged: it returns the stored result with replayed: true once the first call has answered (a reply cut at the time limit counts), is refused with ASK_UNDERWAY while the first call is still running (show your user it is still working and send again in a moment), and runs the turn again on the message already saved, without saving it twice, if the first call failed. Sent with a different message, conversation_id, agent_slug, display_text or end_user_id, it is refused with IDEMPOTENCY_KEY_REUSED and nothing runs. Keys are kept per token. The key is also kept on your user\'s message and comes back as `externalId` in your user\'s history (GET /api/v1/conversations/:id/messages), so your app can match the copy it drew while sending. With end_user_tokens, also send end_user_id, or the call is refused (VALIDATION_FAILED): a repeat must only ever replay to the same end user. Omit it and every call runs.'),
        display_text: z.string().trim().min(1).max(MAX_DISPLAY_TEXT_CHARS).optional().describe('What your user saw in place of message, when you send the agent other words than you showed: a draft card\'s label, say, while message is its draft.prompt. Your user\'s history (GET /api/v1/conversations/:id/messages) shows this text for the message; the agent and the dashboard read message. Omit when they are the same.'),
      },
      handler: async (input) => {
        const { message, agent_slug, conversation_id, title, end_user_cards, end_user_id, end_user_tokens, idempotency_key, display_text } = input as { message: string; agent_slug?: string; conversation_id?: number; title?: string; end_user_cards?: boolean; end_user_id?: string; end_user_tokens?: Record<string, string>; idempotency_key?: string; display_text?: string };
        try {
          return await askWorkspace({
            orgId: config.orgId,
            message,
            actorId,
            ...(agent_slug !== undefined ? { agentSlug: agent_slug } : {}),
            ...(conversation_id !== undefined ? { conversationId: conversation_id } : {}),
            ...(title !== undefined ? { title } : {}),
            ...(end_user_cards === true ? { endUserCards: true } : {}),
            ...(end_user_id !== undefined ? { endUserId: end_user_id } : {}),
            ...(end_user_tokens !== undefined ? { endUserTokens: end_user_tokens } : {}),
            ...(idempotency_key !== undefined ? { idempotencyKey: idempotency_key } : {}),
            ...(display_text !== undefined ? { displayText: display_text } : {}),
          });
        } catch (error) {
          throw withCode(error);
        }
      },
    },
    {
      name: 'run_workspace_card',
      title: 'Run a card the user tapped',
      description: [
        'Run the action behind a card that ask_workspace returned in `cards` (only when you passed end_user_cards: true), because the calling app\'s user tapped it.',
        'Takes the conversation_id and the card id from that reply, and `caller`: the user\'s { id, name, email? } as YOUR app knows them (email only when you have a real one; leave it out otherwise, never a placeholder). The caller comes from your app only (never from the agent or the card) and reaches the action as the person it acts for. A malformed caller is refused by this tool\'s input schema; CALLER_INVALID covers an action\'s own stricter caller rules (for example a name the action refuses).',
        'Proposes the card\'s stored input as it was shown, as one registered action: its grant, gates and audit trail apply. A TAP IS NOT A WORKSPACE PERSON\'S APPROVAL: the card was written by an agent and you are not a member of the workspace, so the tap is the agent\'s own proposal and the workspace\'s autonomy ladder decides. At the `execute-with-approval` rung the run WAITS for a workspace person in Review and the action has NOT run: you get status `pending`. The action runs at once (status `done` or `failed`) only where the workspace lets that kind of proposal run on its own, and a declared gate, or an agent that gave no confidence in the card, keeps it waiting at any rung. EXCEPTION: an action whose end-user tap IS the approval (`zendesk.create_ticket`, or `third_party_live_chat.start` whose result carries the `chatId` for the third-party live chat API: the tap is your user asking for exactly that) runs at once at `execute-with-approval` too, with or without the agent\'s confidence, and is refused (ACTION_DISABLED) when the workspace turned it off. `zendesk.create_ticket` still waits when a declared gate holds it, and after a failure that did not come back `retryable` its next tap waits in Review like any card. `third_party_live_chat.start` runs only on the tap itself and never waits in Review: when it cannot run at once (a declared gate holds it, the workspace is paused, or an earlier tap failed without `retryable`), the tap is refused with RUNS_ONLY_ON_TAP and nothing is run or kept. Tell your user the request was received and is waiting for review when you get `pending`; do not tell them it was done. ONE CARD, ONE RUN: a second tap, or two at once, never starts a second run. While the run is `pending` or after it `failed`, a tap refreshes that same run (outcome `refreshed`, status `pending`) and runs nothing, except TRY AGAIN: after a failure that came back with `retryable: true` (a service was busy or unreachable, so it may not have gone through, and repeating it cannot do it twice), the next tap is judged again like the first and runs that same run at once (outcome `refreshed`, status `done` or `failed`) or leaves it waiting in Review (`pending`); a run that keeps failing stops coming back `retryable` after a few tries; for any other earlier status (`done`, `rejected`, `undone`, `executing`, `awaiting_execution`) it returns that run unchanged (`already_decided`). A card is bound to the `caller` of its first tap: a tap by a different caller id is refused with CARD_NOT_AVAILABLE, so give each of your users their own conversation.',
        'Returns { conversationId, cardId, actionId, runId, status, outcome, result, error?, retryable?, underway? }. `retryable: true` comes only with status `failed`: offer your user Try again, which is a tap on the same card. Without it, do not offer Try again. Branch on `outcome` as well as `status`. `result` is what the action returned when THIS tap ran it, and null otherwise (including `already_decided`); `underway` is { line }.',
        'outcome: `created` (this tap made the run: it ran if status is `done` or `failed`, and is waiting for a person if `pending`), `refreshed` (the card\'s earlier run was `pending` or `failed`; it was updated in place and is `pending`, nothing ran now; or, after a `retryable` failure, it ran again now if status is `done` or `failed`, and still waits for a person if `pending`), `already_decided` (an earlier tap\'s run is returned; this tap ran nothing), `already_underway` (what was asked is already happening, or another tap on this card is running it right now; this tap ran nothing, and `status` may read `done` or `pending` with runId 0: show `underway.line`).',
        'status: `pending` (waiting for a workspace person in Review; the action has NOT run), `done` (it ran), `failed` (the action did not complete; `error` is fixed text, never the action\'s own message. Without `retryable`, it says a later tap puts the same request back in front of a workspace person in Review rather than running it again (for `third_party_live_chat.start`, that a later tap does not run it again and nothing was kept): tell your user it did not go through. With `retryable: true`, a service was busy or unreachable, so it may or may not have gone through: tell your user that, and that Try again cannot do it twice), `awaiting_execution` (a person approved it; the work is waiting to be done), `rejected` (a person or a gate declined it), `undone`, and `executing` (an earlier tap\'s run is still going; `already_decided` only).',
        'Refused with a code and nothing run: CONVERSATION_NOT_FOUND (also when the conversation is held to an end user, ask_workspace `end_user_id`, whose id is not this caller.id), CARD_NOT_FOUND (no such card in this conversation, or not one minted for an end user), CARD_NOT_AVAILABLE (the card can no longer be run: filed to Review, deferred, expired or never put up; the message says why), CARD_NOT_RUNNABLE (the action behind the card is gone or is no longer one an end user can run: tell your user it cannot be done from the card), WORKSPACE_PAUSED (a workspace person paused the workspace and this tap would have run at once: nothing ran, the card\'s run is left `pending`, and a later tap after the workspace is resumed refreshes that run and does not run it, so a workspace person approves it in Review; the message is fixed text that says the card did not run and your request is kept, with no pause note, name or time; tell your user it was received and cannot run right now; not for `third_party_live_chat.start`, which keeps nothing: a paused workspace refuses its tap with RUNS_ONLY_ON_TAP), ACTION_DISABLED, CARD_NEEDS_DRAFT (send the card\'s draft.prompt through ask_workspace first), CARD_INPUT_INVALID, CALLER_INVALID, FORBIDDEN (the token lacks the action\'s grant), VALIDATION_FAILED, RUNS_ONLY_ON_TAP (an action that runs only on the tap itself, `third_party_live_chat.start`, could not run at once, so nothing ran and nothing was kept to run later; the message is fixed text; tell your user it did not go through), RETURNED_FOR_REVISION (the workspace\'s own check sent the request back before it ran, so nothing ran; the message is fixed text; tell your user it could not be done as asked and was not carried out), UNKNOWN_ACTION. INTERNAL_ERROR is different: a server error, after which whether it ran is not known; the message is fixed text, and a repeat tap never runs it twice and says what happened.',
      ].join(' '),
      inputSchema: {
        conversation_id: z.number().int().positive().describe('The conversation the card came back in (ask_workspace `conversationId`).'),
        card_id: z.string().min(1).max(100).describe('The card\'s `id` from ask_workspace `cards`.'),
        caller: CardCallerSchema.describe('Who tapped, from your app: { id (your app\'s id for them), name, email (optional: only a real address) }.'),
        external_id: TapExternalIdSchema,
      },
      handler: input => handleRunWorkspaceCard(input, { orgId: config.orgId, actorId, principal }),
    },
    {
      name: 'talk_to_a_person',
      title: 'Hand a conversation to a person, with no card',
      description: [
        'For your app\'s own "Talk to a person" button: hand the conversation to the workspace\'s people when your user asks for a person and no card for it is on screen (with a card, use run_workspace_card instead).',
        'Takes the conversation_id (one your app started through ask_workspace with this same token, and, when that conversation is held to an end user by ask_workspace `end_user_id`, tapped by a caller with that id; any other is CONVERSATION_NOT_FOUND), the action_id the button runs (one an end user may run, such as `zendesk.create_ticket`), and `caller`: the user\'s { id, name, email? } as YOUR app knows them (email only when you have a real one), never from the agent.',
        'Vocion writes the action\'s input from the conversation (for a ticket: its subject, summary and topic), trying once more if the first write is not usable; an action that takes no input (`third_party_live_chat.start`) needs no write and is proposed with {}. Then it proposes it exactly as a card tap is proposed: as the conversation\'s agent, so the action\'s grant, gates and the workspace\'s autonomy ladder apply, and `pending` means it waits for a workspace person in Review and has NOT run. An action whose tap is the approval (`zendesk.create_ticket` or `third_party_live_chat.start`) runs at once on the tap instead, as for a card. ONE RUN PER CONVERSATION AND CALLER: a later tap by the same caller returns that same run with the words already written (no new write); it never starts a second run, and it follows run_workspace_card\'s rules for `refreshed`, `already_decided` and TRY AGAIN after a `retryable` failure. A different caller in the same conversation gets their own run, written at their tap. Most taps answer in seconds, but a slow one can take a few minutes: the write alone can take up to about 40 seconds (two tries of 20 seconds), and when the ladder runs the action at once its own outside calls come on top (zendesk.create_ticket makes several Zendesk calls, each allowed 15 seconds a try). Wait for the answer and show your user it is working; if your app gives up first, a later tap never runs the action twice. While another tap in the conversation is still being handled, a tap returns outcome `already_underway` with an `underway.line` to show: it made no run, so runId is 0 and status reads `pending` even though nothing may have been opened yet. Branch on outcome before status, show the line, and tap again in a moment for the result.',
        'Returns { conversationId, actionId, runId, status, outcome, result, error?, retryable?, underway? }, read exactly as run_workspace_card\'s answer. `retryable: true` comes only with status `failed`: offer your user Try again, which is another tap of the button.',
        'Refused with a code and nothing run: REQUEST_NOT_WRITTEN (Vocion could not write the request from the conversation, even on the second try, so nothing was opened: offer your user Try again), CONVERSATION_NOT_FOUND, ACTION_NOT_RUNNABLE (the action is not one an end user can run), ACTION_DISABLED, CALLER_INVALID, WORKSPACE_PAUSED, FORBIDDEN (the token lacks the action\'s grant), VALIDATION_FAILED, RUNS_ONLY_ON_TAP (an action that runs only on the tap itself, `third_party_live_chat.start`, could not run at once, so nothing ran and nothing was kept to run later; the message is fixed text; tell your user it did not go through), RETURNED_FOR_REVISION, UNKNOWN_ACTION. INTERNAL_ERROR is a server error after which whether it ran is not known; a repeat tap never runs it twice.',
      ].join(' '),
      inputSchema: {
        conversation_id: z.number().int().positive().describe('The conversation your user is in (ask_workspace `conversationId`).'),
        action_id: z.string().min(1).max(200).describe('The action the button runs, such as `zendesk.create_ticket`.'),
        caller: CardCallerSchema.describe('Who tapped, from your app: { id (your app\'s id for them), name, email (optional: only a real address) }.'),
        label: z.string().trim().min(1).max(MAX_DISPLAY_TEXT_CHARS).optional().describe('The button\'s words as your user saw them, such as "Talk to a person". A tap that opens or runs a request is kept in the conversation as a `tap` message with this as its text, so your user\'s history (GET /api/v1/conversations/:id/messages) shows it. Omit and the action\'s name is used.'),
        external_id: TapExternalIdSchema,
      },
      handler: input => handleTalkToAPerson(input, { orgId: config.orgId, actorId, principal }),
    },
  ];
}

/**
 * What `run_workspace_card` tells the app when the workspace is paused. Fixed
 * text on purpose: the pause error's own message carries the pause note and who
 * paused it and when, which are for the workspace's people, not for an outside
 * app and its end users.
 */
const PAUSED_CARD_TAP_MESSAGE = 'the card did not run, and your request is kept. Tell your user it was received and cannot run right now. Tapping again after the workspace is resumed refreshes the same request, and a workspace person approves it in Review.';

/** The same answer for a Talk to a person tap, which has no card. */
export const PAUSED_TALK_MESSAGE = 'the request did not run, and it is kept. Tell your user it was received and cannot run right now. Tapping Talk to a person again after the workspace is resumed refreshes the same request, and a workspace person approves it in Review.';

/**
 * A typed refusal as the Error the MCP server sends: it turns a thrown Error
 * into an isError result carrying its message, so the code goes in front for a
 * client to branch on. A tap on a paused workspace reaches here as
 * `WorkspacePausedError` (the action service refuses to run anything on one),
 * and gets its own code so the app can tell its user to try again later rather
 * than showing a bare message. Anything else passes through unchanged.
 * @param error - What the turn or the card run threw.
 */
function withCode(error: unknown): unknown {
  if (error instanceof WorkspaceTurnError || error instanceof WorkspaceCardError || error instanceof WorkspacePausedError) {
    return new Error(`${error.code}: ${error.message}`);
  }
  return error;
}

/**
 * What the app gets when a tap fails in a way nothing above names. The error
 * may have come after the run was made, so it does not say nothing ran; a
 * repeat tap never runs the card twice and reports what happened.
 */
export const CARD_INTERNAL_ERROR_MESSAGE = 'The card hit an error on the server, so whether it ran is not known. Tap it again in a moment: a repeat tap never runs it twice and says what happened.';

/**
 * What the app gets when a Talk to a person tap fails in a way nothing above
 * names: {@link CARD_INTERNAL_ERROR_MESSAGE}, worded for a button with no card.
 */
export const TALK_INTERNAL_ERROR_MESSAGE = 'The request hit an error on the server, so whether it was opened is not known. Tap the button again in a moment: a repeat tap never runs it twice and says what happened.';

/**
 * The `run_workspace_card` call: read the tool's input, run the card, and turn
 * a typed refusal into the coded Error the MCP server sends.
 * @param input - The tool's arguments (`conversation_id`, `card_id`, `caller`).
 * @param who - Whose workspace and token the call runs as.
 * @param who.orgId - The workspace.
 * @param who.actorId - The token or `mcp`, as the audit trail names it.
 * @param who.principal - The token's principal; its grants decide whether the action may run.
 */
async function handleRunWorkspaceCard(input: unknown, who: { orgId: string; actorId: string; principal: Principal }): Promise<unknown> {
  const { conversation_id, card_id, caller, external_id } = input as { conversation_id: number; card_id: string; caller: unknown; external_id?: string };
  try {
    return await runWorkspaceCard({ ...who, conversationId: conversation_id, cardId: card_id, caller, ...(external_id !== undefined ? { externalId: external_id } : {}) });
  } catch (error) {
    if (error instanceof WorkspacePausedError) {
      throw new Error(`${error.code}: ${PAUSED_CARD_TAP_MESSAGE}`);
    }
    if (error instanceof WorkspaceCardError) {
      throw withCode(error);
    }
    // Anything else is unexpected (a database error, a bug) and its text can
    // carry SQL, the card's input or the caller. The app gets fixed text; the
    // real error stays in the server log.
    logger.error('run_workspace_card failed unexpectedly', { orgId: who.orgId, conversationId: conversation_id, cardId: card_id, error: error instanceof Error ? error.message : String(error) });
    throw new Error(`INTERNAL_ERROR: ${CARD_INTERNAL_ERROR_MESSAGE}`);
  }
}

/**
 * The `talk_to_a_person` call: the tap, with the same error handling as a card tap.
 * @param input - The tool's input, already checked by its schema.
 * @param who - The workspace and the token that called.
 * @param who.orgId - The workspace.
 * @param who.actorId - The token's actor, for the audit trail.
 * @param who.principal - The token's principal.
 */
async function handleTalkToAPerson(input: unknown, who: { orgId: string; actorId: string; principal: Principal }): Promise<unknown> {
  const { conversation_id, action_id, caller, label, external_id } = input as { conversation_id: number; action_id: string; caller: unknown; label?: string; external_id?: string };
  try {
    return await talkToAPerson({ ...who, conversationId: conversation_id, actionId: action_id, caller, ...(label !== undefined ? { label } : {}), ...(external_id !== undefined ? { externalId: external_id } : {}) });
  } catch (error) {
    if (error instanceof WorkspacePausedError) {
      throw new Error(`${error.code}: ${PAUSED_TALK_MESSAGE}`);
    }
    if (error instanceof WorkspaceCardError) {
      throw withCode(error);
    }
    // Its message can carry the written request or the end user's name and
    // email (a database error quotes what it was writing), so only its kind,
    // code and stack frames are logged.
    logger.error('talk_to_a_person failed unexpectedly', { orgId: who.orgId, conversationId: conversation_id, actionId: action_id, ...failureForLog(error) });
    throw new Error(`INTERNAL_ERROR: ${TALK_INTERNAL_ERROR_MESSAGE}`);
  }
}
