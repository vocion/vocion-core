/**
 * Claim-verified tool execution — the core side of the transport seam.
 *
 * The BYOA runtime artifact (packages/agent-runtime) executes NO domain
 * tools itself; it POSTs { tool, input } here with the invocation's
 * signed TenantClaim. We verify the claim, rebuild the exact
 * RuntimeContext the in-process harness would have used — FROM THE
 * CLAIM AND THE AGENT ROW, never from the request body — execute the
 * tool, and hand back its output plus any side-channel events it
 * emitted (documents, skill_result, hitl_gate…), which the artifact
 * re-emits into its SSE stream, and the cards among them that end the
 * turn (`handedOff`, `agents/handOff.ts`), where the artifact stops.
 *
 * Tenancy invariant: `orgId`, `userId`, `allowedSourceSlugs`, `missionSlug`,
 * `missionRunId`, `timeZone` and `pageContext` come exclusively from the
 * verified claim; the plugin list and the workspace zone are read from the
 * database for the claimed org. A caller can
 * only ever act inside the tenant scope core itself signed.
 */

import type { TenantClaim } from './claims';
import type { AgentEvent } from './types';
import { and, eq } from 'drizzle-orm';
import { getAction } from '@/libs/actions/registry';
import { db } from '@/libs/DB';
import { agentSchema } from '@/models/Schema';
import { withWorkProject } from '@/services/connect/connectionScope';
import { noteConnectionNeeded } from '@/services/connect/triedAndFailed';
import { verifyClaim } from './claims';
import { cardsEndingTurn, whoWaitsAtCards } from './handOff';
import { runtimeContextForAgent } from './runtimeContext';
import { buildDomainTools } from './tools/registry';
import { canonicalToolArgs, canonicalToolName, canonicalToolNames } from './tools/toolAliases';

/**
 * `handedOff`: the cards this call put in front of someone waiting at them,
 * by label. The container ends its turn before its next model call when it
 * hears one (`packages/agent-runtime/src/handOff.ts`). Absent when the call
 * put up none, or nobody is waiting (a mission run).
 */
export type ToolCallOutcome
  = | { ok: true; output: string; events: AgentEvent[]; handedOff?: string[] }
    | { ok: false; status: 401 | 403 | 404 | 500; error: string };

/**
 * The cards a call's events put in front of whoever is waiting at the turn's
 * cards, judged by the rule `runAgentDeep` arms its guard with
 * (`agents/handOff.ts`), read off the signed claim.
 * @param events - What the call emitted.
 * @param claim - The verified claim.
 */
function handedOffBy(events: readonly AgentEvent[], claim: TenantClaim): { handedOff?: string[] } {
  const cards = cardsEndingTurn(events, whoWaitsAtCards(claim), claim.endUserCards ? { getAction } : undefined);
  return cards.length > 0 ? { handedOff: cards } : {};
}

export async function executeToolCall(opts: {
  token: string;
  tool: string;
  input: Record<string, unknown>;
  /**
   * checkpoint_ns of the invocation inside the artifact's loop —
   * attribution metadata for the tool_call record, never a tenancy
   * input. Optional: older artifacts don't send it.
   */
  ns?: string;
}): Promise<ToolCallOutcome> {
  const verified = verifyClaim(opts.token);
  if (!verified.ok) {
    return { ok: false, status: 401, error: `invalid claim: ${verified.reason}` };
  }
  const claim = verified.claim;

  const [row] = await db
    .select()
    .from(agentSchema)
    .where(and(eq(agentSchema.orgId, claim.orgId), eq(agentSchema.slug, claim.agentSlug)));
  if (!row) {
    // The claim names an agent that doesn't exist in that org — either
    // stale or forged-scope; both are a refusal, not a 500.
    return { ok: false, status: 403, error: `agent ${claim.agentSlug} not found in claimed org` };
  }

  const events: AgentEvent[] = [];
  // The same context the in-process harness builds — plugins, zone, typed
  // filing tools and REST sources included — read per call because this
  // endpoint has no graph. Per-call facts come from the claim alone.
  // The person's own servers, read again per call from the signed claim:
  // only a person's chat turn carries `personTurn`, never a mission's.
  const { followingMcpSources } = await import('@/services/outboundMcp/followingSources');
  const followingMcp = claim.personTurn && !claim.missionRunId
    ? await followingMcpSources({ userId: claim.userId, orgId: claim.orgId, personTurn: true }).catch(() => [])
    : [];
  const ctx = await runtimeContextForAgent(claim.orgId, row, {
    ...(followingMcp.length > 0 ? { followingMcp } : {}),
    // The work's project comes from the signed claim alone; none is none.
    workProjectId: claim.workProjectId ?? null,
    ...(claim.endUserCards ? { endUserCards: true } : {}),
    ...(claim.endUserTokens ? { endUserTokens: claim.endUserTokens } : {}),
    userId: claim.userId,
    allowedSourceSlugs: claim.allowedSourceSlugs,
    missionSlug: claim.missionSlug,
    missionRunId: claim.missionRunId,
    conversationId: claim.conversationId,
    pageContext: claim.pageContext,
    timeZone: claim.timeZone,
    provider: 'runtime',
    emit: e => events.push(e),
  });

  // An old name (a renamed tool, `tools/toolAliases.ts`) runs as the tool it became.
  const toolName = canonicalToolName(opts.tool);
  const input = canonicalToolArgs(toolName, opts.input);
  const excludeTools = new Set(canonicalToolNames(ctx.harnessConfig.excludeTools));
  const toolObj = buildDomainTools(ctx).find(t => t.name === toolName && !excludeTools.has(t.name));
  if (!toolObj) {
    return { ok: false, status: 404, error: `unknown tool: ${opts.tool}` };
  }

  try {
    // The ns rides in as config metadata so the tool-call record can
    // attribute a delegated specialist's call, mirroring the local loop.
    // Run as the claim's project's work, so every credential the tool looks
    // up is resolved for it (`connectionScope.ts`).
    const raw = await withWorkProject(ctx.workProjectId ?? null, () => toolObj.invoke(
      input as never,
      opts.ns ? ({ metadata: { checkpoint_ns: opts.ns } } as never) : undefined,
    ));
    const output = typeof raw === 'string' ? raw : JSON.stringify(raw);
    // A call that could not run for want of a connection is what agents
    // tried and failed — the same record the in-process loop writes.
    void noteConnectionNeeded({ orgId: claim.orgId, userId: claim.userId, agentSlug: claim.agentSlug }, opts.tool, output);
    return { ok: true, output, events, ...handedOffBy(events, claim) };
  } catch (err) {
    // Tool errors return 200-shaped tool failures upstream (the model
    // should see them and recover); transport-level 500 is reserved for
    // our own bugs. Mirror the in-process behavior: message as output.
    const message = (err as Error).message ?? 'unknown';
    void noteConnectionNeeded({ orgId: claim.orgId, userId: claim.userId, agentSlug: claim.agentSlug }, opts.tool, message);
    return { ok: true, output: `Tool error: ${message}`, events, ...handedOffBy(events, claim) };
  }
}
