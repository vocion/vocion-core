/**
 * `POST /api/internal/agent-tools` tells the AgentCore container which cards
 * end its turn (`handedOff`, `services/agents/handOff.ts`).
 *
 * The container runs no tools; it hears what a card means only from this
 * response. A card put up for someone reading the turn as it happens ends the
 * turn before the container's next model call; without the field the container
 * talks on under the card. Real claim, real tool, real rows in PGlite.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');

const { db } = await import('@/libs/DB');
const { agentSchema } = await import('@/models/Schema');
const { signClaim } = await import('@/services/agents/claims');
const { POST } = await import('./route');

const ORG = 'org_agent_tools_route';

/** A ticket card: an action an app's end user may run from a card, and one Review can decide too. */
const TICKET_CARD = {
  action_id: 'zendesk.create_ticket',
  action_input: { subject: 'Charged twice this month', summary: 'Asks for a refund of a second charge.', topic: 'billing' },
  label: 'Create a ticket',
  rationale: 'A refund needs a person who can see the account.',
  confidence: 0.9,
};

/**
 * One tool call from the container, under a claim core signed for the turn.
 * @param claim - What the claim carries beyond the org and the agent.
 */
async function callRecommendAction(claim: Record<string, unknown>): Promise<{ output: string; events: Array<{ type: string }>; handedOff?: string[] }> {
  const token = signClaim({ orgId: ORG, agentSlug: 'support-lead', ...claim });
  const response = await POST(new Request('http://localhost/api/internal/agent-tools', {
    method: 'POST',
    headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ tool: 'recommend_action', input: TICKET_CARD }),
  }) as never);

  expect(response.status).toBe(200);

  return response.json();
}

beforeEach(async () => {
  process.env.VOCION_TOOL_SIGNING_SECRET = 'test-secret-for-agent-tools-route';
  await db.delete(agentSchema);
  await db.insert(agentSchema).values({ orgId: ORG, slug: 'support-lead', name: 'Support lead', systemPrompt: 'Help the person.', skillSlugs: [], connectorSources: [], objectTypeSlugs: [], harnessConfig: { runsOn: 'agentcore-container' } });
});

describe('the cards a tool call tells the container end its turn', () => {
  it('names the card an app\'s end user taps, on a turn that hands them cards', async () => {
    const body = await callRecommendAction({ userId: 'token:7', conversationId: 31, endUserCards: true });

    expect(body.events.map(e => e.type)).toEqual(['recommended_action']);
    expect(body.handedOff).toEqual(['Create a ticket']);
  });

  it('names a card in front of a person in their own conversation', async () => {
    const body = await callRecommendAction({ userId: 'usr-dana', conversationId: 31 });

    expect(body.handedOff).toEqual(['Create a ticket']);
  });

  it('names none on an API turn without end-user cards, whose card is filed to Review', async () => {
    const body = await callRecommendAction({ userId: 'token:7', conversationId: 31 });

    expect(body.events.map(e => e.type)).toEqual(['recommended_action']);
    expect(body).not.toHaveProperty('handedOff');
  });

  it('names none on a mission run: nobody is waiting at its cards', async () => {
    const body = await callRecommendAction({ userId: 'usr-dana', conversationId: 31, missionRunId: 4242 });

    expect(body).not.toHaveProperty('handedOff');
  });
});
