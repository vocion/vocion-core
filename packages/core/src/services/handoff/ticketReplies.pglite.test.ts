/**
 * A support person's public reply on a hand-off ticket, delivered through the
 * desk-rules webhook, against a real (PGlite) database and a fake Zendesk:
 * which comments become `rep` rows (staff, public, not the hand-off's own
 * summary), each stored once however often the ticket is delivered, nothing
 * stored for a ticket no hand-off in this workspace opened, the end user's
 * history showing the reply under the person's name, and the model never
 * handed it back as the agent's words. Fixtures are fictional.
 */
import type { Answer } from '@/libs/zendesk/fakeZendesk';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { db } from '@/libs/DB';
import { depsFor, FakeZendesk, tokenAnswer } from '@/libs/zendesk/fakeZendesk';
import { conversationMessageSchema, conversationSchema, knowledgeSourceSchema, ticketHandoffSchema } from '@/models/Schema';
import { readEndUserMessages } from '@/services/chat/endUserHistory';
import { createConversation, listMessages, toHistoryTurns } from '@/services/ConversationService';
import { applyThirdPartyLiveChatWebhook } from '@/services/thirdPartyLiveChat/webhook';

vi.mock('@/libs/DB');

/** Each workspace's credential document, as the source's credential would decrypt it. */
const credentials = new Map<string, Record<string, unknown> | undefined>();

vi.mock('@/services/SourceCredentialService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/SourceCredentialService')>();
  return { ...actual, getCredentialsForSource: vi.fn(async (orgId: string) => credentials.get(orgId)) };
});

const END_USER = 'end-user-doc-41';
const AGENT_ID = 9001;
const ADMIN_ID = 9002;
const END_USER_ID = 9003;
/** The Zendesk user the hand-off's OAuth client acts as: it wrote the ticket's first comment. */
const INTEGRATION_ID = 9004;
/** The end user who is the ticket's requester: on real Zendesk the first comment is theirs. */
const REQUESTER_ID = END_USER_ID;

let orgCount = 0;
let ticketCount = 5000;

/** The users Zendesk sideloads with every comments page. */
const USERS = [
  { id: AGENT_ID, role: 'agent', name: 'Samantha Rivers', alias: 'Sam' },
  { id: ADMIN_ID, role: 'admin', name: 'Jordan Lake', alias: '' },
  { id: END_USER_ID, role: 'end-user', name: 'Pat Example' },
  { id: INTEGRATION_ID, role: 'admin', name: 'Northwind integration' },
];

/**
 * A comment as Zendesk lists it.
 * @param id - Its id; Zendesk numbers comments in the order they were made.
 * @param authorId - Who wrote it.
 * @param text - What they wrote.
 * @param isPublic - False for a private note.
 */
function comment(id: number, authorId: number, text: string, isPublic = true) {
  return { id, author_id: authorId, public: isPublic, body: text, plain_body: text, created_at: '2026-12-21T15:00:00Z' };
}

/**
 * One comments page, newest first, with its users.
 * @param comments - The comments.
 * @param afterCursor - The next page's cursor, when there is one.
 */
function page(comments: unknown[], afterCursor?: string): Answer {
  return { status: 200, body: { comments, users: USERS, meta: { has_more: afterCursor !== undefined, after_cursor: afterCursor ?? null } } };
}

/** The ticket's own summary, which the hand-off filed as its first comment. */
const SUMMARY = comment(100, INTEGRATION_ID, 'Customer was charged twice for an order on Saturday.');

/**
 * A workspace with a Zendesk source, a conversation held to {@link END_USER},
 * and a hand-off that opened a ticket from it.
 * @param options - What to leave out.
 * @param options.credential - The source's credential, or undefined for none.
 */
async function handedOff(options: { credential?: Record<string, unknown> | undefined } = {}): Promise<{ orgId: string; conversationId: number; ticketId: number }> {
  orgCount += 1;
  ticketCount += 1;
  const orgId = `org_ticket_replies_${orgCount}`;
  credentials.set(orgId, 'credential' in options ? options.credential : { subdomain: 'northwind', clientId: `ticket-replies-${orgCount}`, clientSecret: 'fixture-secret-0021', conversationsWebhookSecret: 'fixture-webhook-secret-0021' });
  await db.insert(knowledgeSourceSchema).values({ orgId, slug: 'zendesk', kind: 'zendesk', configJson: { thirdPartyLiveChat: { enabled: true } } });
  const conversation = await createConversation({ orgId, agentSlug: 'support-lead', endUserId: END_USER });
  await db.insert(ticketHandoffSchema).values({ orgId, conversationId: conversation.id, sourceSlug: 'zendesk', callerId: END_USER, idempotencyKey: randomUUID(), ticketId: ticketCount });
  return { orgId, conversationId: conversation.id, ticketId: ticketCount };
}

/**
 * A fake Zendesk whose comments path for the ticket answers these pages in turn.
 * @param ticketId - The ticket.
 * @param pages - The answers.
 */
function zendeskWith(ticketId: number, ...pages: Answer[]): FakeZendesk {
  return new FakeZendesk({ '/oauth/tokens': [tokenAnswer('tok-replies')], [`/api/v2/tickets/${ticketId}/comments`]: pages });
}

/**
 * Deliver the ticket reply trigger's body for a ticket to the desk-rules webhook.
 * @param orgId - The workspace.
 * @param ticketId - The ticket, as Zendesk's placeholder fills it in.
 * @param fake - The fake Zendesk.
 */
function deliverReply(orgId: string, ticketId: number | string, fake: FakeZendesk) {
  return applyThirdPartyLiveChatWebhook(orgId, 'zendesk', { event: 'ticket_replied', ticketId: String(ticketId) }, { zendesk: depsFor(fake) }, 'desk_rules');
}

/**
 * The conversation's `rep` rows, oldest first.
 * @param conversationId - The conversation.
 */
async function repRows(conversationId: number) {
  return db
    .select({ content: conversationMessageSchema.content, authorName: conversationMessageSchema.authorName, externalId: conversationMessageSchema.externalId })
    .from(conversationMessageSchema)
    .where(and(eq(conversationMessageSchema.conversationId, conversationId), eq(conversationMessageSchema.role, 'rep')))
    .orderBy(conversationMessageSchema.id);
}

describe('a ticket reply delivered to the desk-rules webhook', () => {
  it('stores each public staff reply under the name end users see, and leaves out the summary, the end user\'s own comment and private notes', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const fake = zendeskWith(ticketId, page([
      comment(105, ADMIN_ID, 'Refund issued; it shows in 3 to 5 days.'),
      comment(104, AGENT_ID, 'Checking with billing, internal only.', false),
      comment(103, END_USER_ID, 'Thanks, any update?'),
      comment(102, AGENT_ID, '   '),
      comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'),
      SUMMARY,
    ]));

    const result = await deliverReply(orgId, ticketId, fake);

    expect(result).toEqual({ events: 1, applied: 1 });
    expect(await repRows(conversationId)).toEqual([
      { content: 'Hi Pat, I can see the double charge.', authorName: 'Sam', externalId: 'zendesk-comment-101' },
      { content: 'Refund issued; it shows in 3 to 5 days.', authorName: 'Jordan Lake', externalId: 'zendesk-comment-105' },
    ]);
  });

  it('stores nothing twice when Zendesk delivers the same ticket again, and only the new reply on a later delivery', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const first = page([comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'), SUMMARY]);
    const later = page([comment(106, AGENT_ID, 'All sorted now.'), comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'), SUMMARY]);
    const fake = zendeskWith(ticketId, first, first, later);

    const results = [await deliverReply(orgId, ticketId, fake), await deliverReply(orgId, ticketId, fake), await deliverReply(orgId, ticketId, fake)];

    expect(results.map(result => result.applied)).toEqual([1, 0, 1]);
    expect((await repRows(conversationId)).map(row => row.content)).toEqual(['Hi Pat, I can see the double charge.', 'All sorted now.']);

    const [conversation] = await db.select({ messageCount: conversationSchema.messageCount }).from(conversationSchema).where(eq(conversationSchema.id, conversationId));

    expect(conversation?.messageCount).toBe(2);
  });

  it('stores a staff reply when the ticket\'s first comment is the requester\'s summary, as Zendesk really lists it', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const requesterSummary = comment(100, REQUESTER_ID, 'Customer was charged twice for an order on Saturday.');
    const fake = zendeskWith(ticketId, page([comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'), requesterSummary]));

    await deliverReply(orgId, ticketId, fake);

    expect((await repRows(conversationId)).map(row => row.content)).toEqual(['Hi Pat, I can see the double charge.']);
  });

  it('stores each reply once when two deliveries for the same ticket run at the same time', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const listing = page([comment(102, AGENT_ID, 'All sorted now.'), comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'), SUMMARY]);
    const fake = zendeskWith(ticketId, listing, listing);

    // PGlite may run transactions one at a time, so this guards the dedupe but does not prove the row lock.
    await Promise.all([deliverReply(orgId, ticketId, fake), deliverReply(orgId, ticketId, fake)]);

    expect((await repRows(conversationId)).map(row => row.externalId)).toEqual(['zendesk-comment-101', 'zendesk-comment-102']);

    const [conversation] = await db.select({ messageCount: conversationSchema.messageCount }).from(conversationSchema).where(eq(conversationSchema.id, conversationId));

    expect(conversation?.messageCount).toBe(2);
  });

  it('reads every page of a long ticket, newest first, and still leaves the summary out', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const fake = zendeskWith(ticketId, page([comment(103, AGENT_ID, 'Third reply.'), comment(102, AGENT_ID, 'Second reply.')], 'cursor-2'), page([comment(101, AGENT_ID, 'First reply.'), SUMMARY]));

    await deliverReply(orgId, ticketId, fake);

    expect((await repRows(conversationId)).map(row => row.content)).toEqual(['First reply.', 'Second reply.', 'Third reply.']);

    const secondPage = new URL(fake.calls.at(-1)!.url);

    expect(secondPage.searchParams.get('page[after]')).toBe('cursor-2');
    expect(secondPage.searchParams.get('include')).toBe('users');
    // Newest first is what keeps the latest replies when the page cap stops a read; Zendesk ignores `sort_order` on cursor pages.
    expect(secondPage.searchParams.get('sort')).toBe('-created_at');
  });

  it('keeps the oldest comment it read when the page cap stops it before the ticket\'s first, since that one is a reply, not the summary', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const pages: Answer[] = [];
    for (let at = 0; at < 5; at++) {
      pages.push(page([comment(200 - at, AGENT_ID, `Reply ${200 - at}.`)], `cursor-${at}`));
    }
    const fake = zendeskWith(ticketId, ...pages);

    await deliverReply(orgId, ticketId, fake);

    const stored = (await repRows(conversationId)).map(row => row.content);

    expect(stored).toEqual(['Reply 196.', 'Reply 197.', 'Reply 198.', 'Reply 199.', 'Reply 200.']);
  });

  it('changes nothing and asks Zendesk nothing for a ticket no hand-off in this workspace opened', async () => {
    const { orgId, conversationId } = await handedOff();
    const other = await handedOff();
    const fake = zendeskWith(other.ticketId, page([comment(101, AGENT_ID, 'For the other workspace.'), SUMMARY]));

    const unknown = await deliverReply(orgId, 999_999, fake);
    const someoneElses = await deliverReply(orgId, other.ticketId, fake);

    expect([unknown.applied, someoneElses.applied]).toEqual([0, 0]);
    expect(fake.calls).toHaveLength(0);
    expect(await repRows(conversationId)).toEqual([]);
  });

  it('stores nothing when Zendesk no longer has the ticket', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    const fake = zendeskWith(ticketId, { status: 404, body: { error: 'RecordNotFound' } });

    const result = await deliverReply(orgId, ticketId, fake);

    expect(result.applied).toBe(0);
    expect(await repRows(conversationId)).toEqual([]);
  });

  it('fails the delivery when the source has no usable Zendesk credential, so the failure is seen and a later delivery can store the reply', async () => {
    const { orgId, ticketId } = await handedOff({ credential: { conversationsWebhookSecret: 'fixture-webhook-secret-0021' } });
    const fake = zendeskWith(ticketId, page([comment(101, AGENT_ID, 'Hi Pat.'), SUMMARY]));

    await expect(deliverReply(orgId, ticketId, fake)).rejects.toThrow(/credential is not usable/);
  });
});

describe('a stored ticket reply, read back', () => {
  it('reaches the end user\'s history as a rep message with the person\'s name, between the turns it came after', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    await db.insert(conversationMessageSchema).values({ conversationId, role: 'user', content: 'I was charged twice', externalId: 'app-send-1' });
    await deliverReply(orgId, ticketId, zendeskWith(ticketId, page([comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'), SUMMARY])));

    const history = await readEndUserMessages({ orgId, endUserId: END_USER, conversationId });

    expect(history?.messages.map(message => ({ role: message.role, content: message.content, authorName: message.authorName, externalId: message.externalId }))).toEqual([
      { role: 'user', content: 'I was charged twice', authorName: null, externalId: 'app-send-1' },
      { role: 'rep', content: 'Hi Pat, I can see the double charge.', authorName: 'Sam', externalId: 'zendesk-comment-101' },
    ]);
  });

  it('is never handed to the model as something the agent said', async () => {
    const { orgId, conversationId, ticketId } = await handedOff();
    await db.insert(conversationMessageSchema).values({ conversationId, role: 'user', content: 'I was charged twice' });
    await deliverReply(orgId, ticketId, zendeskWith(ticketId, page([comment(101, AGENT_ID, 'Hi Pat, I can see the double charge.'), SUMMARY])));

    const turns = toHistoryTurns(await listMessages({ orgId, conversationId }));

    expect(JSON.stringify(turns)).not.toContain('double charge');
    expect(turns.some(turn => turn.role === 'assistant')).toBe(false);
  });
});
