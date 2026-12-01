#!/usr/bin/env tsx
/**
 * Seeds what `zendesk-member-test-ticket.spec.ts` needs in the workspace of
 * the member it signs in as: a `zendesk` source with ticket and Help Center
 * settings but NO credential, a support agent, a conversation, and one
 * `zendesk.create_ticket` run the agent proposed there that is waiting for a
 * person. No end user is on the run, exactly like a ticket the agent offers in
 * the dashboard's own chat.
 *
 * The source has no credential on purpose. With none stored, the action stops
 * before its first Zendesk call, so the spec can approve the run in a real
 * browser without anything leaving the machine.
 *
 * Usage: tsx e2e/credentials/support/seed-member-test-ticket.ts --email <member email> --subject <ticket subject> [--runs-itself]
 * Prints one JSON line on stdout: { orgId, runId, conversationId }.
 */
import process from 'node:process';
import { and, eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { accountMembershipSchema, actionRunSchema, agentSchema, askSchema, autonomyPolicySchema, knowledgeSourceSchema, projectSchema, ticketHandoffSchema, userSchema } from '@/models/Schema';
import { proposeAction } from '@/services/ActionService';
import { createConversation } from '@/services/ConversationService';
import 'dotenv/config';

const ACTION_ID = 'zendesk.create_ticket';
const AGENT_SLUG = 'support-lead';
const SOURCE_SLUG = 'zendesk';

/**
 * The value after a `--flag` on the command line.
 * @param flag - The flag, like `--email`.
 */
function argumentAfter(flag: string): string {
  const at = process.argv.indexOf(flag);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (!value) {
    throw new Error(`Missing ${flag}.`);
  }
  return value;
}

/**
 * The default workspace of the Org this member belongs to.
 * @param email - The member's sign-in email.
 */
async function workspaceOf(email: string): Promise<string> {
  const [row] = await db
    .select({ orgId: projectSchema.id })
    .from(userSchema)
    .innerJoin(accountMembershipSchema, eq(accountMembershipSchema.userId, userSchema.id))
    .innerJoin(projectSchema, eq(projectSchema.accountId, accountMembershipSchema.accountId))
    .where(and(eq(userSchema.email, email), eq(projectSchema.slug, 'default')))
    .limit(1);
  if (!row) {
    throw new Error(`No default workspace found for ${email}. Create the user first.`);
  }
  return row.orgId;
}

/**
 * Remove what an earlier run of this script left in the workspace, so each
 * run starts with one waiting ticket and no hand-off.
 * @param orgId - The workspace.
 */
async function clearEarlierRun(orgId: string): Promise<void> {
  await db.delete(ticketHandoffSchema).where(eq(ticketHandoffSchema.orgId, orgId));
  await db.delete(askSchema).where(eq(askSchema.orgId, orgId));
  await db.delete(actionRunSchema).where(and(eq(actionRunSchema.orgId, orgId), eq(actionRunSchema.actionId, ACTION_ID)));
  await db.delete(autonomyPolicySchema).where(and(eq(autonomyPolicySchema.orgId, orgId), eq(autonomyPolicySchema.actionId, ACTION_ID)));
  await db.delete(knowledgeSourceSchema).where(and(eq(knowledgeSourceSchema.orgId, orgId), eq(knowledgeSourceSchema.slug, SOURCE_SLUG)));
  await db.delete(agentSchema).where(and(eq(agentSchema.orgId, orgId), eq(agentSchema.slug, AGENT_SLUG)));
}

/**
 * Seed the workspace and propose the ticket.
 */
async function main(): Promise<void> {
  const orgId = await workspaceOf(argumentAfter('--email'));
  const subject = argumentAfter('--subject');
  await clearEarlierRun(orgId);

  await db.insert(agentSchema).values({ orgId, slug: AGENT_SLUG, name: 'Support lead', systemPrompt: 'You lead support.', description: 'Answers customers.', handles: ['support'] });
  await db.insert(knowledgeSourceSchema).values({
    orgId,
    slug: SOURCE_SLUG,
    configJson: {
      tickets: { topicTags: { billing: 'billing_queue' }, fallbackTopicTag: 'else', tags: ['vocion'] },
      helpCenter: { host: 'https://help.example.com', locale: 'en-us' },
    },
  });
  // The ticket waits for a person: the member's Approve is what runs it.
  // `--runs-itself` is the chat spec's workspace: the rung runs the agent's own
  // recommendation at once, as a live workspace's trust rule does.
  const runsItself = process.argv.includes('--runs-itself');
  await db.insert(autonomyPolicySchema).values({ orgId, actionId: ACTION_ID, rung: runsItself ? 'execute-within-bounds' : 'execute-with-approval', riskTier: 'low', minConfidence: 0.5, source: 'trust.yaml' });

  if (runsItself) {
    // The ticket is asked for in a real chat turn, so nothing is proposed here.
    process.stdout.write(`${JSON.stringify({ orgId })}\n`);
    return;
  }

  const conversation = await createConversation({ orgId, agentSlug: AGENT_SLUG });
  const proposed = await proposeAction({
    orgId,
    actionId: ACTION_ID,
    input: { subject, summary: 'They asked to talk to a person about a card that stopped charging.', topic: 'Billing' },
    principal: { kind: 'agent', id: `agent:${AGENT_SLUG}`, scope: { orgId }, grants: ['*'], autonomy: 2 },
    invokedBy: `agent:${AGENT_SLUG}`,
    origin: { conversationId: conversation.id, byPerson: false },
    proposal: { confidence: 0.9, rationale: 'They asked for a person.', agentSlug: AGENT_SLUG, suggestedDecision: null, suggestedDecisionReason: null },
  });
  console.error(`[seed-member-test-ticket] run ${proposed.runId} is ${proposed.status} in ${orgId}`);

  process.stdout.write(`${JSON.stringify({ orgId, runId: proposed.runId, conversationId: conversation.id })}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[seed-member-test-ticket] failed', error);
    process.exit(1);
  });
