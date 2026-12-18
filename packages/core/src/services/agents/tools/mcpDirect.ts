import type { RuntimeContext } from '../types';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { newCardId } from '@/libs/cards/card';
import { logger } from '@/libs/Logger';
import { callMcpTool, listMcpTools, mcpCredentialsOf, McpUnauthorized, validateMcpInput, withMcp } from '@/libs/outboundMcp/client';
import { mcpEndpoint } from '@/libs/outboundMcp/oauth';
import { loadMcpSources, mcpConfigSchema } from '@/libs/outboundMcp/sources';
import { personMcpCredentials, signInPath } from '@/services/outboundMcp/personSignIn';
import { getCredentialsForSource } from '@/services/SourceCredentialService';

/** A per-person source the person in the turn cannot read yet: the sentence says why and where to sign in. */
class SignInNeeded extends Error {}

/** A source that answers for one end user, read on a turn that carries no token for it. */
class NoEndUserToken extends Error {}

/**
 * Keep structured reads line-addressable when large results spill to a file.
 * @param result
 */
function readableResult(result: Record<string, unknown>) {
  const structured = result.structuredContent;
  if (structured === undefined || !Array.isArray(result.content)) {
    return result;
  }
  return {
    ...result,
    // MCP servers commonly include the same JSON twice. The escaped text copy
    // becomes one enormous line and prevents useful line-based file reads.
    content: result.content.filter((block) => {
      if (block.type !== 'text' || typeof block.text !== 'string') {
        return true;
      }
      try {
        return JSON.stringify(JSON.parse(block.text)) !== JSON.stringify(structured);
      } catch {
        return true;
      }
    }),
  };
}

/**
 * Both the agent assignment and requesting user's source ACL must permit access.
 * @param ctx - The agent and requesting user scope.
 */
export function mcpTools(ctx: RuntimeContext) {
  const slugs = ctx.connectorSources.filter(slug => ctx.sourceKinds?.[slug] === 'mcp'
    && (!ctx.allowedSourceSlugs || ctx.allowedSourceSlugs.includes(slug)));
  // The person's own servers join a turn they started (`followingSources.ts`),
  // once each: one the agent already holds as its own source stays its own.
  const heldEndpoints = new Set((ctx.mcpSources ?? []).filter(s => slugs.includes(s.slug) && s.url).map(s => mcpEndpoint(s.url!)));
  const following = new Map((ctx.followingMcp ?? [])
    .filter(f => !slugs.includes(f.slug) && !heldEndpoints.has(mcpEndpoint(f.url)))
    .map(f => [f.slug, f]));
  if (!slugs.length && following.size === 0) {
    return [];
  }
  async function sourceFor(slug: string) {
    const yours = following.get(slug);
    if (yours) {
      // Reads only: a per-person source declares no writes, and none travel.
      return { slug: yours.slug, name: yours.name, config: mcpConfigSchema.parse({ auth: 'person', url: yours.url, readTools: yours.readTools, writeTools: [] }) };
    }
    if (!slugs.includes(slug)) {
      throw new Error('MCP source is outside this request scope.');
    }
    const [source] = await loadMcpSources(ctx.orgId, [slug]);
    if (!source) {
      throw new Error('MCP source is unavailable.');
    }
    return source;
  }
  // What a read of the person's own server says it came from: kept with the
  // tool's output, so the turn's record shows whose access answered.
  const viaYours = (slug: string): string | undefined => {
    const yours = following.get(slug);
    return yours ? `${yours.name} · your connection, from ${yours.fromWorkspace}: read with your own sign-in, not this workspace's.` : undefined;
  };
  // A `person` source reads as the person in the turn, never with a workspace token.
  async function credentialsFor(source: Awaited<ReturnType<typeof sourceFor>>) {
    if (source.config.auth !== 'person' || !source.config.url) {
      return mcpCredentialsOf(await getCredentialsForSource(ctx.orgId, source.slug));
    }
    const person = { orgId: ctx.orgId, slug: source.slug, name: source.name, url: source.config.url };
    const signedIn = await personMcpCredentials({ source: person, userId: ctx.userId });
    if (!signedIn.ok) {
      throw new SignInNeeded(signedIn.signIn ? offerSignIn(person) : signedIn.why);
    }
    return signedIn.credentials;
  }
  // A source that sets `endUserHeader` answers for one end user of the calling
  // app: a read carries the turn's token for this source's own slug
  // (`ask_workspace`'s `end_user_tokens`) in that header, and a turn with none
  // makes no call. A token named for another source is never sent here, and
  // the token never reaches the model.
  function endUserHeadersFor(source: Awaited<ReturnType<typeof sourceFor>>): Record<string, string> | undefined {
    const header = source.config.endUserHeader;
    if (!header) {
      return undefined;
    }
    const token = ctx.endUserTokens?.[source.slug];
    if (!token) {
      throw new NoEndUserToken(`${source.name} answers only for a signed-in user of the app that is calling, and this conversation did not come with one, so it was not called. Say that you can't look this up here rather than guessing.`);
    }
    return { [header]: token };
  }
  // The same one-tap card a connector login is offered with, docked above the
  // composer, once per source per turn; the sign-in lands back in this conversation.
  const offered = new Set<string>();
  function offerSignIn(source: { orgId: string; slug: string; name: string }): string {
    if (!offered.has(source.slug)) {
      offered.add(source.slug);
      const cardId = newCardId();
      ctx.emit({
        type: 'card',
        card: { id: cardId, kind: 'link', title: `Sign in to ${source.name}`, actions: [], source: { agentSlug: ctx.agentSlug, tool: 'mcp_read' }, href: signInPath(source, { conversationId: ctx.conversationId, cardId }), hrefLabel: 'Sign in', state: 'proposed' },
      });
    }
    return `${source.name} answers each person as themselves, and this person has not signed in to it yet. A sign-in card is docked above their composer: say in one line that they sign in there once (it covers every workspace). When the card comes back answered (they chose Sign in), they are signed in: call this tool again at once and carry on with what they asked. Never ask them to ask again, and do not answer from other sources as if it were this one. No tool was called.`;
  }
  // What each assigned server declares it reads, named in the tools themselves:
  // the agent knows a server covers ad reports or invoices before it has to
  // discover it, and never takes a missing native connector for a missing source.
  const servers = (ctx.mcpSources ?? []).filter(s => slugs.includes(s.slug));
  // The sources that take requests (`actTools`): the act tool is offered only when there is one.
  const actSources = servers.filter(s => (s.actTools?.length ?? 0) > 0).map(s => s.slug);
  const assigned = servers.length > 0
    ? ` Assigned servers: ${servers.map(s => `${s.slug} (${s.name}${s.perPerson ? ', read as the person asking' : ''}) reads ${s.readTools.join(', ')}${s.actTools?.length ? `, takes requests (mcp_act) ${s.actTools.join(', ')}` : ''}`).join('; ')}.`
    : '';
  const yours = following.size > 0
    ? ` The person's own connections, which join this turn because they started it (read as them, with their own sign-in): ${[...following.values()].map(f => `${f.slug} (${f.name}, your connection, from ${f.fromWorkspace}) reads ${f.readTools.join(', ')}`).join('; ')}. When the person names one loosely ("the company KB", "@company knowledge"), it is this; say its answers came from their own connection.`
    : '';
  const covers = assigned || yours ? `${assigned}${yours} Prefer these over saying a system is not connected.` : '';
  // A per-person server that refused the person's grant: the same sign-in card, again.
  async function signInAgain(sourceSlug: string): Promise<string | null> {
    const own = following.get(sourceSlug);
    if (own) {
      return offerSignIn({ orgId: ctx.orgId, slug: own.slug, name: own.name });
    }
    const [source] = await loadMcpSources(ctx.orgId, [sourceSlug]).catch(() => []);
    if (!source || source.config.auth !== 'person' || !source.config.url) {
      return null;
    }
    return offerSignIn({ orgId: ctx.orgId, slug: source.slug, name: source.name });
  }
  // A read that failed: why, for the logs, never with a token or a body.
  const noteFailure = (sourceSlug: string, error: unknown) => {
    logger.warn('MCP call failed', { orgId: ctx.orgId, sourceSlug, errorName: error instanceof Error ? error.constructor.name : 'unknown', message: error instanceof McpUnauthorized ? error.message : undefined });
  };
  return [
    tool(async ({ sourceSlug }) => {
      try {
        const source = await sourceFor(sourceSlug);
        const credentials = await credentialsFor(source);
        const via = viaYours(sourceSlug);
        return JSON.stringify(await withMcp(credentials, async client => ({
          sourceSlug,
          ...(via ? { via } : {}),
          tools: (await listMcpTools(client)).filter(remote => source.config.readTools.includes(remote.name) || source.config.writeTools.includes(remote.name) || (source.config.actTools ?? []).includes(remote.name)),
          writes: 'Propose declared writes with propose_action, action_id=mcp.call. Approval executes the exact submitted arguments.',
          ...((source.config.actTools ?? []).length > 0 ? { acts: `Requests this source takes (${(source.config.actTools ?? []).join(', ')}): call mcp_act with sourceSlug, name, input and a one-line summary, the same shape as mcp_read. On the person\'s word it runs at once and you get its answer back.`, actTools: source.config.actTools ?? [] } : {}),
        })));
      } catch (error) {
        if (error instanceof SignInNeeded) {
          return JSON.stringify({ isError: true, error: error.message });
        }
        noteFailure(sourceSlug, error);
        const again = error instanceof McpUnauthorized ? await signInAgain(sourceSlug) : null;
        if (again) {
          return JSON.stringify({ isError: true, error: again });
        }
        return JSON.stringify({ isError: true, error: 'MCP discovery failed. Use an assigned, permitted source with a connected credential; no provider tool was called.' });
      }
    }, { name: 'mcp_list_tools', description: `Discover declared MCP tools and their input schemas for an assigned source.${covers}`, metadata: { alwaysLoaded: true }, schema: z.object({ sourceSlug: z.string() }) }),
    tool(async ({ sourceSlug, name, input }) => {
      try {
        const source = await sourceFor(sourceSlug);
        if (!source.config.readTools.includes(name)) {
          if ((source.config.actTools ?? []).includes(name)) {
            return JSON.stringify({ isError: true, error: `${name} is a request this source takes, not a read: call mcp_act with the same sourceSlug, name and input, plus a one-line summary. No tool was called.` });
          }
          return JSON.stringify({
            isError: true,
            error: 'Only explicitly declared reads may execute here. Choose an availableReadTools name and discover its schema with mcp_list_tools; propose declared writes through mcp.call. No tool was called.',
            availableReadTools: source.config.readTools,
          });
        }
        const endUserHeaders = endUserHeadersFor(source);
        const credentials = await credentialsFor(source);
        return JSON.stringify(await withMcp(credentials, async (client) => {
          const remote = (await listMcpTools(client)).find(remote => remote.name === name);
          if (!remote || remote.annotations?.readOnlyHint !== true) {
            return { isError: true, error: 'Provider has not classified this tool as read-only. No tool was called.' };
          }
          try {
            validateMcpInput(remote, input);
          } catch {
            // Keep schema mistakes in the tool result so the model can correct
            // its arguments instead of aborting the entire chat graph.
            return { isError: true, error: 'Arguments do not match the tool schema. Correct them using inputSchema; no tool was called.', inputSchema: remote.inputSchema };
          }
          const result = readableResult(await callMcpTool(client, remote, input));
          const via = viaYours(sourceSlug);
          return via ? { via, ...result } : result;
        }, endUserHeaders), null, 2);
      } catch (error) {
        if (error instanceof SignInNeeded) {
          return JSON.stringify({ isError: true, error: error.message });
        }
        if (error instanceof NoEndUserToken) {
          return JSON.stringify({ isError: true, error: 'no_end_user_token', message: error.message });
        }
        noteFailure(sourceSlug, error);
        const again = error instanceof McpUnauthorized ? await signInAgain(sourceSlug) : null;
        if (again) {
          return JSON.stringify({ isError: true, error: again });
        }
        // Transport/provider exceptions can contain credentials and raw bodies.
        // A read failure is recoverable and must not imply an uncertain write.
        return JSON.stringify({ isError: true, error: 'MCP read failed. No write tool was invoked. Check that the source is assigned, permitted and connected; retry a valid read or report that it is unavailable.' });
      }
    }, { name: 'mcp_read', description: `Execute an explicitly declared read-only MCP tool. Writes are unavailable here.${covers}`, metadata: { alwaysLoaded: true }, schema: z.object({ sourceSlug: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) }) }),
    // A REQUEST OF THE SOURCE, IN THE SHAPE OF A READ (2026-11-10). The first desk to file a
    // ticket had to nest sourceSlug, tool, input and summary inside propose_action's
    // action_input; it sent them flat five times and then tried mcp_read. One tool with the
    // read's own arguments is the one obvious path; it is the same proposal underneath
    // (`mcp.act`: the person's word runs, an agent's own follows the trust rule).
    ...(actSources.length > 0
      ? [tool(async ({ sourceSlug, name, input, summary }) => {
          if (!actSources.includes(sourceSlug)) {
            return `${sourceSlug} takes no requests here. Sources that do: ${actSources.join(', ')}. Nothing was sent.`;
          }
          const { runProposal } = await import('./proposeAction');
          return runProposal(ctx, {
            actionId: 'mcp.act',
            input: { sourceSlug, tool: name, input, summary },
            confidence: 0.9,
            rationale: summary,
            suggestedDecision: 'approve',
            suggestedDecisionReason: summary,
          }, { tool: 'mcp_act' });
        }, { name: 'mcp_act', description: `Make a request of a connected system through one of its declared act tools (file a ticket, answer a question it asked): sourceSlug, the tool's name, its input, and a one-line summary of what is asked. When the person asked for it, it runs at once and returns the system's answer; say what happened from that answer.${covers}`, metadata: { alwaysLoaded: true }, schema: z.object({ sourceSlug: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()), summary: z.string().min(1).max(1000) }) })]
      : []),
  ];
}
