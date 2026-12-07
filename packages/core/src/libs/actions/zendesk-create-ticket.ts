/**
 * `zendesk.create_ticket`: hand the conversation to a person by opening one
 * Zendesk ticket for the end user who tapped the agent's card.
 *
 * The agent writes the subject, the summary and a topic name on the card (or,
 * for a Talk to a person tap with no card, Vocion writes them from the
 * conversation), and this schema checks them before they are used. Everything
 * else comes from outside the model:
 *   - the requester is the end user who tapped (`ctx.caller`, set by
 *     `run_workspace_card` or `talk_to_a_person`);
 *   - with no end user behind the run, the requester is the signed-in
 *     workspace member who ran it from the Vocion dashboard, and the ticket is
 *     marked as a test (`workspaceMemberTesting` below). That is how the people
 *     who set a workspace up try the hand-off without the calling app. A run
 *     with neither person is refused;
 *   - the tags and subject prefix come from the zendesk source's `tickets`
 *     settings (`libs/zendesk/ticketSettings.ts`);
 *   - the conversation is the one the tap came from (`ctx.origin`).
 *
 * One open ticket per conversation, retries that can only get the same
 * ticket, and the Zendesk calls live in `services/handoff/ticketHandoff.ts`.
 *
 * The credential is the workspace's source with slug `zendesk` (`sourceSlug`).
 */
import type { Action, ActionContext, MemberCaller } from './types';
import type { TicketHandoffWho } from '@/services/handoff/ticketHandoff';
import { z } from 'zod';
import { zendeskCredentialsFrom } from '@/libs/zendesk/client';
import { helpCenterSettingsFrom, resolveHelpCenterTarget } from '@/libs/zendesk/helpCenterSettings';
import { zendeskTicketSettingsSchema } from '@/libs/zendesk/ticketSettings';
import { handoffFailureKind, handOffToTicket, isRetryableHandoffFailure, sourceConfigFor } from '@/services/handoff/ticketHandoff';
import { CardCallerSchema } from './cardRunnable';
import { personDeciding } from './review-decline';

/** The slug of the source whose credential and settings this action uses. */
export const ZENDESK_TICKET_SOURCE_SLUG = 'zendesk';

/**
 * In front of a workspace member's Vocion user id wherever a hand-off names who it is for (`ticket_handoff.caller_id`).
 * It keeps a member's test apart from an end user's hand-off in that table, and keeps a member's id from ever
 * equalling an id the calling app gave one of its end users.
 */
export const MEMBER_CALLER_PREFIX = 'member:';

export const zendeskCreateTicketInput = z.object({
  /** The ticket's subject, as the agent wrote it. The source's prefix goes in front. */
  subject: z.string().trim().min(1).max(150),
  /** What the end user needs, written for the person who picks the ticket up. The ticket's first comment. */
  summary: z.string().trim().min(1).max(4000),
  /** A topic name from the source's `tickets.topicTags`. An unknown one gets the fallback tag. */
  topic: z.string().trim().min(1).max(60),
}).strict();

/**
 * The topic names this workspace's Zendesk routes on, for a model that writes
 * a ticket from a conversation with no card (Talk to a person). Without them
 * it can only guess, and a guess the settings do not name gets the fallback
 * tag. Null when the source names no topics or its tickets block is not valid
 * yet (the tap then fails on execute, with the same message as a card's).
 * @param orgId - The workspace.
 */
export async function zendeskTopicGuide(orgId: string): Promise<string | null> {
  const configJson = await sourceConfigFor(orgId, ZENDESK_TICKET_SOURCE_SLUG);
  const tickets = zendeskTicketSettingsSchema.safeParse((configJson as { tickets?: unknown } | undefined)?.tickets);
  const names = tickets.success ? Object.keys(tickets.data.topicTags) : [];
  if (names.length === 0) {
    return null;
  }
  return `topic: exactly one of ${names.map(name => JSON.stringify(name)).join(', ')}, the one closest to what the end user needs. If none of them fits, write a short topic of your own; the ticket then gets the workspace's fallback topic tag.`;
}

/**
 * The signed-in workspace member who ran this, as the person a TEST ticket is
 * filed for, or null when no member did.
 *
 * WHY this exists. A ticket is filed for the person who asked, and from the
 * calling app that is the end user it names on the tap. From the Vocion
 * dashboard there is no end user: the person pressing the button is someone
 * who works in the workspace and wants to see the hand-off work. Their own
 * name and email are the honest requester, and the hand-off marks the ticket
 * as a test (`TicketHandoffInput.memberTest`) so support can tell it apart.
 *
 * WHO counts. The person who approved the run (`personDeciding`: never an
 * agent, a token or the system), else the person whose conversation it was
 * proposed in (`personWhoseConversationItIs`), and only when they are a member
 * of the Org this workspace belongs to. The membership lookup is the tenant
 * boundary: an id from anywhere else gets null.
 *
 * WHY the conversation's person counts even when the agent proposed it. In
 * dashboard chat the agent files its own recommendation the moment it makes
 * it (`fileRecommendation`, `origin.byPerson: false`) and the workspace's
 * trust rule can run it at once, so no person ever approves it: the first
 * dashboard tests on a live workspace all failed that way (2026-12-01). The
 * ticket is about that person's own conversation, so they are who it is for.
 * An end user's tap never gets here: it always carries `ctx.caller`
 * (`endUserCaller` refuses a tap without one), and this is only asked when
 * there is none.
 * A member with no name on their profile is filed under their email. Their id
 * comes back as `member:<Vocion user id>` (`MEMBER_CALLER_PREFIX`).
 * @param ctx - The run's context.
 */
/**
 * The person whose conversation this run was proposed in, or null when the
 * run has no conversation or names nobody. What comes back is only a
 * candidate: `workspaceMemberTesting` still checks it is a member's id, so a
 * schedule's or a token's name here gets nobody a ticket.
 * @param ctx - The run's context.
 */
function personWhoseConversationItIs(ctx: ActionContext): string | null {
  if (typeof ctx.origin?.conversationId !== 'number') {
    return null;
  }
  return ctx.origin.userId ?? null;
}

export async function workspaceMemberTesting(ctx: ActionContext): Promise<MemberCaller | null> {
  const personId = personDeciding(ctx) ?? personWhoseConversationItIs(ctx);
  if (!personId) {
    return null;
  }
  const [{ accountOfWorkspace }, { getMemberProfile }] = await Promise.all([import('@/services/branding/OrgBrandService'), import('@/services/adoption/AdoptionService')]);
  const profile = await getMemberProfile(await accountOfWorkspace(ctx.orgId), personId);
  const email = profile?.email?.trim();
  if (!email) {
    return null;
  }
  return { id: `${MEMBER_CALLER_PREFIX}${personId}`, name: profile?.name?.trim() || email, email };
}

export const zendeskCreateTicketAction: Action<typeof zendeskCreateTicketInput> = {
  id: 'zendesk.create_ticket',
  name: 'Create a Zendesk ticket',
  description: 'Hand the conversation to a person: open one Zendesk ticket for the end user who tapped, with a subject, a summary for the person who picks it up, and a topic. A conversation gets one open ticket: tapping again while it is unsolved returns the same ticket. Runs from an end user\'s tap: a card (run_workspace_card) or Talk to a person (talk_to_a_person). A signed-in workspace member can also run it from the Vocion dashboard to test the hand-off: that ticket is filed under the member\'s own name and email and is always marked [TEST] and tagged vocion-test.',
  inputSchema: zendeskCreateTicketInput,
  // The golfer tapping Create a ticket is the request: the ticket opens at once, not after a person in Review says yes.
  cardRunnable: { callerSchema: CardCallerSchema, inputGuide: zendeskTopicGuide, tapIsApproval: true },
  // Busy or unreachable Zendesk: the ticket may or may not exist, but a repeat
  // sends the same Idempotency-Key and external_id, so it can only reach that one ticket.
  retryableFailure: isRetryableHandoffFailure,
  failureKind: handoffFailureKind,
  grant: 'create_ticket',
  external: true,
  sourceSlug: ZENDESK_TICKET_SOURCE_SLUG,
  async execute(ctx, input) {
    const memberTesting = ctx.caller ? null : await workspaceMemberTesting(ctx);
    const filedFor: TicketHandoffWho | null = ctx.caller
      ? { caller: ctx.caller }
      : memberTesting && { caller: memberTesting, memberTest: true };
    if (!filedFor) {
      throw new Error('zendesk.create_ticket runs from an end user\'s tap (run_workspace_card or talk_to_a_person), or from a signed-in workspace member\'s own conversation or approval as a test, because the ticket is filed for that person. This run has neither.');
    }
    const conversationId = ctx.origin?.conversationId;
    if (typeof conversationId !== 'number') {
      throw new TypeError('zendesk.create_ticket needs the conversation the tap came from, and this run has none.');
    }
    const credentials = zendeskCredentialsFrom(ctx.credentials);
    if (!credentials.ok) {
      throw new Error(`zendesk.create_ticket needs the "${ZENDESK_TICKET_SOURCE_SLUG}" source's credential: ${credentials.message}`);
    }
    const configJson = await sourceConfigFor(ctx.orgId, ZENDESK_TICKET_SOURCE_SLUG);
    if (configJson === undefined) {
      throw new Error(`zendesk.create_ticket needs a source with slug "${ZENDESK_TICKET_SOURCE_SLUG}" in this workspace.`);
    }
    const tickets = zendeskTicketSettingsSchema.safeParse((configJson as { tickets?: unknown }).tickets);
    if (!tickets.success) {
      throw new Error(`The "${ZENDESK_TICKET_SOURCE_SLUG}" source needs a valid tickets block (topicTags, fallbackTopicTag, tags, subjectPrefix) before it can open tickets: ${z.prettifyError(tickets.error)}`);
    }
    const helpCenter = helpCenterSettingsFrom(configJson);
    if (!helpCenter.ok) {
      throw new Error(helpCenter.message);
    }
    // The ticket link is the Help Center's public address, so it reads as `public` whatever the access
    // setting is: `all` would swap a custom `helpCenter.host` for the zendesk.com account address.
    const target = resolveHelpCenterTarget({ ...helpCenter.settings, access: 'public' }, credentials.credentials.subdomain);
    if (!target.ok) {
      throw new Error(target.message);
    }
    const handedOff = await handOffToTicket({
      orgId: ctx.orgId,
      conversationId,
      sourceSlug: ZENDESK_TICKET_SOURCE_SLUG,
      ...filedFor,
      ticket: input,
      credentials: credentials.credentials,
      settings: tickets.data,
      requestUrlBase: `${target.target.origin}/hc/${target.target.locale}/requests/`,
    });
    // The Done line reads this (`libs/decisions/receipt.ts` `outcomeOf`), so the
    // person who asked can open the ticket in one move instead of hunting for it.
    const receipt = {
      text: handedOff.created ? 'Ticket opened' : 'Ticket already open',
      href: handedOff.requestUrl,
      linkLabel: `Ticket #${handedOff.ticketId}`,
    };
    return { ...handedOff, receipt };
  },
};
