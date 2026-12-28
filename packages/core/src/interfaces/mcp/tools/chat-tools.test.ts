/**
 * `ask_workspace` and `list_agents` over MCP, end to end through the in-memory
 * transport with the model stubbed at the turn seam: the router picks the
 * agent and says why, the turn is persisted as a conversation, a continued
 * conversation skips the router, a named slug skips it too, an unknown slug
 * is refused with the roster, an inactive agent is refused, and a slow turn
 * comes back truncated with the rest landing in the conversation.
 */
import type { McpConfig } from '../config';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');
vi.mock('@/services/adoption/track', () => ({ track: vi.fn(async () => {}) }));

const runAgentDeep = vi.fn();
vi.mock('@/services/AgentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/AgentService')>();
  return { ...actual, runAgentDeep: (...args: unknown[]) => runAgentDeep(...args) };
});
// The router's model read, scripted per test; unscripted it fails, and the
// keyword fallback decides — no test here calls a model.
const readRoute = vi.fn();
vi.mock('@/services/agents/routeRead', () => ({ readRoute: (...args: unknown[]) => readRoute(...args) }));
// The card check, real unless a test makes it throw.
const failingCardCheck = vi.fn();
// The card run, real unless a test makes it throw something unexpected.
const failingCardRun = vi.fn();
vi.mock('@/services/chat/workspaceCards', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/chat/workspaceCards')>();
  return {
    ...actual,
    judgeCard: (...args: Parameters<typeof actual.judgeCard>) => failingCardCheck() ?? actual.judgeCard(...args),
    runWorkspaceCard: (...args: Parameters<typeof actual.runWorkspaceCard>) => failingCardRun() ?? actual.runWorkspaceCard(...args),
  };
});
// The Talk to a person writer's model, scripted per test; unscripted, the real one is built.
const requestWriterModel = vi.fn();
vi.mock('@/libs/llm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/llm')>();
  return { ...actual, buildChatModelForOrg: (...args: Parameters<typeof actual.buildChatModelForOrg>) => requestWriterModel() ?? actual.buildChatModelForOrg(...args) };
});
// The Talk to a person tap, real unless a test makes it throw something unexpected.
const failingTalk = vi.fn();
vi.mock('@/services/chat/talkToAPerson', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/chat/talkToAPerson')>();
  return { ...actual, talkToAPerson: (...args: Parameters<typeof actual.talkToAPerson>) => failingTalk() ?? actual.talkToAPerson(...args) };
});
vi.mock('@/services/BudgetService', () => ({
  preflightCheck: vi.fn(async () => ({ ok: true })),
  chargeUsage: vi.fn(async () => {}),
}));

const { db } = await import('@/libs/DB');
const { eq } = await import('drizzle-orm');
const { CardCallerSchema } = await import('@/libs/actions/cardRunnable');
const { registerAction } = await import('@/libs/actions/registry');
const { actionRunSchema, agentSchema, askRequestSchema, autonomyPolicySchema, conversationMessageSchema, conversationSchema, knowledgeSourceSchema, projectSchema, tenantAccountSchema, trustRuleSchema } = await import('@/models/Schema');
const { askWorkspace } = await import('@/services/chat/workspaceTurn');
const { askFingerprintOf } = await import('@/services/chat/askRequest');
const { readEndUserMessages } = await import('@/services/chat/endUserHistory');
const { appendMessage, claimConversationForEndUser, conversationAllowsCaller, createConversation } = await import('@/services/ConversationService');
const { REQUEST_NOT_WRITTEN_MESSAGE } = await import('@/services/chat/talkToAPerson');
const { withAdvisoryLock } = await import('@/libs/advisoryLock');
const { buildServer } = await import('../server');
const { CARD_INTERNAL_ERROR_MESSAGE, PAUSED_TALK_MESSAGE, TALK_INTERNAL_ERROR_MESSAGE } = await import('./chat-tools');
const { logger } = await import('@/libs/Logger');

const ORG = 'org_mcp_chat';
const scratchDir = mkdtempSync(join(tmpdir(), 'cc-mcp-chat-'));

const config: McpConfig = {
  orgId: ORG,
  contextPath: scratchDir,
  diskWorkspace: true,
  autoCommit: false,
  autoApply: false,
  serverName: 'vocion-test',
  serverVersion: '0.0.0',
};

/** What the test-only card action saw each time it ran. */
const cardActionRuns: Array<{ input: unknown; caller: unknown }> = [];
const CARD_ACTION_ID = 'test.card_ticket';
const OWNS_KEY_ACTION_ID = 'test.card_owns_key';
const TAP_ONLY_ACTION_ID = 'test.card_tap_only';
const FLAKY_ACTION_ID = 'test.card_flaky';

/** The error the test-only flaky action throws next; null lets it succeed. */
const flakyFailure: { message: string | null } = { message: null };

// A tap is its approval, so it runs at once; only a failure whose text says "busy" is safe to repeat.
registerAction({
  id: FLAKY_ACTION_ID,
  name: 'Test flaky ticket',
  description: 'A test-only action that fails on demand, in a way safe to repeat or not.',
  inputSchema: z.object({ topic: z.string().min(1), summary: z.string().min(1) }),
  grant: 'test_card',
  external: false,
  cardRunnable: { callerSchema: CardCallerSchema, tapIsApproval: true },
  retryableFailure: error => error.includes('busy'),
  execute: async () => {
    if (flakyFailure.message) {
      throw new Error(flakyFailure.message);
    }
    return { ok: true };
  },
});

// Runs only for the end user who tapped it, like `third_party_live_chat.start`.
registerAction({
  id: TAP_ONLY_ACTION_ID,
  name: 'Test tap-only chat',
  description: 'A test-only action that runs only from an end user\'s tap.',
  inputSchema: z.object({}).strict(),
  grant: 'test_card',
  external: false,
  cardRunnable: { callerSchema: CardCallerSchema, tapIsApproval: true, tapOnly: true },
  execute: async (ctx, input) => {
    cardActionRuns.push({ input, caller: ctx.caller });
    return { chatFor: ctx.caller?.id ?? null };
  },
});

registerAction({
  id: CARD_ACTION_ID,
  name: 'Test card ticket',
  description: 'A test-only action an end user can run from a card.',
  inputSchema: z.object({ topic: z.string().min(1), summary: z.string().min(1) }),
  grant: 'test_card',
  external: false,
  cardRunnable: { callerSchema: CardCallerSchema },
  execute: async (ctx, input) => {
    cardActionRuns.push({ input, caller: ctx.caller });
    return { ticketFor: ctx.caller?.email ?? null };
  },
});

// Declares `cardRunnable` AND owns its dedup key: not allowed together, so the turn treats it as not card-runnable.
registerAction({
  id: OWNS_KEY_ACTION_ID,
  name: 'Test owns dedup key',
  description: 'A test-only action that wrongly declares both cardRunnable and ownsDedupKey.',
  inputSchema: z.object({ topic: z.string().min(1), summary: z.string().min(1) }),
  grant: 'test_card',
  external: false,
  cardRunnable: { callerSchema: CardCallerSchema },
  ownsDedupKey: true,
  dedupKeyFor: input => `ticket:${(input as { topic: string }).topic}`,
  execute: async (ctx, input) => {
    cardActionRuns.push({ input, caller: ctx.caller });
    return {};
  },
});

type ToolResult = { content?: Array<{ type?: string; text?: string }>; isError?: boolean };

async function setup() {
  const server = await buildServer(config, { userId: 'token:t1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

function text(result: ToolResult): string {
  return result.content?.find(c => c.type === 'text')?.text ?? '';
}

function parse<T>(result: ToolResult): T {
  if (result.isError) {
    throw new Error(text(result));
  }
  return JSON.parse(text(result)) as T;
}

type Reply = {
  reply: string;
  truncated: boolean;
  agentSlug: string;
  agentName: string;
  routing: { chosen: string; defaulted: boolean; reason: string; candidates: Array<{ slug: string; score: number }> } | null;
  conversationId: number;
  turnId: number;
  createdAt: string;
  userMessageId: number;
  userMessageCreatedAt: string;
  actions: unknown[];
  url: string;
};

/**
 * A turn that streams two deltas and answers.
 * @param reply
 */
function scriptedTurn(reply: string) {
  runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void; agentSlug: string }) => {
    const half = Math.ceil(reply.length / 2);
    opts.onEvent?.({ type: 'response_delta', delta: reply.slice(0, half) });
    opts.onEvent?.({ type: 'response_delta', delta: reply.slice(half) });
    opts.onEvent?.({ type: 'done', response: reply, traceId: `trace-${opts.agentSlug}` });
    return { response: reply, traceId: `trace-${opts.agentSlug}`, toolCalls: [] };
  });
}

beforeEach(async () => {
  failingCardCheck.mockReset();
  failingCardRun.mockReset();
  requestWriterModel.mockReset();
  failingTalk.mockReset();
  runAgentDeep.mockReset();
  readRoute.mockReset();
  readRoute.mockRejectedValue(new Error('no model in this test'));
  await db.delete(actionRunSchema);
  await db.delete(askRequestSchema);
  await db.delete(autonomyPolicySchema);
  await db.delete(trustRuleSchema);
  await db.delete(conversationMessageSchema);
  await db.delete(conversationSchema);
  await db.delete(agentSchema);
  await db.delete(knowledgeSourceSchema);
  await db.delete(projectSchema);
  await db.delete(tenantAccountSchema);
  cardActionRuns.length = 0;
  flakyFailure.message = null;
  await db.insert(tenantAccountSchema).values({ id: 'acct_chat', name: 'Northwind', slug: 'northwind' });
  await db.insert(projectSchema).values({ id: ORG, accountId: 'acct_chat', slug: 'northwind', name: 'Northwind', leadAgentSlug: 'revenue-lead' });
  await db.insert(agentSchema).values([
    { orgId: ORG, slug: 'revenue-lead', name: 'Revenue lead', systemPrompt: 'You lead.', description: 'Runs the revenue workspace: pipeline, deals, forecasts.', handles: ['pipeline', 'deals'], eyebrow: 'Revenue' },
    { orgId: ORG, slug: 'wiki-researcher', name: 'Wiki researcher', systemPrompt: 'You research.', description: 'Answers first and writes it down.', handles: ['wiki', 'standing rules', 'research'], initiative: 'high', suggestions: [{ label: 'Research this', prompt: 'Research the following.' }] },
    { orgId: ORG, slug: 'retired-agent', name: 'Retired', systemPrompt: 'x', active: 'false', handles: ['wiki'] },
  ]);
});

afterAll(async () => {
  await db.delete(conversationMessageSchema);
  await db.delete(conversationSchema);
  await db.delete(agentSchema);
  await db.delete(projectSchema);
  await db.delete(tenantAccountSchema);
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('list_agents', () => {
  it('lists the roster with what each handles, its initiative and the lead', async () => {
    const { client, server } = await setup();
    try {
      const names = (await client.listTools()).tools.map(t => t.name);

      expect(names).toEqual(expect.arrayContaining(['list_agents', 'ask_workspace']));

      const { agents } = parse<{ agents: Array<Record<string, unknown>> }>(await client.callTool({ name: 'list_agents', arguments: {} }) as ToolResult);

      expect(agents.find(a => a.slug === 'revenue-lead')).toMatchObject({ lead: true, initiative: 'normal', handles: ['pipeline', 'deals'], eyebrow: 'Revenue' });
      expect(agents.find(a => a.slug === 'wiki-researcher')).toMatchObject({ lead: false, initiative: 'high', active: true, suggestions: [{ label: 'Research this', prompt: 'Research the following.' }] });
      expect(agents.find(a => a.slug === 'retired-agent')).toMatchObject({ active: false });
    } finally {
      await server.close();
    }
  });
});

describe('ask_workspace', () => {
  it('routes a wiki question to the researcher, says why, and persists the turn with the decision', async () => {
    scriptedTurn('The house voice is on /wiki/voice.md.');
    const { client, server } = await setup();
    try {
      // Pinned inside the try, so a developer's own .env.local base URL can't change
      // the link this test reads, and the finally always takes the pin back off.
      vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.northwind.example');
      readRoute.mockResolvedValueOnce({ chosen: 'wiki-researcher', confidence: 0.9, reason: 'A question about what the wiki says; the researcher answers from the wiki.' });
      const out = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'What does the wiki say about our house voice?' } }) as ToolResult);

      expect(out).toMatchObject({ reply: 'The house voice is on /wiki/voice.md.', truncated: false, agentSlug: 'wiki-researcher', agentName: 'Wiki researcher' });
      expect(out.routing).toMatchObject({ chosen: 'wiki-researcher', defaulted: false, decidedBy: 'model', confidence: 0.9 });
      expect(out.routing!.reason).toMatch(/researcher answers from the wiki/);
      // The inactive agent handled "wiki" too and was never on the roster the model read.
      expect((readRoute.mock.calls[0]![0] as { agents: Array<{ slug: string }> }).agents.map(a => a.slug)).toEqual(['revenue-lead', 'wiki-researcher']);
      // A full link the MCP client can open, named with its account for a reader in two accounts (vocion-core#128).
      expect(out.url).toBe(`https://app.northwind.example/w/northwind/dashboard/chat/${out.conversationId}?org=northwind`);

      // The turn ran as the researcher, as the token, with the surface note under the message.
      expect(runAgentDeep).toHaveBeenCalledTimes(1);

      const call = runAgentDeep.mock.calls[0]![0] as { agentSlug: string; userId: string; message: string; conversationId: number; conversationHistory: unknown[] };

      expect(call).toMatchObject({ agentSlug: 'wiki-researcher', userId: 'token:t1', conversationId: out.conversationId, conversationHistory: [] });
      expect(call.message).toContain('What does the wiki say about our house voice?');
      expect(call.message).toContain('arrived over MCP');

      // Persisted: the conversation on the mcp surface, the person's message
      // carrying the routing decision, the assistant turn as the reply.
      const [conv] = await db.select().from(conversationSchema).where(eq(conversationSchema.id, out.conversationId));

      expect(conv).toMatchObject({ orgId: ORG, agentSlug: 'wiki-researcher', surface: 'mcp', createdBy: 'token:t1', messageCount: 2 });

      const msgs = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, out.conversationId));

      expect(msgs.map(m => [m.role, m.content])).toEqual([['user', 'What does the wiki say about our house voice?'], ['assistant', 'The house voice is on /wiki/voice.md.']]);
      expect(msgs[0]!.routingJson).toMatchObject({ chosen: 'wiki-researcher', surface: 'mcp' });
      expect(msgs[1]!.id).toBe(out.turnId);

      // A caller's chat screen shows these beside each bubble (AG-3651), so they
      // are the saved rows' own times, in UTC, and the question comes before its answer.
      expect(out.userMessageId).toBe(msgs[0]!.id);
      expect(out.userMessageCreatedAt).toBe(msgs[0]!.createdAt.toISOString());
      expect(out.createdAt).toBe(msgs[1]!.createdAt.toISOString());
      expect(out.createdAt).toMatch(/Z$/);
      expect(Date.parse(out.userMessageCreatedAt)).toBeLessThanOrEqual(Date.parse(out.createdAt));
    } finally {
      vi.unstubAllEnvs();
      await server.close();
    }
  });

  /**
   * Two REST sources that take an end user's token, one that does not, and
   * one the revenue lead does not hold; an MCP source that takes one and one
   * that does not. The revenue lead holds all but `contoso`.
   */
  async function seedTokenSources() {
    const rest = (toolPrefix: string, endUserHeader?: string) => ({ _connector: 'rest', toolPrefix, ...(endUserHeader ? { endUserHeader } : {}), tools: [{ name: 'mine', method: 'GET', path: '/me' }] });
    await db.insert(knowledgeSourceSchema).values([
      { orgId: ORG, slug: 'northwind', kind: 'plugin', configJson: rest('northwind', 'x-northwind-user-token') },
      { orgId: ORG, slug: 'bookings', kind: 'plugin', configJson: rest('bookings', 'x-bookings-user-token') },
      { orgId: ORG, slug: 'acme-delivery', kind: 'plugin', configJson: rest('delivery') },
      { orgId: ORG, slug: 'contoso', kind: 'plugin', configJson: rest('contoso', 'x-contoso-user-token') },
      { orgId: ORG, slug: 'kestrel', kind: 'plugin', configJson: { _connector: 'mcp', readTools: ['my_account'], endUserHeader: 'x-kestrel-user-token' } },
      { orgId: ORG, slug: 'larkfield', kind: 'plugin', configJson: { _connector: 'mcp', readTools: ['search'] } },
    ]);
    await db.update(agentSchema).set({ connectorSources: ['northwind', 'bookings', 'acme-delivery', 'kestrel', 'larkfield'] }).where(eq(agentSchema.slug, 'revenue-lead'));
  }

  it('hands each end-user token to the turn under its own source, and nowhere else: not the message, not the stored conversation, not the reply', async () => {
    const TOKENS = { northwind: 'northwind-token-fixture', bookings: 'bookings-token-fixture', kestrel: 'kestrel-token-fixture' };
    await seedTokenSources();
    scriptedTurn('You have two orders.');
    const { client, server } = await setup();
    try {
      const out = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'What are my orders?', agent_slug: 'revenue-lead', end_user_tokens: TOKENS } }) as ToolResult);
      const call = runAgentDeep.mock.calls[0]![0] as { endUserTokens?: Record<string, string>; message: string };

      expect(call.endUserTokens).toEqual(TOKENS);

      const msgs = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, out.conversationId));

      expect(msgs).toHaveLength(2);

      for (const token of Object.values(TOKENS)) {
        expect(call.message).not.toContain(token);
        expect(JSON.stringify(out)).not.toContain(token);
        expect(JSON.stringify(msgs)).not.toContain(token);
      }
    } finally {
      await server.close();
    }
  });

  it.each([
    ['a misspelt slug', { northwnd: 'refused-token-fixture' }, 'northwnd'],
    ['a source with no endUserHeader', { 'acme-delivery': 'refused-token-fixture' }, 'acme-delivery'],
    ['an MCP source with no endUserHeader', { larkfield: 'refused-token-fixture' }, 'larkfield'],
    ['a source the agent does not hold', { contoso: 'refused-token-fixture' }, 'contoso'],
  ])('refuses the whole call, before any conversation or turn, for %s', async (_label, tokens, refused) => {
    await seedTokenSources();
    const { client, server } = await setup();
    try {
      const res = await client.callTool({ name: 'ask_workspace', arguments: { message: 'What are my orders?', agent_slug: 'revenue-lead', end_user_tokens: { northwind: 'northwind-token-fixture', ...tokens } } }) as ToolResult;

      expect(res.isError).toBe(true);
      expect(text(res)).toContain('END_USER_TOKEN_SOURCE');
      expect(text(res)).toContain(`"${refused}"`);
      expect(text(res)).not.toContain('"northwind"');
      expect(text(res)).not.toContain('refused-token-fixture');
      expect(text(res)).not.toContain('northwind-token-fixture');
      expect(runAgentDeep).not.toHaveBeenCalled();
      expect(await db.select().from(conversationSchema).where(eq(conversationSchema.orgId, ORG))).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a source the caller may not read, though the agent holds it', async () => {
    await seedTokenSources();
    await db.update(knowledgeSourceSchema).set({ accessPolicy: { visibility: 'restricted', users: ['someone@northwind.example'] } }).where(eq(knowledgeSourceSchema.slug, 'bookings'));

    await expect(askWorkspace({ orgId: ORG, message: 'What are my bookings?', actorId: 'token:t1', agentSlug: 'revenue-lead', endUserTokens: { bookings: 'bookings-token-fixture' } }))
      .rejects
      .toMatchObject({ code: 'END_USER_TOKEN_SOURCE', details: { refused: ['bookings'] } });
    expect(runAgentDeep).not.toHaveBeenCalled();
  });

  it('refuses an end-user token that is not printable ASCII, since it could not be sent as a header', async () => {
    await seedTokenSources();
    const { client, server } = await setup();
    try {
      const res = await client.callTool({ name: 'ask_workspace', arguments: { message: 'What are my orders?', agent_slug: 'revenue-lead', end_user_tokens: { northwind: 'abc\ndef' } } }) as ToolResult;

      expect(res.isError).toBe(true);
      expect(runAgentDeep).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('passes no end-user tokens on an assistant turn, even when some are given', async () => {
    scriptedTurn('Done.');
    await askWorkspace({ orgId: ORG, message: 'What are my orders?', actorId: 'token:t1', agentSlug: 'revenue-lead', surface: 'assistant', endUserTokens: { northwind: 'northwind-token-fixture' } });

    expect(runAgentDeep.mock.calls[0]![0]).not.toHaveProperty('endUserTokens');
  });

  it('defaults to the workspace lead when the model is unsure, and says so', async () => {
    scriptedTurn('Good morning.');
    readRoute.mockResolvedValueOnce({ chosen: 'wiki-researcher', confidence: 0.2, reason: 'A greeting; nothing to research.' });
    const { client, server } = await setup();
    try {
      const out = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Good morning, how are things?' } }) as ToolResult);

      expect(out.agentSlug).toBe('revenue-lead');
      expect(out.routing).toMatchObject({ chosen: 'revenue-lead', defaulted: true });
      expect(out.routing!.reason).toMatch(/the lead answers/);
    } finally {
      await server.close();
    }
  });

  it('continues a conversation with its own agent, no routing, with the history replayed', async () => {
    scriptedTurn('First answer.');
    const { client, server } = await setup();
    try {
      const first = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Research our onboarding pricing', title: 'Pricing' } }) as ToolResult);

      expect(first.agentSlug).toBe('wiki-researcher');

      scriptedTurn('Second answer.');
      // A follow-up that would route to the lead on its own words stays with the researcher.
      const second = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'And the pipeline deals?', conversation_id: first.conversationId } }) as ToolResult);

      expect(second).toMatchObject({ agentSlug: 'wiki-researcher', routing: null, conversationId: first.conversationId, reply: 'Second answer.' });

      const call = runAgentDeep.mock.calls[1]![0] as { conversationHistory: Array<{ role: string; content: string }> };

      expect(call.conversationHistory.map(t => t.role)).toEqual(['user', 'assistant']);
      expect(call.conversationHistory[1]!.content).toBe('First answer.');

      const [conv] = await db.select().from(conversationSchema).where(eq(conversationSchema.id, first.conversationId));

      expect(conv).toMatchObject({ title: 'Pricing', messageCount: 4 });
    } finally {
      await server.close();
    }
  });

  it('skips the router for a named slug, and refuses an unknown or inactive one with the roster', async () => {
    scriptedTurn('As you asked.');
    const { client, server } = await setup();
    try {
      const named = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'What does the wiki say?', agent_slug: 'revenue-lead' } }) as ToolResult);

      expect(named).toMatchObject({ agentSlug: 'revenue-lead', routing: null });

      const unknown = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'hi', agent_slug: 'nobody' } })) as ToolResult;

      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toMatch(/^AGENT_NOT_FOUND: No agent "nobody"/);
      expect(text(unknown)).toContain('Available: revenue-lead, wiki-researcher');

      const inactive = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'hi', agent_slug: 'retired-agent' } })) as ToolResult;

      expect(inactive.isError).toBe(true);
      expect(text(inactive)).toMatch(/^AGENT_INACTIVE/);
      // Neither refusal ran a turn or opened a conversation.
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
      expect(await db.select().from(conversationSchema)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('refuses a conversation another org holds, and an empty message', async () => {
    await db.insert(conversationSchema).values({ orgId: 'org_other', agentSlug: 'x', title: 'theirs' });
    const [theirs] = await db.select().from(conversationSchema).where(eq(conversationSchema.orgId, 'org_other'));
    const { client, server } = await setup();
    try {
      const foreign = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'hi', conversation_id: theirs!.id } })) as ToolResult;

      expect(foreign.isError).toBe(true);
      expect(text(foreign)).toMatch(/^CONVERSATION_NOT_FOUND/);

      const blank = (await client.callTool({ name: 'ask_workspace', arguments: { message: '   ' } })) as ToolResult;

      expect(blank.isError).toBe(true);
      expect(text(blank)).toMatch(/VALIDATION_FAILED: message is required/);
    } finally {
      await server.close();
    }
  });

  it('returns what was said so far when the turn outruns the limit, and the rest lands in the conversation', async () => {
    vi.stubEnv('VOCION_CHAT_TURN_LIMIT_MS', '50');
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void }) => {
      opts.onEvent?.({ type: 'response_delta', delta: 'Half an answer' });
      await finished;
      opts.onEvent?.({ type: 'response_delta', delta: ', and the other half.' });
      opts.onEvent?.({ type: 'done', response: 'Half an answer, and the other half.', traceId: 't' });
      return { response: 'Half an answer, and the other half.', traceId: 't', toolCalls: [] };
    });
    const { client, server } = await setup();
    try {
      const out = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Research the wiki for our voice' } }) as ToolResult);

      expect(out).toMatchObject({ truncated: true, reply: 'Half an answer', agentSlug: 'wiki-researcher' });

      const before = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, out.conversationId));

      expect(before).toHaveLength(2);
      expect(before[1]!.content).toContain('Half an answer');
      expect(before[1]!.content).toContain('cut off');
      // `truncated`, not failed: the turn is still running, and both halves
      // are replayed to the model because together they are one answer (#114).
      expect(before[1]!.status).toBe('truncated');
      // A cut reply still carries its saved time: the row written at the cut, not a later one.
      expect(out.turnId).toBe(before[1]!.id);
      expect(out.createdAt).toBe(before[1]!.createdAt.toISOString());
      expect(out.userMessageId).toBe(before[0]!.id);
      expect(out.userMessageCreatedAt).toBe(before[0]!.createdAt.toISOString());

      finish();
      await vi.waitFor(async () => {
        const after = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, out.conversationId));

        expect(after).toHaveLength(3);
        expect(after[2]!.content).toBe(', and the other half.');
        expect(after[2]!.status).toBe('continued');
      });
    } finally {
      vi.unstubAllEnvs();
      await server.close();
    }
  });
});

type Card = { id: string; kind: string; label: string; actionId: string; input: Record<string, unknown>; draft?: { prompt: string; missing: string } };
type CardReply = Reply & { cards: Card[] };

/**
 * A turn whose agent puts up one card for the test action.
 * @param input - What the card would run with.
 * @param actionId - Which action the card is for.
 */
function scriptedCardTurn(input: Record<string, unknown>, actionId = CARD_ACTION_ID) {
  runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void }) => {
    opts.onEvent?.({ type: 'recommended_action', recommendation: { label: 'Open a ticket', actionId, input, rationale: 'The customer asked.', confidence: 0.9 } });
    opts.onEvent?.({ type: 'done', response: 'Here you go.', traceId: 't' });
    return { response: 'Here you go.', traceId: 't', toolCalls: [] };
  });
}

const tapper = { id: 'app-user-42', name: 'Dana Reyes', email: 'dana@example.com' };
const completeInput = { topic: 'refund', summary: 'The order arrived damaged.' };

/** The one line a turn that ends at its card writes above it. */
const LEAD_IN_ABOVE_CARD = 'Tap the card below to reach the support team.';

/**
 * A turn that did one step, wrote one line and ended at the card it put up,
 * as a turn handed off to an end user does (`agents/handOff.ts`).
 */
function scriptedLeadInAboveCard() {
  runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void }) => {
    opts.onEvent?.({ type: 'response_delta', delta: LEAD_IN_ABOVE_CARD });
    opts.onEvent?.({ type: 'trace_node', id: 'tool:recommend_action:1', kind: 'tool', tool: 'recommend_action', status: 'done', label: 'Put up a card' });
    opts.onEvent?.({ type: 'recommended_action', recommendation: { label: 'Open a ticket', actionId: CARD_ACTION_ID, input: completeInput, rationale: 'The customer asked.', confidence: 0.9 } });
    opts.onEvent?.({ type: 'done', response: LEAD_IN_ABOVE_CARD, traceId: 't' });
    return { response: LEAD_IN_ABOVE_CARD, traceId: 't', toolCalls: [{ tool: 'recommend_action', input: {}, output: 'Card up.' }] };
  });
}

function scriptedButtonAndDataCard() {
  runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void }) => {
    opts.onEvent?.({ type: 'data_card', card: 'invoice', data: { id: 'inv-1' } });
    opts.onEvent?.({ type: 'response_delta', delta: 'Here is your invoice.' });
    opts.onEvent?.({ type: 'recommended_action', recommendation: { label: 'Open a ticket', actionId: CARD_ACTION_ID, input: completeInput, rationale: 'The customer asked.', confidence: 0.9 } });
    opts.onEvent?.({ type: 'trace_node', id: 'tool:put_card:1', kind: 'tool', tool: 'put_card', status: 'done', label: 'Added a card' });
    opts.onEvent?.({ type: 'done', response: 'Here is your invoice.', traceId: 't' });
    return { response: 'Here is your invoice.', traceId: 't', toolCalls: [{ tool: 'put_card', input: {}, output: 'Card added.' }] };
  });
}

/**
 * Ask for the card the way a calling app with end users does: with `end_user_cards`.
 * @param client - The MCP client.
 */
async function askForCard(client: Client): Promise<CardReply> {
  return parse<CardReply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Open a ticket for the refund', agent_slug: 'revenue-lead', end_user_cards: true } }) as ToolResult);
}

/**
 * Ask the way every MCP caller did before cards existed: without `end_user_cards`.
 * @param client - The MCP client.
 */
async function askWithoutCards(client: Client): Promise<Reply & { cards?: Card[] }> {
  return parse<Reply & { cards?: Card[] }>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Open a ticket for the refund', agent_slug: 'revenue-lead' } }) as ToolResult);
}

/**
 * The card runs stored on the conversation's assistant message.
 * @param conversationId
 */
async function storedCardsOf(conversationId: number) {
  const messages = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, conversationId));
  return messages.flatMap(message => message.runsJson ?? []).filter(run => run.type === 'card');
}

describe('ask_workspace without end_user_cards', () => {
  it('files the card to Review and returns no cards key, exactly as before cards existed', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const out = await askWithoutCards(client);

      expect(out).not.toHaveProperty('cards');
      expect(out.actions).toHaveLength(1);
      expect(await db.select().from(actionRunSchema)).toHaveLength(1);

      const [stored] = await storedCardsOf(out.conversationId);

      expect(stored).toMatchObject({ label: 'Open a ticket', state: expect.stringMatching(/^(filed|decided)$/) });
      expect(stored).not.toHaveProperty('endUser');
    } finally {
      await server.close();
    }
  });

  it('files nothing for a card only an end user\'s tap can run, and leaves it on the conversation as unfiled with the reason', async () => {
    scriptedCardTurn({}, TAP_ONLY_ACTION_ID);
    const { client, server } = await setup();
    try {
      const out = await askWithoutCards(client);
      const [stored] = await storedCardsOf(out.conversationId);

      expect(out).not.toHaveProperty('cards');
      expect(await db.select().from(actionRunSchema)).toEqual([]);
      expect(stored).toMatchObject({ actionId: TAP_ONLY_ACTION_ID, state: 'unfiled', reason: expect.stringContaining('runs only when an end user taps it') });
    } finally {
      await server.close();
    }
  });

  it('tells the agent there are no cards to tap, and says nothing of a button', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      await askWithoutCards(client);
      const sent = (runAgentDeep.mock.calls[0]![0] as { message: string }).message;

      expect(sent).toContain('no cards to tap');
      expect(sent).not.toContain('button');
    } finally {
      await server.close();
    }
  });

  it('tells the agent a card comes back as a button when end_user_cards is true, and that its reply ends at it', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      await askForCard(client);
      const sent = (runAgentDeep.mock.calls[0]![0] as { message: string }).message;

      expect(sent).toContain('comes back to the caller as a button');
      // Said before the card, never described after it: the caller shows the button.
      expect(sent).toContain('write nothing after it');
      expect(sent).not.toContain('never rely on the button alone');
      expect(sent).not.toContain('no cards to tap');
    } finally {
      await server.close();
    }
  });

  it('keeps filing every card to Review on an assistant turn, even when end user cards are asked for', async () => {
    scriptedCardTurn(completeInput);
    const out = await askWorkspace({ orgId: ORG, message: 'Open a ticket', actorId: 'token:t1', agentSlug: 'revenue-lead', surface: 'assistant', endUserCards: true });

    expect(out).not.toHaveProperty('cards');
    expect(await db.select().from(actionRunSchema)).toHaveLength(1);
    expect(await storedCardsOf(out.conversationId)).not.toContainEqual(expect.objectContaining({ endUser: true }));
  });
});

describe('ask_workspace cards', () => {
  it('hands the caller a card, with an id to tap, for a registered, enabled action with whole input', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);

      expect(out.cards).toHaveLength(1);
      expect(out.cards[0]).toMatchObject({ label: 'Open a ticket', actionId: CARD_ACTION_ID, input: completeInput });
      expect(out.cards[0]!.id).toMatch(/\S/);
      expect(out.cards[0]!.draft).toBeUndefined();
      // Not filed for review: a tap runs it, as the caller's user.
      expect(await db.select().from(actionRunSchema)).toHaveLength(0);
      // Marked on the stored card: only a card minted for an end user can be run.
      expect(await storedCardsOf(out.conversationId)).toContainEqual(expect.objectContaining({ id: out.cards[0]!.id, endUser: true }));
    } finally {
      await server.close();
    }
  });

  it('hands the caller a button and a data card in the order they were put up, and stores the data card on the reply', async () => {
    scriptedButtonAndDataCard();
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);

      expect(out.reply).toBe('Here is your invoice.');
      expect(out.cards).toEqual([
        { id: expect.stringMatching(/\S/), kind: 'data', card: 'invoice', data: { id: 'inv-1' } },
        expect.objectContaining({ kind: 'action', label: 'Open a ticket', actionId: CARD_ACTION_ID }),
      ]);

      const [reply] = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.id, out.turnId));

      expect(reply).toMatchObject({ status: 'complete' });
      expect(reply!.runsJson).toContainEqual({ type: 'data_card', id: out.cards[0]!.id, card: 'invoice', data: { id: 'inv-1' } });
    } finally {
      await server.close();
    }
  });

  it('keeps a data card off a turn that did not ask for cards', async () => {
    scriptedButtonAndDataCard();
    const { client, server } = await setup();
    try {
      const out = await askWithoutCards(client);
      const [reply] = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.id, out.turnId));

      expect(out).not.toHaveProperty('cards');
      expect(reply!.runsJson).not.toContainEqual(expect.objectContaining({ type: 'data_card' }));
    } finally {
      await server.close();
    }
  });

  it('stores a turn that ended at the end user\'s card as answered, though its only words are one line above the card', async () => {
    // The turn ends at the card (`agents/handOff.ts`): one step ran, and the
    // line above the card is the whole reply. Short, with a step behind it,
    // reads as "stopped without answering" unless the card counts.
    scriptedLeadInAboveCard();
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);
      const [reply] = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.id, out.turnId));

      expect(out.reply).toBe(LEAD_IN_ABOVE_CARD);
      expect(out.cards).toHaveLength(1);
      expect(reply).toMatchObject({ status: 'complete', statusReason: null });
    } finally {
      await server.close();
    }
  });

  it('stores the same turn as stalled when its card could not be checked: the caller got no button, so one line answered nothing', async () => {
    failingCardCheck.mockImplementation(() => {
      throw new Error('card check unavailable');
    });
    scriptedLeadInAboveCard();
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);
      const [reply] = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.id, out.turnId));

      expect(out.cards).toEqual([]);
      expect(reply).toMatchObject({ status: 'stalled' });
    } finally {
      await server.close();
    }
  });

  it('puts up a draft card, not a runnable one, when the input is not whole', async () => {
    scriptedCardTurn({ topic: 'refund' });
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);

      expect(out.cards).toHaveLength(1);
      expect(out.cards[0]!.draft?.missing).toContain('summary');
    } finally {
      await server.close();
    }
  });

  it('leaves out a card for an action no end user may run', async () => {
    scriptedCardTurn({ note: 'x' }, 'no.such_action');
    const { client, server } = await setup();
    try {
      expect((await askForCard(client)).cards).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('files a card for an action that sets both cardRunnable and ownsDedupKey to Review with no end-user marker, so a tap on it is CARD_NOT_FOUND', async () => {
    scriptedCardTurn(completeInput, OWNS_KEY_ACTION_ID);
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);
      const [stored] = await storedCardsOf(out.conversationId);

      expect(out.cards).toEqual([]);
      expect(await db.select().from(actionRunSchema)).toHaveLength(1);
      expect(stored).toMatchObject({ actionId: OWNS_KEY_ACTION_ID });
      expect(stored).not.toHaveProperty('endUser');
      expect(stored).not.toHaveProperty('id');

      const tap = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: out.conversationId, card_id: 'card_1', caller: tapper } })) as ToolResult;

      expect(tap.isError).toBe(true);
      expect(text(tap)).toMatch(/^CARD_NOT_FOUND/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('keeps the error text of a failed card check out of the message a later tap gets', async () => {
    failingCardCheck.mockImplementation(() => {
      throw new Error('connect ECONNREFUSED 10.0.3.7:5432 (internal db host)');
    });
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);

      expect(out.cards).toEqual([]);

      // The app never sees an unfiled card's id, but a tap that guesses it must still get a safe message.
      const [stored] = await storedCardsOf(out.conversationId);
      const tap = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: out.conversationId, card_id: stored!.id as string, caller: tapper } })) as ToolResult;

      expect(stored).toMatchObject({ state: 'unfiled' });
      expect(tap.isError).toBe(true);
      expect(text(tap)).toMatch(/^CARD_NOT_AVAILABLE/);
      expect(text(tap)).not.toMatch(/ECONNREFUSED|10\.0\.3\.7|internal db host/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('leaves out a card for an action the workspace turned off', async () => {
    await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, rung: 'observe', riskTier: 'low' });
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      expect((await askForCard(client)).cards).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('leaves out a card whose input tries to name the caller', async () => {
    scriptedCardTurn({ ...completeInput, caller: { id: 'x', name: 'Forged', email: 'forged@example.com' } });
    const { client, server } = await setup();
    try {
      expect((await askForCard(client)).cards).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

describe('ask_workspace cards and the time limit', () => {
  it('returns a card recommended before the cut, and files one recommended after it to Review', async () => {
    vi.stubEnv('VOCION_CHAT_TURN_LIMIT_MS', '50');
    let recommendLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      recommendLate = resolve;
    });
    runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void }) => {
      opts.onEvent?.({ type: 'response_delta', delta: 'Half an answer' });
      opts.onEvent?.({ type: 'recommended_action', recommendation: { label: 'Early ticket', actionId: CARD_ACTION_ID, input: completeInput } });
      await lateGate;
      opts.onEvent?.({ type: 'recommended_action', recommendation: { label: 'Late ticket', actionId: CARD_ACTION_ID, input: completeInput } });
      opts.onEvent?.({ type: 'response_delta', delta: ', and the rest.' });
      opts.onEvent?.({ type: 'done', response: 'Half an answer, and the rest.', traceId: 't' });
      return { response: 'Half an answer, and the rest.', traceId: 't', toolCalls: [] };
    });
    const { client, server } = await setup();
    try {
      const out = await askForCard(client);

      expect(out.truncated).toBe(true);
      // The card up before the cut is handed back to tap, and nothing is filed for it.
      expect(out.cards.map(card => card.label)).toEqual(['Early ticket']);
      expect(await db.select().from(actionRunSchema)).toHaveLength(0);

      recommendLate();
      // The continuation waits on the filing before it writes the rest of the
      // answer, as it did before cards existed, so once that row is there the
      // late card is already on Review.
      await vi.waitFor(async () => {
        const rows = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, out.conversationId));

        expect(rows.at(-1)!.status).toBe('continued');
      });
      const filed = await db.select().from(actionRunSchema);

      expect(filed).toHaveLength(1);
      expect(filed[0]!.actionId).toBe(CARD_ACTION_ID);
    } finally {
      vi.unstubAllEnvs();
      await server.close();
    }
  });
});

describe('run_workspace_card', () => {
  it('leaves a tap waiting for a workspace person at the default rung: the app is told pending, and nothing ran', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      const tapped = parse<{ status: string; outcome: string; runId: number }>(await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } }) as ToolResult);
      const [run] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, tapped.runId));

      expect(tapped).toMatchObject({ status: 'pending', outcome: 'created' });
      expect(run).toMatchObject({ status: 'pending' });
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('runs the tapped card as the caller the app supplied, and records the run, where the workspace lets an agent act on its own', async () => {
    await db.insert(trustRuleSchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, threshold: 0.5, enabled: 'true' });
    await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, rung: 'execute-within-bounds', riskTier: 'low', minConfidence: 0.5, source: 'trust.yaml' });
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      const tapped = parse<{ status: string; actionId: string; runId: number; result: { ticketFor: string } }>(await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } }) as ToolResult);

      expect(tapped).toMatchObject({ status: 'done', actionId: CARD_ACTION_ID, result: { ticketFor: 'dana@example.com' } });
      expect(cardActionRuns).toEqual([{ input: completeInput, caller: tapper }]);

      const [run] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, tapped.runId));

      expect(run).toMatchObject({ orgId: ORG, actionId: CARD_ACTION_ID });
    } finally {
      await server.close();
    }
  });

  it('refuses a tap that would run at once on a paused workspace with WORKSPACE_PAUSED and leaves its run pending, and a tap after resume refreshes that run instead of running it', async () => {
    await db.insert(trustRuleSchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, threshold: 0.5, enabled: 'true' });
    await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, rung: 'execute-within-bounds', riskTier: 'low', minConfidence: 0.5, source: 'trust.yaml' });
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      const tapArguments = { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper };
      await db.update(projectSchema).set({ pausedAt: new Date(), pausedBy: 'token:t9', pausedNote: 'billing review' }).where(eq(projectSchema.id, ORG));
      const paused = (await client.callTool({ name: 'run_workspace_card', arguments: tapArguments })) as ToolResult;
      const [left] = await db.select().from(actionRunSchema);

      expect(paused.isError).toBe(true);
      expect(text(paused)).toMatch(/^WORKSPACE_PAUSED: the card did not run, and your request is kept\./);
      // The pause note and who paused it are for the workspace's people, never the outside app.
      expect(text(paused)).not.toContain('billing review');
      expect(text(paused)).not.toContain('t9');
      expect(text(paused)).not.toMatch(/UTC|Paused by/);
      expect(cardActionRuns).toHaveLength(0);
      // What the refused tap leaves: one run, not executed, waiting; and a card with no run or decision recorded on it.
      expect(left).toMatchObject({ status: 'pending', executedAt: null });

      const [card] = await storedCardsOf(asked.conversationId);

      expect(card).toMatchObject({ id: asked.cards[0]!.id });
      expect(card).not.toHaveProperty('runId');
      expect(card).not.toHaveProperty('decision');

      await db.update(projectSchema).set({ pausedAt: null, pausedBy: null, pausedNote: null }).where(eq(projectSchema.id, ORG));
      const resumed = parse<{ status: string; outcome: string; runId: number }>(await client.callTool({ name: 'run_workspace_card', arguments: tapArguments }) as ToolResult);

      expect(resumed).toMatchObject({ status: 'pending', outcome: 'refreshed', runId: left!.id });
      expect(cardActionRuns).toHaveLength(0);
      expect(await db.select().from(actionRunSchema)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('refuses a second end user on a card the first left waiting, and the waiting run keeps the first caller', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      const tapOf = (who: typeof tapper) => ({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: who } });
      const first = parse<{ runId: number }>(await client.callTool(tapOf(tapper)) as ToolResult);
      const refused = (await client.callTool(tapOf({ id: 'app-user-77', name: 'Sam Ortiz', email: 'sam@example.com' }))) as ToolResult;
      const [run] = await db.select().from(actionRunSchema).where(eq(actionRunSchema.id, first.runId));

      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/^CARD_NOT_AVAILABLE/);
      expect(run!.proposal).toMatchObject({ origin: { caller: tapper } });
    } finally {
      await server.close();
    }
  });

  it('refuses a caller with a bad email, and an unknown card, with a typed error and nothing run', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      const badCaller = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: { ...tapper, email: 'nope' } } })) as ToolResult;
      const unknown = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: 'card_nope', caller: tapper } })) as ToolResult;

      expect(badCaller.isError).toBe(true);
      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toMatch(/^CARD_NOT_FOUND/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('answers an unexpected server error with fixed text, never the error\'s own text', async () => {
    scriptedCardTurn(completeInput);
    const loggedErrors: unknown[][] = [];
    const logSpy = vi.spyOn(logger, 'error').mockImplementation((...args: unknown[]) => {
      loggedErrors.push(args);
    });
    onTestFinished(() => logSpy.mockRestore());
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      // What a database error looks like: SQL, the card input and the caller.
      failingCardRun.mockImplementationOnce(() => {
        throw new Error('insert into "action_run" values ($1) - params: {"email":"jo@example.com"} - duplicate key');
      });
      const tap = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } })) as ToolResult;

      expect(tap.isError).toBe(true);
      expect(text(tap)).toBe(`INTERNAL_ERROR: ${CARD_INTERNAL_ERROR_MESSAGE}`);
      expect(text(tap)).not.toMatch(/action_run|jo@example\.com/);
      // The real error isn't lost: the server log keeps it for whoever debugs the tap.
      expect(loggedErrors).toContainEqual(['run_workspace_card failed unexpectedly', expect.objectContaining({ cardId: asked.cards[0]!.id, error: expect.stringContaining('duplicate key') })]);
    } finally {
      await server.close();
    }
  });

  it('refuses a card from a conversation another workspace holds', async () => {
    await db.insert(conversationSchema).values({ orgId: 'org_other', agentSlug: 'x', title: 'theirs' });
    const [theirs] = await db.select().from(conversationSchema).where(eq(conversationSchema.orgId, 'org_other'));
    const { client, server } = await setup();
    try {
      const out = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: theirs!.id, card_id: 'card_1', caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^CONVERSATION_NOT_FOUND/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a card whose action the workspace turned off after it was shown', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, rung: 'observe', riskTier: 'low' });
      const out = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^ACTION_DISABLED/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a draft card until the agent has drafted it', async () => {
    scriptedCardTurn({ topic: 'refund' });
    const { client, server } = await setup();
    try {
      const asked = await askForCard(client);
      const out = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^CARD_NEEDS_DRAFT/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a token that does not hold the action\'s grant', async () => {
    scriptedCardTurn(completeInput);
    const first = await setup();
    let asked: CardReply;
    try {
      asked = await askForCard(first.client);
    } finally {
      await first.server.close();
    }
    const server = await buildServer(config, { userId: 'token:t2', principal: { kind: 'user', id: 'token:t2', scope: { orgId: ORG }, grants: [] } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const out = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^FORBIDDEN/);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});

/**
 * A conversation in the test workspace with the end user's message in it.
 * @param content - What the end user said.
 */
async function conversationWith(content: string): Promise<number> {
  const conversation = await createConversation({ orgId: ORG, agentSlug: 'revenue-lead', createdBy: 'token:t1', surface: 'mcp' });
  await appendMessage({ orgId: ORG, conversationId: conversation.id, role: 'user', content });
  return conversation.id;
}

/**
 * Script the writer's model to answer every write with these tool arguments.
 * @param args - The `write_request` arguments.
 */
function scriptWriter(args: Record<string, unknown>) {
  const invoke = vi.fn().mockResolvedValue({ tool_calls: [{ name: 'write_request', args }] });
  requestWriterModel.mockReturnValue({ bindTools: () => ({ invoke }) });
  return invoke;
}

describe('talk_to_a_person', () => {
  it('writes the request from the conversation and runs it as the caller the app supplied, where the workspace lets an agent act on its own', async () => {
    await db.insert(trustRuleSchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, threshold: 0.5, enabled: 'true' });
    await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, rung: 'execute-within-bounds', riskTier: 'low', minConfidence: 0.5, source: 'trust.yaml' });
    const conversationId = await conversationWith('My order arrived damaged and I want a refund.');
    const invoke = scriptWriter(completeInput);
    const { client, server } = await setup();
    try {
      const tapped = parse<{ status: string; actionId: string; runId: number; result: { ticketFor: string } }>(await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper } }) as ToolResult);

      expect(tapped).toMatchObject({ status: 'done', actionId: CARD_ACTION_ID, result: { ticketFor: 'dana@example.com' } });
      expect(cardActionRuns).toEqual([{ input: completeInput, caller: tapper }]);
      // The writer was shown what the end user said.
      expect(JSON.stringify(invoke.mock.calls[0])).toContain('arrived damaged');
    } finally {
      await server.close();
    }
  });

  it('refuses with REQUEST_NOT_WRITTEN and opens nothing when neither write is usable', async () => {
    const conversationId = await conversationWith('I need help.');
    const invoke = scriptWriter({ topic: 'refund' });
    const { client, server } = await setup();
    try {
      const out = (await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toBe(`REQUEST_NOT_WRITTEN: ${REQUEST_NOT_WRITTEN_MESSAGE}`);
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(await db.select().from(actionRunSchema)).toHaveLength(0);
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses an action no end user may run with ACTION_NOT_RUNNABLE, before writing anything', async () => {
    const conversationId = await conversationWith('I need help.');
    const invoke = scriptWriter(completeInput);
    const { client, server } = await setup();
    try {
      const out = (await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: OWNS_KEY_ACTION_ID, caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^ACTION_NOT_RUNNABLE/);
      expect(invoke).not.toHaveBeenCalled();
      expect(cardActionRuns).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a tap that would run at once on a paused workspace with WORKSPACE_PAUSED, keeps the request waiting, and runs nothing', async () => {
    await db.insert(trustRuleSchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, threshold: 0.5, enabled: 'true' });
    await db.insert(autonomyPolicySchema).values({ orgId: ORG, actionId: CARD_ACTION_ID, rung: 'execute-within-bounds', riskTier: 'low', minConfidence: 0.5, source: 'trust.yaml' });
    const conversationId = await conversationWith('My order arrived damaged and I want a refund.');
    scriptWriter(completeInput);
    await db.update(projectSchema).set({ pausedAt: new Date(), pausedBy: 'token:t9', pausedNote: 'billing review' }).where(eq(projectSchema.id, ORG));
    const { client, server } = await setup();
    try {
      const out = (await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper } })) as ToolResult;
      const rows = await db.select().from(actionRunSchema);

      expect(out.isError).toBe(true);
      expect(text(out)).toBe(`WORKSPACE_PAUSED: ${PAUSED_TALK_MESSAGE}`);
      expect(text(out)).not.toContain('billing review');
      expect(cardActionRuns).toHaveLength(0);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'pending', executedAt: null });
    } finally {
      await server.close();
    }
  });

  it('answers an unexpected failure with fixed text, and logs where it failed without its message, which can quote the end user', async () => {
    const loggedErrors: unknown[][] = [];
    const logSpy = vi.spyOn(logger, 'error').mockImplementation((...args: unknown[]) => loggedErrors.push(args));
    onTestFinished(() => logSpy.mockRestore());
    const conversationId = await conversationWith('I need help.');
    failingTalk.mockRejectedValueOnce(new Error('insert into "action_run" values ($1) - params: {"email":"jo@example.com"} - duplicate key'));
    const { client, server } = await setup();
    try {
      const out = (await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper } })) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toBe(`INTERNAL_ERROR: ${TALK_INTERNAL_ERROR_MESSAGE}`);
      expect(text(out)).not.toMatch(/action_run|jo@example\.com/);
      expect(loggedErrors).toContainEqual(['talk_to_a_person failed unexpectedly', expect.objectContaining({ conversationId, kind: 'Error', frames: expect.stringContaining('at ') })]);
      // The message quotes what was being written, so it never reaches the log either.
      expect(JSON.stringify(loggedErrors)).not.toMatch(/jo@example\.com|duplicate key/);
    } finally {
      await server.close();
    }
  });
});

/** A second end user of the same app, who must not reach the first one's conversation. */
const otherCaller = { id: 'app-user-99', name: 'Sam Ortiz' };

/**
 * The end user a conversation is held to, as stored.
 * @param conversationId - The conversation.
 */
/** A conversation id no test creates, for the answer a missing conversation gets. */
const MISSING_CONVERSATION_ID = 999_999;

/**
 * A tool's answer with every number swapped for N, so a refusal naming one
 * conversation id compares equal to the same refusal naming another.
 * @param result - The tool's answer.
 */
function withoutNumbers(result: ToolResult): string {
  return text(result).replace(/\d+/g, 'N');
}

async function heldBy(conversationId: number): Promise<string | null> {
  const [row] = await db.select({ endUserId: conversationSchema.endUserId }).from(conversationSchema).where(eq(conversationSchema.id, conversationId));
  return row?.endUserId ?? null;
}

describe('ask_workspace end_user_id', () => {
  it('keeps the end user on a new conversation, trimmed, and continues it only for that same end user', async () => {
    scriptedTurn('Hello.');
    const { client, server } = await setup();
    try {
      const first = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Hi', agent_slug: 'revenue-lead', end_user_id: ' shopper-1 ' } }) as ToolResult);

      expect(await heldBy(first.conversationId)).toBe('shopper-1');

      const same = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Again', conversation_id: first.conversationId, end_user_id: 'shopper-1' } }) as ToolResult);

      expect(same.conversationId).toBe(first.conversationId);

      const other = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'Show me', conversation_id: first.conversationId, end_user_id: 'shopper-2' } })) as ToolResult;
      const unnamed = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'Show me', conversation_id: first.conversationId } })) as ToolResult;

      const missing = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'Show me', conversation_id: MISSING_CONVERSATION_ID, end_user_id: 'shopper-2' } })) as ToolResult;

      expect(text(other)).toMatch(/^CONVERSATION_NOT_FOUND/);
      // Word for word what a conversation that does not exist answers, so a refusal reveals nothing.
      expect(withoutNumbers(other)).toBe(withoutNumbers(missing));
      expect(withoutNumbers(unnamed)).toBe(withoutNumbers(missing));
      // Neither refusal ran a turn or saved the message.
      expect(runAgentDeep).toHaveBeenCalledTimes(2);

      const [conv] = await db.select().from(conversationSchema).where(eq(conversationSchema.id, first.conversationId));

      expect(conv).toMatchObject({ messageCount: 4, endUserId: 'shopper-1' });
    } finally {
      await server.close();
    }
  });

  it('gives a conversation no end user holds to the first end user who asks on it, and refuses the next one', async () => {
    scriptedTurn('Hello.');
    const { client, server } = await setup();
    try {
      const opened = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Hi', agent_slug: 'revenue-lead' } }) as ToolResult);

      expect(await heldBy(opened.conversationId)).toBeNull();

      parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Mine now', conversation_id: opened.conversationId, end_user_id: 'shopper-1' } }) as ToolResult);

      expect(await heldBy(opened.conversationId)).toBe('shopper-1');

      const second = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'No, mine', conversation_id: opened.conversationId, end_user_id: 'shopper-2' } })) as ToolResult;

      expect(text(second)).toMatch(/^CONVERSATION_NOT_FOUND/);
      expect(await heldBy(opened.conversationId)).toBe('shopper-1');
    } finally {
      await server.close();
    }
  });

  it('lets only one of two end users claiming the same conversation at once have it', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'revenue-lead', createdBy: 'token:t1', surface: 'mcp' });

    const claims = await Promise.all([
      claimConversationForEndUser({ orgId: ORG, id: conversation.id, endUserId: 'shopper-1' }),
      claimConversationForEndUser({ orgId: ORG, id: conversation.id, endUserId: 'shopper-2' }),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await heldBy(conversation.id)).toBe(claims[0] ? 'shopper-1' : 'shopper-2');
  });

  it('never lets another workspace claim a conversation, even one no end user holds yet', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'revenue-lead', createdBy: 'token:t1', surface: 'mcp' });

    expect(await claimConversationForEndUser({ orgId: 'org_other', id: conversation.id, endUserId: 'shopper-1' })).toBe(false);
    expect(await heldBy(conversation.id)).toBeNull();

    // Held by the same id in its own workspace: still not this workspace's to continue.
    expect(await claimConversationForEndUser({ orgId: ORG, id: conversation.id, endUserId: 'shopper-1' })).toBe(true);
    expect(await claimConversationForEndUser({ orgId: 'org_other', id: conversation.id, endUserId: 'shopper-1' })).toBe(false);
  });

  it('refuses an end_user_id that is blank once trimmed, or longer than a caller.id may be, and opens nothing', async () => {
    scriptedTurn('Hello.');
    const { client, server } = await setup();
    try {
      const blank = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'Hi', agent_slug: 'revenue-lead', end_user_id: '   ' } })) as ToolResult;
      const tooLong = (await client.callTool({ name: 'ask_workspace', arguments: { message: 'Hi', agent_slug: 'revenue-lead', end_user_id: 'a'.repeat(201) } })) as ToolResult;

      expect(blank.isError).toBe(true);
      expect(text(blank)).toMatch(/end_user_id/);
      expect(tooLong.isError).toBe(true);
      expect(text(tooLong)).toMatch(/end_user_id/);
      expect(await db.select().from(conversationSchema)).toHaveLength(0);

      // The longest id a caller.id may carry is kept whole.
      const longest = parse<Reply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Hi', agent_slug: 'revenue-lead', end_user_id: 'a'.repeat(200) } }) as ToolResult);

      expect(await heldBy(longest.conversationId)).toBe('a'.repeat(200));
    } finally {
      await server.close();
    }
  });

  it('refuses a card tap from a caller who is not the conversation\'s end user, runs nothing, and reads the end user\'s own caller.id trimmed', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = parse<CardReply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Open a ticket for the refund', agent_slug: 'revenue-lead', end_user_cards: true, end_user_id: tapper.id } }) as ToolResult);
      const refused = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: otherCaller } })) as ToolResult;
      const missing = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: MISSING_CONVERSATION_ID, card_id: asked.cards[0]!.id, caller: otherCaller } })) as ToolResult;

      expect(text(refused)).toMatch(/^CONVERSATION_NOT_FOUND/);
      expect(withoutNumbers(refused)).toBe(withoutNumbers(missing));
      expect(await db.select().from(actionRunSchema)).toHaveLength(0);

      // Padded, as an app may send it: caller.id is read trimmed, the way end_user_id was stored.
      const tapped = parse<{ status: string; outcome: string }>(await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: { ...tapper, id: ` ${tapper.id} ` } } }) as ToolResult);

      expect(tapped).toMatchObject({ status: 'pending', outcome: 'created' });
    } finally {
      await server.close();
    }
  });

  it('refuses a held conversation to a tap whose caller has no readable id, matches a padded id, and leaves an unheld one open', () => {
    const held = { endUserId: 'shopper-1' };

    expect(conversationAllowsCaller(held, undefined)).toBe(false);
    expect(conversationAllowsCaller(held, null)).toBe(false);
    expect(conversationAllowsCaller(held, { name: 'No id' })).toBe(false);
    expect(conversationAllowsCaller(held, { id: 42, name: 'Number id' })).toBe(false);
    expect(conversationAllowsCaller(held, { id: 'shopper-1', name: 'Holder' })).toBe(true);
    // A direct service call skips the tool's schema, so the id is trimmed here too.
    expect(conversationAllowsCaller(held, { id: ' shopper-1 ', name: 'Holder' })).toBe(true);
    expect(conversationAllowsCaller({ endUserId: null }, undefined)).toBe(true);
  });

  it('refuses a Talk to a person tap from a caller who is not the conversation\'s end user, before writing anything', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'revenue-lead', createdBy: 'token:t1', surface: 'mcp', endUserId: tapper.id });
    await appendMessage({ orgId: ORG, conversationId: conversation.id, role: 'user', content: 'My order arrived damaged.' });
    const invoke = scriptWriter(completeInput);
    const { client, server } = await setup();
    try {
      const refused = (await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversation.id, action_id: CARD_ACTION_ID, caller: otherCaller } })) as ToolResult;
      const missing = (await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: MISSING_CONVERSATION_ID, action_id: CARD_ACTION_ID, caller: otherCaller } })) as ToolResult;

      expect(text(refused)).toMatch(/^CONVERSATION_NOT_FOUND/);
      expect(withoutNumbers(refused)).toBe(withoutNumbers(missing));
      expect(invoke).not.toHaveBeenCalled();
      expect(await db.select().from(actionRunSchema)).toHaveLength(0);

      const tapped = parse<{ status: string }>(await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversation.id, action_id: CARD_ACTION_ID, caller: tapper } }) as ToolResult);

      expect(tapped.status).toBe('pending');
    } finally {
      await server.close();
    }
  });
});

type KeyedArgs = { message: string; idempotency_key?: string; end_user_id?: string; display_text?: string; conversation_id?: number; agent_slug?: string };

/**
 * Send one `ask_workspace` to the lead and hand back the raw tool answer.
 * @param client - The MCP client.
 * @param args - The tool arguments; the agent defaults to the lead.
 */
async function askRaw(client: Client, args: KeyedArgs): Promise<ToolResult> {
  return await client.callTool({ name: 'ask_workspace', arguments: { agent_slug: 'revenue-lead', ...args } }) as ToolResult;
}

/**
 * Every message row of a conversation, oldest first.
 * @param conversationId - The conversation.
 */
async function rowsOf(conversationId: number) {
  const rows = await db.select().from(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, conversationId));
  return rows.sort((a, b) => a.id - b.id);
}

/**
 * What the `conversationHistory` of the nth model run held, as `role: content`.
 * @param run - Zero-based index of the model run.
 */
function historyOfRun(run: number): string[] {
  const call = runAgentDeep.mock.calls[run]![0] as { conversationHistory: Array<{ role: string; content: string }> };
  return call.conversationHistory.map(turn => `${turn.role}: ${turn.content}`);
}

describe('ask_workspace idempotency_key', () => {
  it('replays the stored answer for a repeat: same ids, replayed true, one model run, one user row and one assistant row', async () => {
    scriptedTurn('Your order ships Friday.');
    const { client, server } = await setup();
    try {
      const first = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));
      const again = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(first.replayed).toBeUndefined();
      expect(again).toMatchObject({ replayed: true, reply: first.reply, conversationId: first.conversationId, turnId: first.turnId, userMessageId: first.userMessageId });
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
      expect((await rowsOf(first.conversationId)).map(r => r.role)).toEqual(['user', 'assistant']);
    } finally {
      await server.close();
    }
  });

  it('refuses a key sent with a different message, and runs nothing and writes nothing', async () => {
    scriptedTurn('Your order ships Friday.');
    const { client, server } = await setup();
    try {
      const first = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));
      const out = await askRaw(client, { message: 'Cancel my order', idempotency_key: 'send-1' });

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^IDEMPOTENCY_KEY_REUSED/);
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
      expect(await rowsOf(first.conversationId)).toHaveLength(2);
      expect(await db.select().from(conversationSchema)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('refuses a key sent for a different end user, so one end user never gets another\'s reply', async () => {
    scriptedTurn('Your order ships Friday.');
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1', end_user_id: 'shopper-1' });
      const out = await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1', end_user_id: 'shopper-2' });

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^IDEMPOTENCY_KEY_REUSED/);
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it('refuses a key sent with different display_text', async () => {
    scriptedTurn('Done.');
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'Draft the ticket for my refund', display_text: 'Draft my ticket', idempotency_key: 'send-1' });
      const out = await askRaw(client, { message: 'Draft the ticket for my refund', display_text: 'Something else', idempotency_key: 'send-1' });

      expect(text(out)).toMatch(/^IDEMPOTENCY_KEY_REUSED/);
    } finally {
      await server.close();
    }
  });

  it('keeps keys per token: another token\'s call with the same key runs its own turn', async () => {
    scriptedTurn('Your order ships Friday.');
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });
      const other = await askWorkspace({ orgId: ORG, actorId: 'token:t2', message: 'When does it ship?', agentSlug: 'revenue-lead', idempotencyKey: 'send-1' });

      expect(other.replayed).toBeUndefined();
      expect(runAgentDeep).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it('refuses a repeat with ASK_UNDERWAY while the first call still runs, then the first returns normally and a third repeat replays it', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    runAgentDeep.mockImplementation(async () => {
      await finished;
      return { response: 'Slow answer.', traceId: 't', toolCalls: [] };
    });
    const { client, server } = await setup();
    try {
      const firstCall = askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });
      await vi.waitFor(async () => expect(await db.select().from(askRequestSchema)).toHaveLength(1));
      const second = await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });

      expect(second.isError).toBe(true);
      expect(text(second)).toMatch(/^ASK_UNDERWAY/);

      finish();
      const first = parse<Reply & { replayed?: true }>(await firstCall);
      const third = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(first).toMatchObject({ reply: 'Slow answer.' });
      expect(first.replayed).toBeUndefined();
      expect(third).toMatchObject({ replayed: true, reply: 'Slow answer.', turnId: first.turnId });
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await server.close();
    }
  });

  it('reruns a failed first call in the same conversation without a second user row or the message in the history, and ends answered at attempt 2', async () => {
    runAgentDeep.mockRejectedValueOnce(new Error('model down'));
    const { client, server } = await setup();
    try {
      const failed = await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });

      expect(text(failed)).toMatch(/^AGENT_FAILED/);

      scriptedTurn('Your order ships Friday.');
      const rerun = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));
      const rows = await rowsOf(rerun.conversationId);

      expect(rerun.replayed).toBeUndefined();
      expect(rerun.reply).toBe('Your order ships Friday.');
      expect(await db.select().from(conversationSchema)).toHaveLength(1);
      expect(rows.filter(r => r.role === 'user')).toHaveLength(1);
      expect(rerun.userMessageId).toBe(rows.find(r => r.role === 'user')!.id);
      expect(historyOfRun(1).some(line => line.includes('When does it ship?'))).toBe(false);
      expect((runAgentDeep.mock.calls[1]![0] as { message: string }).message).toContain('When does it ship?');

      const [request] = await db.select().from(askRequestSchema);

      expect(request).toMatchObject({ state: 'answered', attempt: 2, conversationId: rerun.conversationId });
    } finally {
      await server.close();
    }
  });

  it('takes over a running row older than twice the turn limit and returns a normal, not replayed, result', async () => {
    runAgentDeep.mockRejectedValueOnce(new Error('process died'));
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });
      await db.update(askRequestSchema).set({ state: 'running', updatedAt: new Date(Date.now() - 60 * 60 * 1000) });
      scriptedTurn('Your order ships Friday.');
      const out = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(out.replayed).toBeUndefined();
      expect(out.reply).toBe('Your order ships Friday.');
      expect(runAgentDeep).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it('does not take over a running row younger than twice the turn limit', async () => {
    runAgentDeep.mockRejectedValueOnce(new Error('model down'));
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });
      await db.update(askRequestSchema).set({ state: 'running', updatedAt: new Date() });
      const out = await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });

      expect(text(out)).toMatch(/^ASK_UNDERWAY/);
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it('counts a reply cut at the time limit as answered: a repeat replays it, truncated, with one model run', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    runAgentDeep.mockImplementation(async (opts: { onEvent?: (e: unknown) => void }) => {
      opts.onEvent?.({ type: 'response_delta', delta: 'Half an answer' });
      await finished;
      return { response: 'Half an answer, and the rest.', traceId: 't', toolCalls: [] };
    });
    const input = { orgId: ORG, actorId: 'token:t1', message: 'Research the wiki for our voice', agentSlug: 'wiki-researcher', idempotencyKey: 'send-1', timeLimitMs: 50 };
    try {
      const first = await askWorkspace(input);
      const again = await askWorkspace(input);

      expect(first.truncated).toBe(true);
      expect(again).toMatchObject({ replayed: true, truncated: true, reply: 'Half an answer', turnId: first.turnId });
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
    } finally {
      finish();
    }
  });

  it('refuses a key longer than 200 characters at the boundary and accepts one of exactly 200', async () => {
    scriptedTurn('Ok.');
    const { client, server } = await setup();
    try {
      const tooLong = await askRaw(client, { message: 'Hi', idempotency_key: 'k'.repeat(201) });
      const longest = await askRaw(client, { message: 'Hi', idempotency_key: 'k'.repeat(200) });

      expect(tooLong.isError).toBe(true);
      expect(longest.isError).toBeFalsy();
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  it('fingerprints the trimmed message, so a repeat that differs only in padding is a retry', async () => {
    expect(askFingerprintOf({ message: 'Hi', conversationId: undefined, agentSlug: ' revenue-lead ', displayText: undefined }))
      .toBe(askFingerprintOf({ message: 'Hi', conversationId: undefined, agentSlug: 'revenue-lead', displayText: undefined }));

    scriptedTurn('Ok.');
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'Hi', idempotency_key: 'send-1' });
      const again = parse<Reply & { replayed?: true }>(await askRaw(client, { message: '  Hi  ', idempotency_key: 'send-1' }));

      expect(again.replayed).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('ignores a late finisher: attempt 1 answering after attempt 2 took over leaves attempt 2\'s reply stored and replayed', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    scriptedTurn('Attempt two reply.');
    runAgentDeep.mockImplementationOnce(async () => {
      await released;
      return { response: 'Attempt one reply.', traceId: 't1', toolCalls: [] };
    });
    const { client, server } = await setup();
    try {
      const slowFirst = askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });
      await vi.waitFor(() => expect(runAgentDeep).toHaveBeenCalledTimes(1));
      await db.update(askRequestSchema).set({ updatedAt: new Date(Date.now() - 60 * 60 * 1000) });
      const takeover = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(takeover.reply).toBe('Attempt two reply.');

      release();
      await slowFirst;
      const [request] = await db.select().from(askRequestSchema);
      const again = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(request).toMatchObject({ state: 'answered', attempt: 2 });
      expect(request!.resultJson).toMatchObject({ reply: 'Attempt two reply.' });
      expect(again).toMatchObject({ replayed: true, reply: 'Attempt two reply.' });
    } finally {
      release();
      await server.close();
    }
  });

  it('lets only one of two simultaneous takeovers of an aged row run the model; the other is told ASK_UNDERWAY', async () => {
    runAgentDeep.mockRejectedValueOnce(new Error('process died'));
    const { client, server } = await setup();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' });
      await db.update(askRequestSchema).set({ updatedAt: new Date(Date.now() - 60 * 60 * 1000) });
      runAgentDeep.mockImplementation(async () => {
        await released;
        return { response: 'Takeover reply.', traceId: 't', toolCalls: [] };
      });
      const calls = [askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }), askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' })];
      // The loser answers while the winner's model is still held.
      const loser = await Promise.race(calls);

      expect(text(loser)).toMatch(/^ASK_UNDERWAY/);

      release();
      const results = await Promise.all(calls);

      expect(results.filter(r => r.isError)).toHaveLength(1);
      expect(runAgentDeep).toHaveBeenCalledTimes(2);
      expect((await db.select().from(askRequestSchema))[0]).toMatchObject({ state: 'answered', attempt: 2 });
    } finally {
      release();
      await server.close();
    }
  });

  it('lets only one of two simultaneous first calls with the same key run: one model run, one request row, one conversation, the other ASK_UNDERWAY', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    runAgentDeep.mockImplementation(async () => {
      await released;
      return { response: 'Only reply.', traceId: 't', toolCalls: [] };
    });
    const { client, server } = await setup();
    try {
      const calls = [askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }), askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' })];
      const loser = await Promise.race(calls);

      expect(text(loser)).toMatch(/^ASK_UNDERWAY/);

      release();
      const results = await Promise.all(calls);

      expect(results.filter(r => r.isError)).toHaveLength(1);
      expect(runAgentDeep).toHaveBeenCalledTimes(1);
      expect(await db.select().from(askRequestSchema)).toHaveLength(1);
      expect(await db.select().from(conversationSchema)).toHaveLength(1);
    } finally {
      release();
      await server.close();
    }
  });

  it('reruns in the conversation a crashed first attempt made before it saved the message: no second conversation, exactly one user row', async () => {
    const conversation = await createConversation({ orgId: ORG, agentSlug: 'revenue-lead', createdBy: 'token:t1', surface: 'mcp' });
    await db.insert(askRequestSchema).values({
      orgId: ORG,
      actorId: 'token:t1',
      idempotencyKey: 'send-1',
      fingerprint: askFingerprintOf({ message: 'When does it ship?', conversationId: undefined, agentSlug: 'revenue-lead', displayText: undefined }),
      state: 'failed',
      conversationId: conversation.id,
      userMessageId: null,
    });
    scriptedTurn('Your order ships Friday.');
    const { client, server } = await setup();
    try {
      const out = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));
      const rows = await rowsOf(conversation.id);

      expect(out.conversationId).toBe(conversation.id);
      expect(await db.select().from(conversationSchema)).toHaveLength(1);
      expect(rows.filter(r => r.role === 'user')).toHaveLength(1);
      expect(rows.find(r => r.role === 'user')).toMatchObject({ id: out.userMessageId, content: 'When does it ship?' });
      expect((await db.select().from(askRequestSchema))[0]).toMatchObject({ state: 'answered', attempt: 2 });
    } finally {
      await server.close();
    }
  });

  it('keeps later messages in a rerun\'s history: a retry of A after B was answered sees B, and does not list A as history', async () => {
    runAgentDeep.mockRejectedValueOnce(new Error('model down'));
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-A' });
      const [conversation] = await db.select().from(conversationSchema);
      scriptedTurn('Returns take 30 days.');
      await askRaw(client, { message: 'And what about returns?', idempotency_key: 'send-B', conversation_id: conversation!.id });
      scriptedTurn('Your order ships Friday.');
      const rerun = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-A' }));
      const history = historyOfRun(2);

      expect(rerun.conversationId).toBe(conversation!.id);
      expect(history.some(line => line.includes('And what about returns?'))).toBe(true);
      expect(history.some(line => line.includes('Returns take 30 days.'))).toBe(true);
      expect(history.some(line => line.includes('When does it ship?'))).toBe(false);
      expect((await rowsOf(conversation!.id)).filter(r => r.role === 'user')).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('refuses a keyed ask with end_user_tokens and no end_user_id as VALIDATION_FAILED, before any source check, with nothing run or stored', async () => {
    scriptedTurn('Ok.');
    const { client, server } = await setup();
    try {
      const out = await client.callTool({ name: 'ask_workspace', arguments: { agent_slug: 'revenue-lead', message: 'Where is my order?', idempotency_key: 'send-1', end_user_tokens: { 'no-such-source': 'tok-1' } } }) as ToolResult;

      expect(out.isError).toBe(true);
      expect(text(out)).toMatch(/^VALIDATION_FAILED/);
      expect(runAgentDeep).not.toHaveBeenCalled();
      expect(await db.select().from(askRequestSchema)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('deletes the request row with its conversation, so a repeat of the key runs again instead of replaying a reply nobody can see', async () => {
    scriptedTurn('Your order ships Friday.');
    const { client, server } = await setup();
    try {
      const first = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(await db.select().from(askRequestSchema)).toHaveLength(1);

      await db.delete(conversationMessageSchema).where(eq(conversationMessageSchema.conversationId, first.conversationId));
      await db.delete(conversationSchema).where(eq(conversationSchema.id, first.conversationId));

      expect(await db.select().from(askRequestSchema)).toHaveLength(0);

      const again = parse<Reply & { replayed?: true }>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1' }));

      expect(again.replayed).toBeUndefined();
      expect(again.conversationId).not.toBe(first.conversationId);
      expect(runAgentDeep).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });
});

describe('ask_workspace display_text', () => {
  const PROMPT = 'Draft a support ticket from this conversation: topic, summary and what the customer wants.';

  it('stores the prompt as content and the label as displayContent, and the model reads the prompt', async () => {
    scriptedTurn('Drafted.');
    const { client, server } = await setup();
    try {
      const out = parse<Reply>(await askRaw(client, { message: PROMPT, display_text: ' Draft my ticket ' }));
      const [userRow] = await rowsOf(out.conversationId);

      expect(userRow).toMatchObject({ role: 'user', content: PROMPT, displayContent: 'Draft my ticket' });
      expect((runAgentDeep.mock.calls[0]![0] as { message: string }).message).toContain(PROMPT);
      expect(JSON.stringify(runAgentDeep.mock.calls[0]![0])).not.toContain('Draft my ticket');
    } finally {
      await server.close();
    }
  });

  it('shows the end user the label in history, and the message itself when no display_text was sent', async () => {
    scriptedTurn('Drafted.');
    const { client, server } = await setup();
    try {
      const labelled = parse<Reply>(await askRaw(client, { message: PROMPT, display_text: 'Draft my ticket', end_user_id: 'shopper-1' }));
      const plain = parse<Reply>(await askRaw(client, { message: 'Where is my order?', end_user_id: 'shopper-1' }));
      const labelledRead = await readEndUserMessages({ orgId: ORG, endUserId: 'shopper-1', conversationId: labelled.conversationId });
      const plainRead = await readEndUserMessages({ orgId: ORG, endUserId: 'shopper-1', conversationId: plain.conversationId });

      expect(labelledRead!.messages.find(m => m.role === 'user')!.content).toBe('Draft my ticket');
      expect(plainRead!.messages.find(m => m.role === 'user')!.content).toBe('Where is my order?');
    } finally {
      await server.close();
    }
  });

  it('titles a new conversation from the display text, not the hidden prompt', async () => {
    scriptedTurn('Drafted.');
    const { client, server } = await setup();
    try {
      const out = parse<Reply>(await askRaw(client, { message: PROMPT, display_text: 'Track my order' }));
      const [conversation] = await db.select().from(conversationSchema).where(eq(conversationSchema.id, out.conversationId));

      expect(conversation!.title).toBe('Track my order');
    } finally {
      await server.close();
    }
  });

  it('refuses display_text over 200 characters', async () => {
    scriptedTurn('Ok.');
    const { client, server } = await setup();
    try {
      const out = await askRaw(client, { message: PROMPT, display_text: 'x'.repeat(201) });

      expect(out.isError).toBe(true);
      expect(runAgentDeep).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

/**
 * Ask for a card as an end user, so the conversation is held by `tapper`.
 * @param client - The MCP client.
 */
async function askForCardAsTapper(client: Client): Promise<CardReply> {
  return parse<CardReply>(await client.callTool({ name: 'ask_workspace', arguments: { message: 'Open a ticket for the refund', agent_slug: 'revenue-lead', end_user_cards: true, end_user_id: tapper.id } }) as ToolResult);
}

/**
 * The `tap` rows of a conversation.
 * @param conversationId - The conversation.
 */
async function tapRowsOf(conversationId: number) {
  return (await rowsOf(conversationId)).filter(r => r.role === 'tap');
}

describe('tap rows', () => {
  it('writes one tap row for a tap that creates a run: the card label as content and the tap entry in runsJson', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      const tapped = parse<{ status: string; outcome: string; runId: number }>(await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } }) as ToolResult);
      const taps = await tapRowsOf(asked.conversationId);

      expect(tapped.outcome).toBe('created');
      expect(taps).toHaveLength(1);
      expect(taps[0]).toMatchObject({ content: 'Open a ticket' });
      expect(taps[0]!.runsJson).toEqual([expect.objectContaining({ type: 'tap', actionId: CARD_ACTION_ID, cardId: asked.cards[0]!.id, runId: tapped.runId, status: tapped.status, outcome: 'created' })]);
    } finally {
      await server.close();
    }
  });

  it('writes no second tap row when the same card is tapped again', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      const tapArgs = { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper };
      await client.callTool({ name: 'run_workspace_card', arguments: tapArgs });
      const second = parse<{ outcome: string; status: string }>(await client.callTool({ name: 'run_workspace_card', arguments: tapArgs }) as ToolResult);

      expect(second.outcome).not.toBe('created');
      expect(await tapRowsOf(asked.conversationId)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('writes no tap row for a refused tap', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      const out = (await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: 'no-such-card', caller: tapper } })) as ToolResult;

      expect(text(out)).toMatch(/^CARD_NOT_FOUND/);
      expect(await tapRowsOf(asked.conversationId)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('writes a Talk to a person tap row with the app\'s label and no cardId', async () => {
    const conversationId = await conversationWith('My order arrived damaged.');
    scriptWriter(completeInput);
    const { client, server } = await setup();
    try {
      const tapped = parse<{ runId: number; status: string }>(await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper, label: 'Talk to a person' } }) as ToolResult);
      const taps = await tapRowsOf(conversationId);

      expect(taps).toHaveLength(1);
      expect(taps[0]!.content).toBe('Talk to a person');

      const entry = (taps[0]!.runsJson as Array<Record<string, unknown>>)[0]!;

      expect(entry).toMatchObject({ type: 'tap', actionId: CARD_ACTION_ID, runId: tapped.runId, outcome: 'created' });
      expect(entry).not.toHaveProperty('cardId');
    } finally {
      await server.close();
    }
  });

  it('labels a Talk to a person tap with the action\'s registered name when no label is sent', async () => {
    const conversationId = await conversationWith('My order arrived damaged.');
    scriptWriter(completeInput);
    const { client, server } = await setup();
    try {
      await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper } });

      expect((await tapRowsOf(conversationId)).map(r => r.content)).toEqual(['Test card ticket']);
    } finally {
      await server.close();
    }
  });

  it('never replays a tap row to the model: a follow-up ask sees no entry with the tap label', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } });

      expect(await tapRowsOf(asked.conversationId)).toHaveLength(1);

      scriptedTurn('Anything else?');
      await askRaw(client, { message: 'Thanks', conversation_id: asked.conversationId, end_user_id: tapper.id });
      const history = (runAgentDeep.mock.calls.at(-1)![0] as { conversationHistory: Array<{ role: string; content: string }> }).conversationHistory;

      expect(history.length).toBeGreaterThan(0);
      expect(history.some(turn => turn.content === 'Open a ticket' || turn.role === 'tap')).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('writes a second tap row when Try again runs a retryable failure again (refreshed, done), and the first row says retryable', async () => {
    scriptedCardTurn(completeInput, FLAKY_ACTION_ID);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      const tapArgs = { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper };
      flakyFailure.message = 'the service was busy';
      const failed = parse<{ status: string; outcome: string; retryable?: true }>(await client.callTool({ name: 'run_workspace_card', arguments: tapArgs }) as ToolResult);

      expect(failed).toMatchObject({ status: 'failed', outcome: 'created', retryable: true });

      flakyFailure.message = null;
      const again = parse<{ status: string; outcome: string }>(await client.callTool({ name: 'run_workspace_card', arguments: tapArgs }) as ToolResult);
      const taps = await tapRowsOf(asked.conversationId);

      expect(again).toMatchObject({ status: 'done', outcome: 'refreshed' });
      expect(taps).toHaveLength(2);
      expect(taps[0]!.runsJson).toEqual([expect.objectContaining({ type: 'tap', status: 'failed', outcome: 'created', retryable: true })]);
      expect(taps[1]!.runsJson).toEqual([expect.objectContaining({ type: 'tap', status: 'done', outcome: 'refreshed' })]);
      expect(taps[1]!.runsJson![0]).not.toHaveProperty('retryable');
    } finally {
      await server.close();
    }
  });

  it('writes no second tap row when a tap after a non-retryable failure only refreshes the run back to pending', async () => {
    scriptedCardTurn(completeInput, FLAKY_ACTION_ID);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      const tapArgs = { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper };
      flakyFailure.message = 'the vendor rejected the input';
      const failed = parse<{ status: string; retryable?: true }>(await client.callTool({ name: 'run_workspace_card', arguments: tapArgs }) as ToolResult);

      expect(failed.status).toBe('failed');
      expect(failed.retryable).toBeUndefined();

      const again = parse<{ status: string; outcome: string }>(await client.callTool({ name: 'run_workspace_card', arguments: tapArgs }) as ToolResult);

      expect(again).toMatchObject({ status: 'pending', outcome: 'refreshed' });
      expect(await tapRowsOf(asked.conversationId)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('writes no tap row for a Talk to a person tap that answers already_underway while another tap holds the conversation', async () => {
    const conversationId = await conversationWith('My order arrived damaged.');
    scriptWriter(completeInput);
    const { client, server } = await setup();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const holding = withAdvisoryLock(`talk_to_a_person:${ORG}:${CARD_ACTION_ID}:c${conversationId}`, () => released);
      const tapped = parse<{ status: string; outcome: string; runId: number }>(await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: conversationId, action_id: CARD_ACTION_ID, caller: tapper } }) as ToolResult);

      expect(tapped).toMatchObject({ outcome: 'already_underway', runId: 0 });
      expect(await tapRowsOf(conversationId)).toHaveLength(0);
      expect(await db.select().from(actionRunSchema)).toHaveLength(0);

      release();
      await holding;
    } finally {
      release();
      await server.close();
    }
  }, 20_000);

  it('returns the tap row in the end user\'s history with role tap, the label, and what the tap did', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      const tapped = parse<{ runId: number; status: string; outcome: string }>(await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper } }) as ToolResult);
      const read = await readEndUserMessages({ orgId: ORG, endUserId: tapper.id, conversationId: asked.conversationId });
      const tap = read!.messages.find(m => m.role === 'tap');

      expect(tap).toMatchObject({ role: 'tap', content: 'Open a ticket', tap: { actionId: CARD_ACTION_ID, cardId: asked.cards[0]!.id, runId: tapped.runId, status: tapped.status, outcome: 'created' } });
    } finally {
      await server.close();
    }
  });
});

// The calling app draws the end user's message while it is sending, under its
// own id, and matches that copy to the row it reads back by `externalId`.
// Without it the app shows the message twice and keeps offering Try again
// after a timed-out send has been answered.
describe('externalId in the end user\'s history', () => {
  it('hands back the idempotency_key as externalId on the end user\'s message, and null on the agent\'s reply and on an unkeyed message', async () => {
    scriptedTurn('It ships in 3 days.');
    const { client, server } = await setup();
    try {
      const keyed = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: ' send-1 ', end_user_id: 'shopper-1' }));
      const plain = parse<Reply>(await askRaw(client, { message: 'Where is my order?', end_user_id: 'shopper-1' }));
      const keyedRead = await readEndUserMessages({ orgId: ORG, endUserId: 'shopper-1', conversationId: keyed.conversationId });
      const plainRead = await readEndUserMessages({ orgId: ORG, endUserId: 'shopper-1', conversationId: plain.conversationId });

      expect(keyedRead!.messages.find(m => m.role === 'user')!.externalId).toBe('send-1');
      expect(keyedRead!.messages.find(m => m.role === 'assistant')!.externalId).toBeNull();
      expect(plainRead!.messages.find(m => m.role === 'user')!.externalId).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('keeps the key on the one user row when a failed keyed send is sent again', async () => {
    runAgentDeep.mockRejectedValueOnce(new Error('model down'));
    const { client, server } = await setup();
    try {
      await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1', end_user_id: 'shopper-1' });
      scriptedTurn('Your order ships Friday.');
      const rerun = parse<Reply>(await askRaw(client, { message: 'When does it ship?', idempotency_key: 'send-1', end_user_id: 'shopper-1' }));
      const read = await readEndUserMessages({ orgId: ORG, endUserId: 'shopper-1', conversationId: rerun.conversationId });

      expect(read!.messages.filter(m => m.role === 'user').map(m => m.externalId)).toEqual(['send-1']);
    } finally {
      await server.close();
    }
  });

  it('hands back a card tap\'s external_id on its tap row in the end user\'s history', async () => {
    scriptedCardTurn(completeInput);
    const { client, server } = await setup();
    try {
      const asked = await askForCardAsTapper(client);
      await client.callTool({ name: 'run_workspace_card', arguments: { conversation_id: asked.conversationId, card_id: asked.cards[0]!.id, caller: tapper, external_id: 'tap-1' } });
      const read = await readEndUserMessages({ orgId: ORG, endUserId: tapper.id, conversationId: asked.conversationId });

      expect(read!.messages.find(m => m.role === 'tap')!.externalId).toBe('tap-1');
    } finally {
      await server.close();
    }
  });

  it('keeps a Talk to a person tap\'s external_id on its tap row, and null when the app sent none', async () => {
    const withId = await conversationWith('My order arrived damaged.');
    const withoutId = await conversationWith('My order never came.');
    scriptWriter(completeInput);
    const { client, server } = await setup();
    try {
      await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: withId, action_id: CARD_ACTION_ID, caller: tapper, label: 'Talk to a person', external_id: 'handoff-1' } });
      await client.callTool({ name: 'talk_to_a_person', arguments: { conversation_id: withoutId, action_id: CARD_ACTION_ID, caller: tapper, label: 'Talk to a person' } });

      expect((await tapRowsOf(withId)).map(row => row.externalId)).toEqual(['handoff-1']);
      expect((await tapRowsOf(withoutId)).map(row => row.externalId)).toEqual([null]);
    } finally {
      await server.close();
    }
  }, 20_000);
});
