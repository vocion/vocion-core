import type { TicketHandoffInput } from './ticketHandoff';
/**
 * Handing a conversation to a person, against a real (PGlite) database and a
 * fake Zendesk: one open ticket per conversation however the taps arrive, a
 * retry that can only get the same ticket, a solved or missing ticket that
 * lets the next tap open a new one, and a ticket that finds its conversation.
 */
import type { ZendeskCredentials } from '@/libs/zendesk/client';
import type { Answer } from '@/libs/zendesk/fakeZendesk';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { zendeskCreateTicketAction, zendeskTopicGuide } from '@/libs/actions/zendesk-create-ticket';
import { db } from '@/libs/DB';
import { depsFor, FakeZendesk, tokenAnswer } from '@/libs/zendesk/fakeZendesk';
import { zendeskTicketSettingsSchema } from '@/libs/zendesk/ticketSettings';
import { knowledgeSourceSchema, ticketHandoffSchema } from '@/models/Schema';
import { createConversation } from '@/services/ConversationService';
import { conversationForTicket, handoffBusyMessage, handOffToTicket, openHandoffFor, TicketHandoffError } from './ticketHandoff';

vi.mock('@/libs/DB');

const ORG = 'org_handoff';
const TOKENS = '/oauth/tokens';
const SEARCH = '/api/v2/users/search';
const USERS = '/api/v2/users';
const TICKETS = '/api/v2/tickets';
const CALLER = { id: 'doc-123', name: 'Pat Example', email: 'pat@example.com' };
const SETTINGS = zendeskTicketSettingsSchema.parse({ topicTags: { billing: 'billing_queue' }, fallbackTopicTag: 'else', tags: ['vocion-dev'], subjectPrefix: '[TEST]' });

let clientCount = 0;

/** A client no other test has used, so the module's token cache starts empty for it. */
function freshClient(): ZendeskCredentials {
  clientCount += 1;
  return { subdomain: 'acme', clientId: `vocion-handoff-test-${clientCount}`, clientSecret: 'fixture-secret-0003' };
}

/** A conversation row for the hand-off to point at. */
async function newConversation(): Promise<number> {
  const conversation = await createConversation({ orgId: ORG, agentSlug: 'support-lead' });
  return conversation.id;
}

/**
 * A fake Zendesk that knows the caller already, with these answers for the tickets paths.
 * @param tickets - Answers by path, merged over the defaults.
 */
function zendesk(tickets: Record<string, Answer[]>): FakeZendesk {
  return new FakeZendesk({ [TOKENS]: [tokenAnswer('tok-1')], [SEARCH]: [{ status: 200, body: { users: [{ id: 501, role: 'end-user' }] } }], ...tickets });
}

/**
 * One tap's input.
 * @param conversationId - The conversation.
 * @param fake - The fake Zendesk.
 * @param credentials - The client.
 * @param overrides - Fields to change.
 */
function tap(conversationId: number, fake: FakeZendesk, credentials: ZendeskCredentials, overrides: Partial<TicketHandoffInput> = {}): TicketHandoffInput {
  return {
    orgId: ORG,
    conversationId,
    sourceSlug: 'zendesk',
    caller: CALLER,
    ticket: { subject: 'Card not charging', summary: 'The card stopped charging after the update.', topic: 'Billing' },
    credentials,
    settings: SETTINGS,
    requestUrlBase: 'https://help.example.com/hc/en-us/requests/',
    deps: depsFor(fake),
    ...overrides,
  };
}

/**
 * The ticket creates the fake received.
 * @param fake - The fake Zendesk.
 */
function creates(fake: FakeZendesk) {
  return fake.sentTo(TICKETS).filter(call => call.init.method === 'POST');
}

describe('handOffToTicket', () => {
  it('opens the ticket for the caller with status new, the prefix, the settings\' tags and its external id', async () => {
    const conversationId = await newConversation();
    const fake = zendesk({ [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 42, status: 'new' } } }] });

    const result = await handOffToTicket(tap(conversationId, fake, freshClient()));

    expect(result).toMatchObject({ ticketId: 42, created: true, requestUrl: 'https://help.example.com/hc/en-us/requests/42' });

    const row = await openHandoffFor(ORG, conversationId);
    const [create] = creates(fake);

    expect(JSON.parse(String(create!.init.body))).toEqual({
      ticket: {
        subject: '[TEST] Card not charging',
        comment: { body: 'The card stopped charging after the update.' },
        requester_id: 501,
        status: 'new',
        tags: ['billing_queue', 'vocion-dev'],
        external_id: `vocion-handoff-${row!.idempotencyKey}`,
      },
    });
    expect((create!.init.headers as Record<string, string>)['idempotency-key']).toBe(row!.idempotencyKey);
    expect(row).toMatchObject({ ticketId: 42, ticketStatus: 'new', callerId: 'doc-123', status: 'open' });
  });

  it('gives a second tap the same unsolved ticket and creates nothing', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 42, status: 'new' } } }],
      '/api/v2/tickets/42': [{ status: 200, body: { ticket: { id: 42, status: 'open' } } }],
    });

    await handOffToTicket(tap(conversationId, fake, credentials));
    const second = await handOffToTicket(tap(conversationId, fake, credentials));

    expect(second).toMatchObject({ ticketId: 42, created: false });
    expect(creates(fake)).toHaveLength(1);
  });

  it('opens one ticket when two taps arrive at the same moment', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 42, status: 'new' } } }],
      '/api/v2/tickets/42': [{ status: 200, body: { ticket: { id: 42, status: 'new' } } }],
    });

    const results = await Promise.all([handOffToTicket(tap(conversationId, fake, credentials)), handOffToTicket(tap(conversationId, fake, credentials))]);

    expect(results.map(r => r.ticketId)).toEqual([42, 42]);
    expect(results.filter(r => r.created)).toHaveLength(1);
    expect(creates(fake)).toHaveLength(1);
  });

  it('keeps the hand-off open after a timeout and replays the same body with the same key on the next tap', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [TICKETS]: [
        { status: 200, body: { tickets: [] } },
        new Error('socket hang up'),
        { status: 200, body: { tickets: [] } },
        { status: 201, body: { ticket: { id: 43, status: 'new' } } },
      ],
    });

    const failed = await handOffToTicket(tap(conversationId, fake, credentials)).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(TicketHandoffError);
    expect((failed as TicketHandoffError).retryable).toBe(true);

    const stored = await openHandoffFor(ORG, conversationId);

    expect(stored?.requestBody).toBeTruthy();

    // The retry is a later tap with different wording: the stored body still wins.
    const retried = await handOffToTicket(tap(conversationId, fake, credentials, { ticket: { subject: 'Something else', summary: 'Different words', topic: 'other' } }));

    expect(retried).toMatchObject({ ticketId: 43, created: true });

    const [first, second] = creates(fake);

    expect(second!.init.body).toBe(first!.init.body);
    expect(second!.init.body).toBe(stored!.requestBody);
    expect((second!.init.headers as Record<string, string>)['idempotency-key']).toBe((first!.init.headers as Record<string, string>)['idempotency-key']);
    expect(fake.sentTo(SEARCH)).toHaveLength(1);
  });

  it('finds the ticket an earlier attempt made by its external id instead of creating a second one', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({ [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 503 }, { status: 200, body: { tickets: [{ id: 44, status: 'new' }] } }] });

    await handOffToTicket(tap(conversationId, fake, credentials)).catch(() => undefined);
    const found = await handOffToTicket(tap(conversationId, fake, credentials));

    expect(found).toMatchObject({ ticketId: 44, created: false });
    expect(creates(fake)).toHaveLength(1);
  });

  it.each([
    ['solved', { status: 200, body: { ticket: { id: 42, status: 'solved' } } }, 'solved'],
    ['missing (404)', { status: 404, body: { error: 'RecordNotFound' } }, 'not_found'],
  ])('closes the hand-off and opens a new ticket when the old one is %s', async (_label, answer, closedAs) => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 42, status: 'new' } } }, { status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 60, status: 'new' } } }],
      '/api/v2/tickets/42': [answer as Answer],
    });

    await handOffToTicket(tap(conversationId, fake, credentials));
    const next = await handOffToTicket(tap(conversationId, fake, credentials));

    expect(next).toMatchObject({ ticketId: 60, created: true });

    const rows = await db.select().from(ticketHandoffSchema).where(eq(ticketHandoffSchema.conversationId, conversationId));

    expect(rows.map(r => [r.ticketId, r.status, r.ticketStatus]).sort()).toEqual([[42, 'closed', closedAs], [60, 'open', 'new']]);

    const [first, second] = creates(fake);

    expect((second!.init.headers as Record<string, string>)['idempotency-key']).not.toBe((first!.init.headers as Record<string, string>)['idempotency-key']);
  });

  it('closes the hand-off when Zendesk refuses the create, so the next tap builds a fresh one', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({ [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 422, body: { error: 'RecordInvalid' } }] });

    const failed = await handOffToTicket(tap(conversationId, fake, credentials)).catch((error: unknown) => error);

    expect(failed).toMatchObject({ code: 'ZENDESK_REFUSED', retryable: false });
    // A failed run keeps only its message (`action_run.error`): the action's Try again reads it back from there.
    expect(zendeskCreateTicketAction.retryableFailure?.((failed as Error).message)).toBe(false);
    expect(await openHandoffFor(ORG, conversationId)).toBeNull();
  });

  it('stops without a ticket or any user change when the caller matches a Zendesk agent, and closes the hand-off', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [{ id: 8, role: 'agent' }] } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 42, status: 'new' } } }],
    });

    const failed = await handOffToTicket(tap(conversationId, fake, credentials)).catch((error: unknown) => error);

    expect(failed).toMatchObject({ code: 'REQUESTER_NOT_END_USER', retryable: false });
    expect(zendeskCreateTicketAction.retryableFailure?.((failed as Error).message)).toBe(false);
    expect(creates(fake)).toHaveLength(0);
    expect(fake.sentTo(USERS)).toHaveLength(0);
    expect(new Set(fake.calls.filter(call => !call.url.includes(TOKENS)).map(call => call.init.method ?? 'GET'))).toEqual(new Set(['GET']));
    expect(await openHandoffFor(ORG, conversationId)).toBeNull();
  });

  it('keeps the hand-off open when the requester\'s create times out, and the next tap opens exactly one ticket', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [] } }],
      [USERS]: [new Error('socket hang up'), { status: 201, body: { user: { id: 900, role: 'end-user' } } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 44, status: 'new' } } }],
    });

    const failed = await handOffToTicket(tap(conversationId, fake, credentials)).catch((error: unknown) => error);

    expect(failed).toMatchObject({ code: 'ZENDESK_UNAVAILABLE', retryable: true });
    expect(zendeskCreateTicketAction.retryableFailure?.((failed as Error).message)).toBe(true);

    const open = await openHandoffFor(ORG, conversationId);

    expect(open?.requestBody).toBeNull();

    const retried = await handOffToTicket(tap(conversationId, fake, credentials));

    expect(retried).toMatchObject({ ticketId: 44, created: true });
    expect(creates(fake)).toHaveLength(1);
    expect(JSON.parse(String(creates(fake)[0]!.init.body)).ticket.requester_id).toBe(900);
  });

  it('closes the hand-off without a ticket when Zendesk refuses the requester\'s create', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [] } }],
      [USERS]: [{ status: 422, body: { error: 'RecordInvalid' } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }],
    });

    const failed = await handOffToTicket(tap(conversationId, fake, credentials)).catch((error: unknown) => error);

    expect(failed).toMatchObject({ code: 'ZENDESK_REFUSED', retryable: false });
    expect(zendeskCreateTicketAction.retryableFailure?.((failed as Error).message)).toBe(false);
    // A refused body is not a sign-in problem: no kind, so nobody is sent to reconnect.
    expect(zendeskCreateTicketAction.failureKind?.((failed as Error).message)).toBeNull();
    expect(creates(fake)).toHaveLength(0);
    expect(await openHandoffFor(ORG, conversationId)).toBeNull();
  });

  it('keeps the hand-off open when Zendesk refuses a read, because an earlier create may have gone through', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({ [TICKETS]: [{ status: 403, body: { error: 'Forbidden' } }] });

    const failed = await handOffToTicket(tap(conversationId, fake, credentials)).catch((error: unknown) => error);

    // A refused sign-in is its own kind, so the person is told the connection
    // needs an admin, not only that it failed.
    expect(failed).toMatchObject({ code: 'ZENDESK_NOT_AUTHORIZED', retryable: false });
    expect(zendeskCreateTicketAction.failureKind?.((failed as Error).message)).toBe('not_authorized');
    expect(zendeskCreateTicketAction.retryableFailure?.((failed as Error).message)).toBe(false);
    expect((await openHandoffFor(ORG, conversationId))?.requestBody).toBeTruthy();
    expect(creates(fake)).toHaveLength(0);
  });

  it('reads a hand-off that waited out another tap\'s lock as safe to try again', () => {
    const busy = new TicketHandoffError('HANDOFF_BUSY', handoffBusyMessage(7));

    expect(busy.retryable).toBe(true);
    expect(zendeskCreateTicketAction.retryableFailure?.(busy.message)).toBe(true);
  });

  it('refuses a different end user\'s tap on a conversation whose ticket is still open', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 42, status: 'new' } } }],
      '/api/v2/tickets/42': [{ status: 200, body: { ticket: { id: 42, status: 'open' } } }],
    });

    await handOffToTicket(tap(conversationId, fake, credentials));
    const other = await handOffToTicket(tap(conversationId, fake, credentials, { caller: { id: 'doc-999', name: 'Sam Other', email: 'sam@example.com' } })).catch((error: unknown) => error);

    expect(other).toMatchObject({ code: 'CALLER_MISMATCH' });
    expect(creates(fake)).toHaveLength(1);
  });
});

describe('handOffToTicket for a workspace member\'s test', () => {
  const MEMBER = { id: 'member:usr-lili', name: 'Lili Example', email: 'lili@northwind.example' };
  const PRODUCTION_SETTINGS = zendeskTicketSettingsSchema.parse({ topicTags: { billing: 'billing_queue' }, fallbackTopicTag: 'else', tags: ['vocion'] });

  it('files a name-only end user\'s ticket as an end user\'s, for a Zendesk user made with no email, never as a member\'s test', async () => {
    const conversationId = await newConversation();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [] } }],
      [USERS]: [{ status: 201, body: { user: { id: 902, role: 'end-user' } } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 62, status: 'new' } } }],
    });

    const done = await handOffToTicket(tap(conversationId, fake, freshClient(), { caller: { id: 'doc-456', name: 'Casey Example' }, settings: PRODUCTION_SETTINGS }));
    const made = JSON.parse(String(fake.sentTo(USERS)[0]!.init.body));
    const sent = JSON.parse(String(creates(fake)[0]!.init.body)).ticket;

    expect(done).toMatchObject({ ticketId: 62, created: true });
    expect(made).toEqual({ user: { name: 'Casey Example', external_id: 'doc-456', role: 'end-user' } });
    expect(sent.requester_id).toBe(902);
    expect(sent.subject).not.toContain('[TEST]');
    expect(sent.tags).not.toContain('vocion-test');
    expect(await openHandoffFor(ORG, conversationId)).toMatchObject({ callerId: 'doc-456', ticketId: 62 });
  });

  it('files the ticket for the member even though they are a Zendesk agent, marked [TEST] and tagged vocion-test on a workspace with no test marking of its own', async () => {
    const conversationId = await newConversation();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [{ id: 8, role: 'agent', email: 'lili@northwind.example' }] } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 61, status: 'new' } } }],
    });

    const done = await handOffToTicket(tap(conversationId, fake, freshClient(), { caller: MEMBER, memberTest: true, settings: PRODUCTION_SETTINGS }));

    expect(done).toMatchObject({ ticketId: 61, created: true });
    expect(creates(fake)).toHaveLength(1);

    const sent = JSON.parse(String(creates(fake)[0]!.init.body)).ticket;

    expect(sent).toMatchObject({ subject: '[TEST] Card not charging', requester_id: 8, tags: ['billing_queue', 'vocion', 'vocion-test'] });
    // The agent's Zendesk account is only read: no user is made or changed.
    expect(fake.sentTo(USERS)).toHaveLength(0);
    expect(await openHandoffFor(ORG, conversationId)).toMatchObject({ callerId: 'member:usr-lili', ticketId: 61 });
  });

  it('still refuses an end user\'s tap that matches the same Zendesk agent', async () => {
    const conversationId = await newConversation();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [{ id: 8, role: 'agent', email: 'lili@northwind.example' }] } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 62, status: 'new' } } }],
    });

    const failed = await handOffToTicket(tap(conversationId, fake, freshClient(), { caller: MEMBER, settings: PRODUCTION_SETTINGS })).catch((error: unknown) => error);

    expect(failed).toMatchObject({ code: 'REQUESTER_NOT_END_USER', retryable: false });
    expect(creates(fake)).toHaveLength(0);
  });

  it('refuses a second member\'s test in a conversation whose test ticket is still open, and creates nothing more', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [{ id: 8, role: 'agent', email: 'lili@northwind.example' }] } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 64, status: 'new' } } }],
      '/api/v2/tickets/64': [{ status: 200, body: { ticket: { id: 64, status: 'open' } } }],
    });

    await handOffToTicket(tap(conversationId, fake, credentials, { caller: MEMBER, memberTest: true }));
    const other = await handOffToTicket(tap(conversationId, fake, credentials, { caller: { id: 'member:usr-sam', name: 'Sam Parry', email: 'sam@northwind.example' }, memberTest: true })).catch((error: unknown) => error);

    expect(other).toMatchObject({ code: 'CALLER_MISMATCH', retryable: false });
    expect((other as Error).message).toContain('a different person');
    expect(creates(fake)).toHaveLength(1);
  });

  it('gives the member the same ticket back on a second run while it is unsolved', async () => {
    const conversationId = await newConversation();
    const credentials = freshClient();
    const fake = zendesk({
      [SEARCH]: [{ status: 200, body: { users: [{ id: 8, role: 'agent', email: 'lili@northwind.example' }] } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 63, status: 'new' } } }],
      '/api/v2/tickets/63': [{ status: 200, body: { ticket: { id: 63, status: 'open' } } }],
    });

    await handOffToTicket(tap(conversationId, fake, credentials, { caller: MEMBER, memberTest: true }));
    const again = await handOffToTicket(tap(conversationId, fake, credentials, { caller: MEMBER, memberTest: true }));

    expect(again).toMatchObject({ ticketId: 63, created: false });
    expect(creates(fake)).toHaveLength(1);
  });
});

describe('conversationForTicket', () => {
  it('finds the conversation a ticket was opened for', async () => {
    const conversationId = await newConversation();
    const fake = zendesk({ [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 77, status: 'new' } } }] });

    await handOffToTicket(tap(conversationId, fake, freshClient()));

    expect(await conversationForTicket(ORG, 'zendesk', 77)).toBe(conversationId);
    expect(await conversationForTicket(ORG, 'zendesk', 78)).toBeNull();
  });
});

describe('zendeskTopicGuide', () => {
  it('names every topic the workspace routes, so a Talk to a person write can pick one that reaches its queue', async () => {
    await db.insert(knowledgeSourceSchema).values({ orgId: 'org_topics_named', slug: 'zendesk', configJson: { tickets: { topicTags: { 'billing': 'billing_queue', 'tee times': 'tee_queue' }, fallbackTopicTag: 'else' } } });

    const guide = await zendeskTopicGuide('org_topics_named');

    expect(guide).toContain('exactly one of "billing", "tee times"');
    expect(guide).toContain('fallback topic tag');
  });

  it('gives no guide when the workspace routes no topics, so the writer is not told to pick from an empty list', async () => {
    await db.insert(knowledgeSourceSchema).values({ orgId: 'org_topics_none', slug: 'zendesk', configJson: { tickets: { fallbackTopicTag: 'else' } } });

    expect(await zendeskTopicGuide('org_topics_none')).toBeNull();
  });

  it('never reads another workspace\'s topics', async () => {
    await db.insert(knowledgeSourceSchema).values({ orgId: 'org_topics_other', slug: 'zendesk', configJson: { tickets: { topicTags: { refunds: 'refund_queue' }, fallbackTopicTag: 'else' } } });

    expect(await zendeskTopicGuide('org_topics_missing')).toBeNull();
  });
});
