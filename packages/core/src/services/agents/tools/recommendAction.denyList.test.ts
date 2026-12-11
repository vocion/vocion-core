import type { AgentEvent, RuntimeContext } from '../types';
/**
 * `recommend_action` and the grants deny list: a denied action is never a
 * card, the agent is told why, and the tool does not describe it. An action
 * nobody denied is still offered. Fixtures are fictional (Northwind).
 */
import type { DenyLists } from '@/libs/actions/denyMatch';
import { describe, expect, it } from 'vitest';
import { recommendActionTool } from './recommendAction';

/** The langchain tool union's overloads defeat direct .invoke() typing. */
type Invokable = { invoke: (input: Record<string, unknown>) => Promise<string>; description: string };

/**
 * A turn's context carrying deny lists.
 * @param sink - Where emitted events land.
 * @param denyLists - The lists the turn was built with.
 */
function ctxWith(sink: AgentEvent[], denyLists?: DenyLists): RuntimeContext {
  return {
    orgId: 'org_rec_deny',
    userId: 'user-1',
    agentSlug: 'support-lead',
    connectorSources: [],
    objectTypeSlugs: [],
    searchConfig: {},
    harnessConfig: {},
    denyLists,
    emit: (event: AgentEvent) => {
      sink.push(event);
    },
    citationSeq: { current: 0 },
  } as unknown as RuntimeContext;
}

const WORKSPACE_DENIES_GMAIL: DenyLists = { workspace: ['gmail'], agent: [], agentSlug: 'support-lead' };
const AGENT_DENIES_SEND: DenyLists = { workspace: [], agent: ['send_email'], agentSlug: 'support-lead' };

const sendArgs = {
  action_id: 'gmail.send',
  action_input: { to: 'buyer@kestrel.example', subject: 'Following up', body: 'Short note.', draft: true },
  label: 'Draft the note to the buyer',
  rationale: 'The renewal is 11 days out.',
  confidence: 0.8,
};

describe('recommend_action with a deny list', () => {
  it('refuses a denied action with the deny sentence and emits no card', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWith(events, WORKSPACE_DENIES_GMAIL)) as unknown as Invokable;

    const out = JSON.parse(await tool.invoke(sendArgs));

    expect(out.ok).toBe(false);
    expect(out.error).toContain('Not allowed to run gmail.send');
    expect(out.error).toContain('"gmail" is on the workspace\'s deny list');
    expect(out.error).toContain('do not offer it another way');
    expect(events).toEqual([]);
  });

  it('names the agent\'s own list when that is the one that denies it', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWith(events, AGENT_DENIES_SEND)) as unknown as Invokable;

    const out = JSON.parse(await tool.invoke(sendArgs));

    expect(out.error).toContain('"send_email" is on the deny list of the agent support-lead');
    expect(events).toEqual([]);
  });

  it('does not list a denied action in the tool description, and still lists the others', async () => {
    const tool = recommendActionTool(ctxWith([], WORKSPACE_DENIES_GMAIL), { actionIds: ['gmail.send', 'chat.post_message'] }) as unknown as Invokable;

    expect(tool.description).not.toContain('gmail.send');
    expect(tool.description).toContain('chat.post_message');
  });

  it('does not offer a denied action in the "no such action" list either', async () => {
    const tool = recommendActionTool(ctxWith([], WORKSPACE_DENIES_GMAIL)) as unknown as Invokable;

    const out = JSON.parse(await tool.invoke({ ...sendArgs, action_id: 'nothing.here', action_input: {} }));
    const registered = String(out.error).split('Registered: ')[1]!.split('. Pick one')[0]!.split(', ');

    expect(registered).toContain('chat.post_message');
    expect(registered).not.toContain('gmail.send');
  });

  it('still emits the card for an action no list names', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWith(events, { workspace: ['hubspot'], agent: [], agentSlug: 'support-lead' })) as unknown as Invokable;

    await tool.invoke(sendArgs);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'recommended_action', recommendation: { actionId: 'gmail.send' } });
  });

  it('behaves as before with no lists on the turn', async () => {
    const events: AgentEvent[] = [];
    const tool = recommendActionTool(ctxWith(events)) as unknown as Invokable;

    await tool.invoke(sendArgs);

    expect(events).toHaveLength(1);
  });
});
