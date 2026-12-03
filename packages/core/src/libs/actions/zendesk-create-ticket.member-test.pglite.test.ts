/**
 * A workspace member tries the Zendesk hand-off from the Vocion dashboard,
 * whole: the agent's proposal in the member's own dashboard conversation
 * (`proposeAction`) waits for a person, the member approves it
 * (`executeAction` with `reviewedBy`, what the dashboard's Approve does), and
 * the REAL `zendesk.create_ticket` action files the ticket through
 * `handOffToTicket` and the Zendesk client, against a real (PGlite) database.
 *
 * The rule under test: a run with no end user behind it is filed for the
 * signed-in member who ran it, always marked as a test, and only for a member
 * of this workspace's Org. An end user's run keeps every rule it had.
 *
 * Only Zendesk's network is faked (`FakeZendesk` behind a stubbed global
 * `fetch`, since the action passes the client no deps). Off the path, adoption
 * tracking and the budget service are stubbed no-ops, and the vault's cipher
 * key is a fixed test key, as in `talk-to-a-person.zendesk.test.ts`.
 */
import type { Answer } from '@/libs/zendesk/fakeZendesk';
import type { Principal } from '@/services/authz';
import { Buffer } from 'node:buffer';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let testDekId = 0;
const VAULT_TEST_KEY = Buffer.alloc(32, 9);

vi.mock('@/libs/DB');
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));
vi.mock('@/services/BudgetService', () => ({
  preflightCheck: vi.fn(async () => ({ ok: true })),
  chargeUsage: vi.fn(async () => {}),
}));
// The credential vault with a fixed AES key, so a stored credential round-trips without env key material.
vi.mock('@/libs/crypto/credentialVault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/crypto/credentialVault')>();
  return {
    ...actual,
    buildCredentialVault: () => ({
      kind: 'local' as const,
      async encrypt(_orgId: string, plaintext: Buffer) {
        const { ciphertext, nonce, authTag } = actual.aesEncrypt(VAULT_TEST_KEY, plaintext);
        return { ciphertext: ciphertext.toString('base64'), nonce: nonce.toString('base64'), authTag: authTag.toString('base64'), dekId: testDekId };
      },
      async decrypt(_orgId: string, ciphertext: string, nonce: string, authTag: string) {
        return actual.aesDecrypt(VAULT_TEST_KEY, Buffer.from(ciphertext, 'base64'), Buffer.from(nonce, 'base64'), Buffer.from(authTag, 'base64'));
      },
    }),
  };
});

const { db } = await import('@/libs/DB');
const { eq } = await import('drizzle-orm');
const { FakeZendesk, tokenAnswer } = await import('@/libs/zendesk/fakeZendesk');
const { accountMembershipSchema, actionRunSchema, askSchema, agentSchema, autonomyPolicySchema, conversationMessageSchema, conversationSchema, knowledgeSourceSchema, projectSchema, sourceCredentialSchema, sourceDekSchema, sourceInstallSchema, tenantAccountSchema, ticketHandoffSchema, trustRuleSchema, userSchema } = await import('@/models/Schema');
const { executeAction, proposeAction } = await import('@/services/ActionService');
const { decideAsk } = await import('@/services/AskService');
const { createConversation } = await import('@/services/ConversationService');
const { raiseDecision } = await import('@/services/decisions/DecisionService');
const { ensureInstall, storeCredential } = await import('@/services/SourceCredentialService');
const { workspaceMemberTesting } = await import('./zendesk-create-ticket');

const ORG = 'org_member_test_ticket';
const ACCOUNT = 'acct_member_test_ticket';
const OTHER_ACCOUNT = 'acct_member_test_other';
const ACTION_ID = 'zendesk.create_ticket';
const TOKENS = '/oauth/tokens';
const SEARCH = '/api/v2/users/search';
const USERS = '/api/v2/users';
const TICKETS = '/api/v2/tickets';
/** A member of this workspace's Org, who is also an agent in its Zendesk. */
const MEMBER = { id: 'usr-lili', name: 'Lili Example', email: 'lili@northwind.example' };
/** A member with no name on their profile. */
const NAMELESS = { id: 'usr-noname', email: 'noname@northwind.example' };
/** A real user of the app, but a member of a different Org. */
const OUTSIDER = { id: 'usr-outsider', name: 'Rowan Pike', email: 'rowan@tideline.example' };
const END_USER = { id: 'app-user-42', name: 'Dana Reyes', email: 'dana@example.com' };
const TICKET = { subject: 'Card stopped charging', summary: 'The card stopped charging after Tuesday\'s update and they want a person to look.', topic: 'Billing' };
const AGENT: Principal = { kind: 'agent', id: 'agent:support-lead', scope: { orgId: ORG }, grants: ['*'], autonomy: 2 };

let clientCount = 0;

/**
 * Send the action client's global `fetch` to the fake, since the action passes no deps.
 * @param fake - The fake Zendesk.
 */
function routeFetchTo(fake: InstanceType<typeof FakeZendesk>): void {
  vi.stubGlobal('fetch', fake.send.bind(fake));
}

/**
 * A fake Zendesk whose users search answers these users, with one ticket lookup that finds nothing and one create.
 * @param users - What every users search answers.
 * @param ticketId - The id the create answers with.
 */
function zendeskKnowing(users: Array<Record<string, unknown>>, ticketId: number): InstanceType<typeof FakeZendesk> {
  const search: Answer = { status: 200, body: { users } };
  return new FakeZendesk({
    [TOKENS]: [tokenAnswer('tok-1')],
    [SEARCH]: [search],
    [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: ticketId, status: 'new' } } }],
  });
}

/**
 * The ticket creates (POSTs) the fake received, as the `ticket` each one sent.
 * @param fake - The fake Zendesk.
 */
function ticketsSentTo(fake: InstanceType<typeof FakeZendesk>): Array<Record<string, unknown>> {
  const sent: Array<Record<string, unknown>> = [];
  for (const call of fake.sentTo(TICKETS)) {
    if (call.init.method === 'POST') {
      sent.push((JSON.parse(String(call.init.body)) as { ticket: Record<string, unknown> }).ticket);
    }
  }
  return sent;
}

/** Delete every row these tests write, children first. */
async function clearRows(): Promise<void> {
  await db.delete(ticketHandoffSchema);
  await db.delete(askSchema);
  await db.delete(actionRunSchema);
  await db.delete(autonomyPolicySchema);
  await db.delete(trustRuleSchema);
  await db.delete(conversationMessageSchema);
  await db.delete(conversationSchema);
  await db.delete(agentSchema);
  await db.delete(knowledgeSourceSchema);
  await db.delete(sourceCredentialSchema);
  await db.delete(sourceInstallSchema);
  await db.delete(sourceDekSchema);
  await db.delete(accountMembershipSchema);
  await db.delete(userSchema);
  await db.delete(projectSchema);
  await db.delete(tenantAccountSchema);
}

/**
 * The workspace: its Org with two members, another Org with one, an agent,
 * and the zendesk source with a credential and PRODUCTION-style settings (no
 * subject prefix, no test tag), so any test marking on a ticket came from the
 * member rule and not from the source.
 */
async function seedWorkspace(): Promise<void> {
  await db.insert(tenantAccountSchema).values([{ id: ACCOUNT, name: 'Northwind', slug: 'northwind-member-test' }, { id: OTHER_ACCOUNT, name: 'Tideline', slug: 'tideline-member-test' }]);
  await db.insert(projectSchema).values({ id: ORG, accountId: ACCOUNT, slug: 'northwind-member-test', name: 'Northwind' });
  await db.insert(userSchema).values([MEMBER, NAMELESS, OUTSIDER]);
  await db.insert(accountMembershipSchema).values([
    { accountId: ACCOUNT, userId: MEMBER.id, role: 'member' },
    { accountId: ACCOUNT, userId: NAMELESS.id, role: 'admin' },
    { accountId: OTHER_ACCOUNT, userId: OUTSIDER.id, role: 'admin' },
  ]);
  await db.insert(agentSchema).values({ orgId: ORG, slug: 'support-lead', name: 'Support lead', systemPrompt: 'You lead support.', description: 'Answers customers.', handles: ['support'] });
  await db.insert(knowledgeSourceSchema).values({
    orgId: ORG,
    slug: 'zendesk',
    configJson: {
      tickets: { topicTags: { billing: 'billing_queue' }, fallbackTopicTag: 'else', tags: ['vocion'] },
      helpCenter: { host: 'https://help.example.com', locale: 'en-us' },
    },
  });
  const [dek] = await db.insert(sourceDekSchema).values({ orgId: ORG, wrappedDek: 'test', algorithm: 'AES_256_GCM' }).returning({ id: sourceDekSchema.id });
  testDekId = dek!.id;
  // A client no other test used, so the Zendesk client's token cache starts empty.
  clientCount += 1;
  const installId = await ensureInstall(ORG, 'zendesk');
  await storeCredential({ orgId: ORG, installId, displayName: 'zendesk credential', raw: { subdomain: 'acme', clientId: `vocion-member-test-${clientCount}`, clientSecret: 'fixture-secret-0004' } });
  // The ticket waits for a person: the member's approval is what runs it.
  await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: ACTION_ID, rung: 'execute-with-approval', riskTier: 'low', minConfidence: 0.5, source: 'trust.yaml' });
}

/**
 * The agent proposes the ticket in a person's dashboard conversation, as the
 * `propose_action` tool does (`services/agents/tools/proposeAction.ts`): no
 * end user is on the run, only the conversation and whose turn it was.
 * @param turnOf - The user id of the person whose turn it was.
 * @returns The waiting run's id and its conversation.
 */
async function agentProposesInDashboardChat(turnOf: string): Promise<{ runId: number; conversationId: number }> {
  const conversation = await createConversation({ orgId: ORG, agentSlug: 'support-lead' });
  const proposed = await proposeAction({
    orgId: ORG,
    actionId: ACTION_ID,
    input: TICKET,
    principal: AGENT,
    invokedBy: 'agent:support-lead',
    origin: { conversationId: conversation.id, userId: turnOf, byPerson: false },
    proposal: { confidence: 0.9, rationale: 'They asked for a person.', agentSlug: 'support-lead', suggestedDecision: null, suggestedDecisionReason: null },
  });
  return { runId: proposed.runId, conversationId: conversation.id };
}

/**
 * The conversation's hand-off row.
 * @param conversationId - The conversation.
 */
async function handoffFor(conversationId: number) {
  const [row] = await db.select().from(ticketHandoffSchema).where(eq(ticketHandoffSchema.conversationId, conversationId));
  return row;
}

beforeEach(async () => {
  await clearRows();
  await seedWorkspace();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await clearRows();
});

describe('a workspace member tests zendesk.create_ticket from the dashboard', () => {
  it('files the ticket under the approving member\'s own Zendesk agent account, marked [TEST] and tagged vocion-test on a production-style source', async () => {
    const { runId, conversationId } = await agentProposesInDashboardChat(MEMBER.id);
    const fake = zendeskKnowing([{ id: 8, role: 'agent', email: MEMBER.email }], 71);
    routeFetchTo(fake);

    const ran = await executeAction(runId, ORG, { reviewedBy: MEMBER.id });

    expect(ran).toMatchObject({ status: 'done', result: { ticketId: 71, created: true, requestUrl: 'https://help.example.com/hc/en-us/requests/71' } });
    // The Done line's link: the person who asked can open the ticket themselves.
    expect(ran.result?.receipt).toEqual({ text: 'Ticket opened', href: 'https://help.example.com/hc/en-us/requests/71', linkLabel: 'Ticket #71' });

    const handoff = await handoffFor(conversationId);

    expect(ticketsSentTo(fake)).toEqual([{
      subject: '[TEST] Card stopped charging',
      comment: { body: TICKET.summary },
      requester_id: 8,
      status: 'new',
      tags: ['billing_queue', 'vocion', 'vocion-test'],
      external_id: `vocion-handoff-${handoff!.idempotencyKey}`,
    }]);
    // The member's Zendesk account is only read: no user is made or changed.
    expect(fake.sentTo(USERS)).toHaveLength(0);
    expect(handoff).toMatchObject({ orgId: ORG, conversationId, callerId: `member:${MEMBER.id}`, ticketId: 71, status: 'open' });
  });

  it('links the ticket on the Help Center\'s own domain even when the source reads signed in (helpCenter.access: all), because a golfer opens that link', async () => {
    await db.update(knowledgeSourceSchema).set({
      configJson: {
        tickets: { topicTags: { billing: 'billing_queue' }, fallbackTopicTag: 'else', tags: ['vocion'] },
        helpCenter: { host: 'https://help.example.com', locale: 'en-us', access: 'all' },
      },
    }).where(eq(knowledgeSourceSchema.orgId, ORG));
    const { runId } = await agentProposesInDashboardChat(MEMBER.id);
    const fake = zendeskKnowing([{ id: 8, role: 'agent', email: MEMBER.email }], 74);
    routeFetchTo(fake);

    const ran = await executeAction(runId, ORG, { reviewedBy: MEMBER.id });

    expect(ran).toMatchObject({ status: 'done', result: { ticketId: 74, requestUrl: 'https://help.example.com/hc/en-us/requests/74' } });
  });

  it('makes a Zendesk end user from the member\'s own name and email when Zendesk does not know them', async () => {
    const { runId } = await agentProposesInDashboardChat(MEMBER.id);
    const fake = new FakeZendesk({
      [TOKENS]: [tokenAnswer('tok-1')],
      [SEARCH]: [{ status: 200, body: { users: [] } }],
      [USERS]: [{ status: 201, body: { user: { id: 905, role: 'end-user' } } }],
      [TICKETS]: [{ status: 200, body: { tickets: [] } }, { status: 201, body: { ticket: { id: 72, status: 'new' } } }],
    });
    routeFetchTo(fake);

    const ran = await executeAction(runId, ORG, { reviewedBy: MEMBER.id });

    expect(ran).toMatchObject({ status: 'done', result: { ticketId: 72 } });
    expect(JSON.parse(String(fake.sentTo(USERS)[0]!.init.body))).toEqual({ user: { name: 'Lili Example', email: 'lili@northwind.example', role: 'end-user' } });
    expect(ticketsSentTo(fake)[0]).toMatchObject({ requester_id: 905, subject: '[TEST] Card stopped charging' });
  });

  it('refuses a run approved by someone who is not a member of this workspace\'s Org, and calls Zendesk for nothing', async () => {
    const { runId, conversationId } = await agentProposesInDashboardChat(OUTSIDER.id);
    const fake = zendeskKnowing([{ id: 8, role: 'agent', email: OUTSIDER.email }], 73);
    routeFetchTo(fake);

    const ran = await executeAction(runId, ORG, { reviewedBy: OUTSIDER.id });

    expect(ran.status).toBe('failed');
    expect(ran.error).toContain('This run has neither.');
    expect(fake.calls).toHaveLength(0);
    expect(await handoffFor(conversationId)).toBeUndefined();
  });

  it('files the ticket for the member whose conversation it is when the agent\'s own recommendation ran with no person approving it', async () => {
    const { runId, conversationId } = await agentProposesInDashboardChat(MEMBER.id);
    const fake = zendeskKnowing([{ id: 8, role: 'agent', email: MEMBER.email }], 75);
    routeFetchTo(fake);

    const ran = await executeAction(runId, ORG, { reviewedBy: 'agent:support-lead' });

    expect(ran.status).toBe('done');
    expect(ticketsSentTo(fake)).toHaveLength(1);
    expect(ticketsSentTo(fake)[0]).toMatchObject({ requester_id: 8, subject: expect.stringMatching(/^\[TEST\] /), tags: expect.arrayContaining(['vocion-test']) });
    expect(await handoffFor(conversationId)).toMatchObject({ callerId: `member:${MEMBER.id}`, ticketId: 75 });
  });

  it('files the ticket for the member who pressed Allow once on the approval card in their conversation', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'support-lead' });
    await raiseDecision({
      orgId: ORG,
      conversationId: conversation.id,
      ownerUserId: MEMBER.id,
      agentSlug: 'support-lead',
      kind: 'approval',
      question: 'Create a ticket',
      options: [{ id: 'allow', label: 'Allow once', action: { id: ACTION_ID, input: TICKET } }, { id: 'deny', label: 'Deny' }],
    });
    const [card] = await db.select().from(askSchema).where(eq(askSchema.conversationId, conversation.id));
    const fake = zendeskKnowing([{ id: 8, role: 'agent', email: MEMBER.email }], 76);
    routeFetchTo(fake);

    await decideAsk({ orgId: ORG, id: card!.id, decision: 'allow', decidedBy: MEMBER.id, chosenOptionIds: ['allow'] });

    expect(ticketsSentTo(fake)).toHaveLength(1);
    expect(ticketsSentTo(fake)[0]).toMatchObject({ requester_id: 8, subject: expect.stringMatching(/^\[TEST\] /), tags: expect.arrayContaining(['vocion-test']) });
    expect(await handoffFor(conversation.id)).toMatchObject({ callerId: `member:${MEMBER.id}`, ticketId: 76 });
  });

  it('refuses a run no person stands behind: an agent\'s schedule proposed it and a machine approved it', async () => {
    const { runId } = await agentProposesInDashboardChat('agent:support-lead');
    const fake = zendeskKnowing([], 74);
    routeFetchTo(fake);

    const ran = await executeAction(runId, ORG, { reviewedBy: 'agent:support-lead' });

    expect(ran.status).toBe('failed');
    expect(ran.error).toContain('This run has neither.');
    expect(ticketsSentTo(fake)).toHaveLength(0);
  });
});

describe('workspaceMemberTesting', () => {
  it('names the approving member with their profile name and email', async () => {
    expect(await workspaceMemberTesting({ orgId: ORG, reviewedBy: MEMBER.id })).toEqual({ id: 'member:usr-lili', name: 'Lili Example', email: 'lili@northwind.example' });
  });

  it('names the person whose own turn asked for it when nobody approved it', async () => {
    expect(await workspaceMemberTesting({ orgId: ORG, origin: { userId: MEMBER.id, byPerson: true } })).toMatchObject({ id: 'member:usr-lili', email: MEMBER.email });
  });

  it('names the member whose conversation the agent proposed it in, even though the agent proposed it on its own', async () => {
    expect(await workspaceMemberTesting({ orgId: ORG, origin: { conversationId: 4, userId: MEMBER.id, byPerson: false } })).toMatchObject({ id: 'member:usr-lili', email: MEMBER.email });
  });

  it('does not take a person named on a run that has no conversation and that they neither asked for nor approved', async () => {
    expect(await workspaceMemberTesting({ orgId: ORG, origin: { userId: MEMBER.id, byPerson: false } })).toBeNull();
  });

  it('does not take a conversation whose turn belonged to a schedule, not a person', async () => {
    expect(await workspaceMemberTesting({ orgId: ORG, origin: { conversationId: 4, userId: 'scheduled', byPerson: false } })).toBeNull();
  });

  it('files a member with no profile name under their email', async () => {
    expect(await workspaceMemberTesting({ orgId: ORG, reviewedBy: NAMELESS.id })).toEqual({ id: `member:${NAMELESS.id}`, name: NAMELESS.email, email: NAMELESS.email });
  });

  it.each([
    ['a member of another Org', OUTSIDER.id],
    ['an API token', 'token:t1'],
    ['an agent', 'agent:support-lead'],
    ['an id no user has', 'usr-nobody'],
  ])('answers null for %s', async (_label, reviewedBy) => {
    expect(await workspaceMemberTesting({ orgId: ORG, reviewedBy })).toBeNull();
  });

  it('answers null for a workspace that does not exist', async () => {
    expect(await workspaceMemberTesting({ orgId: 'org_missing', reviewedBy: MEMBER.id })).toBeNull();
  });
});

describe('an end user\'s run is unchanged by the member rule', () => {
  it('still refuses an end user who matches a Zendesk agent, even when a workspace member approved the held run', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'support-lead' });
    const proposed = await proposeAction({
      orgId: ORG,
      actionId: ACTION_ID,
      input: TICKET,
      principal: AGENT,
      invokedBy: 'agent:support-lead',
      origin: { conversationId: conversation.id, userId: 'token:t1', byPerson: false, caller: END_USER },
      proposal: { confidence: 0.9, agentSlug: 'support-lead', suggestedDecision: null, suggestedDecisionReason: null },
    });
    const fake = zendeskKnowing([{ id: 8, role: 'agent', email: END_USER.email }], 75);
    routeFetchTo(fake);

    const ran = await executeAction(proposed.runId, ORG, { reviewedBy: MEMBER.id });

    expect(ran.status).toBe('failed');
    expect(ran.error).toContain('is not an end user');
    expect(ticketsSentTo(fake)).toHaveLength(0);
  });

  it('files an end user\'s ticket with the source\'s own subject and tags and no test marking, even when a workspace member approved it', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'support-lead' });
    const proposed = await proposeAction({
      orgId: ORG,
      actionId: ACTION_ID,
      input: TICKET,
      principal: AGENT,
      invokedBy: 'agent:support-lead',
      origin: { conversationId: conversation.id, userId: 'token:t1', byPerson: false, caller: END_USER },
      proposal: { confidence: 0.9, agentSlug: 'support-lead', suggestedDecision: null, suggestedDecisionReason: null },
    });
    const fake = zendeskKnowing([{ id: 501, role: 'end-user', email: END_USER.email }], 76);
    routeFetchTo(fake);

    const ran = await executeAction(proposed.runId, ORG, { reviewedBy: MEMBER.id });

    expect(ran).toMatchObject({ status: 'done', result: { ticketId: 76 } });
    expect(ticketsSentTo(fake)[0]).toMatchObject({ subject: 'Card stopped charging', requester_id: 501, tags: ['billing_queue', 'vocion'] });
    expect(await handoffFor(conversation.id)).toMatchObject({ callerId: END_USER.id });
  });
});
