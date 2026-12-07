import type { APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { expect, test } from '@playwright/test';

/**
 * AG-3686 — a name-only end-user tap over MCP.
 *
 * An app whose user has no email on file calls `run_workspace_card` with a
 * caller of `{ id, name }` and nothing else. This drives that call over real
 * HTTP against a real running app (`POST /api/mcp`, Streamable HTTP, a real
 * tenant Bearer token): no mocked database, no mocked auth. Unit coverage lives
 * in `src/services/chat/workspaceCards.test.ts`; this is the proof the caller
 * survives the route, the MCP input schema, the authz gate and the database.
 *
 * `zendesk.create_ticket` sets `cardRunnable.tapIsApproval`, so a tap runs at
 * once instead of waiting `pending` in Review. The seed configures NO zendesk
 * source and NO credential, so the action then fails on its own precheck and no
 * Zendesk call can happen. `failed` (and not `pending`) is therefore the proof
 * the tap ran at once.
 *
 * Fixtures come from `support/seed-name-only-tap.ts`, which seeds against
 * whatever `DATABASE_URL` the running app itself uses. Stored rows are read
 * back through `support/read-runs.ts`.
 *
 * Uses Playwright's `request` fixture only: no `page`, no browser launch.
 *
 * Run with: npx playwright test --project=mcp-name-only-tap
 * (point PLAYWRIGHT_BASE_URL at the app under test; see playwright.config.ts)
 */

type CardRef = { conversationId: number; cardId: string };
type SeedFixtures = {
  orgId: string;
  token: string;
  tap: CardRef;
  rejected: CardRef;
  /** `CARD_RUN_STATUSES` and `CARD_RUN_FAILED_MESSAGE`, read from the source so this spec never copies them. */
  statuses: string[];
  failedMessage: string;
};
type StoredRun = {
  id: number;
  actionId: string;
  status: string;
  proposal: { origin?: { approvedByTap?: boolean; caller?: Record<string, unknown> } } | null;
};

const SEED_SCRIPT = 'e2e/mcp-name-only-tap/support/seed-name-only-tap.ts';
const READ_SCRIPT = 'e2e/mcp-name-only-tap/support/read-runs.ts';

/**
 * Run a support script through `dotenv -c` (so it sees .env.local) and parse its one stdout JSON line.
 * @param script - Path of the script, from the package root.
 * @param args - The tool arguments (or script arguments).
 */
function runScript<T>(script: string, args: string[] = []): T {
  try {
    const output = execFileSync(
      'npx',
      ['dotenv', '-c', '--', 'npx', 'tsx', script, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(output.trim().split('\n').at(-1) ?? '') as T;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    if (stderr) {
      process.stderr.write(stderr);
    }
    const reason = stderr.trim().split('\n').at(-1) || (error instanceof Error ? error.message : String(error));
    throw new Error(`${script} failed: ${reason}`);
  }
}

let fixtures: SeedFixtures;

test.beforeAll(() => {
  fixtures = runScript<SeedFixtures>(SEED_SCRIPT);
});

const readRuns = () => runScript<StoredRun[]>(READ_SCRIPT, [fixtures.orgId]);

/**
 * One MCP `tools/call` over HTTP. The tool's text content is parsed as JSON when it is, else returned as the message.
 * @param request - Playwright request fixture.
 * @param name - MCP tool name.
 * @param args - The tool arguments (or script arguments).
 */
async function callTool(request: APIRequestContext, name: string, args: Record<string, unknown>) {
  const response = await request.post('/api/mcp', {
    headers: {
      authorization: `Bearer ${fixtures.token}`,
      // Streamable HTTP requires the client to accept both.
      accept: 'application/json, text/event-stream',
    },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  const body = await response.json();
  const text: string | undefined = body.result?.content?.[0]?.text;
  let parsed: unknown = text;
  try {
    parsed = text === undefined ? undefined : JSON.parse(text);
  } catch {
    // An error result carries a plain message, not JSON.
  }
  return {
    httpStatus: response.status(),
    rpcError: body.error as { message?: string } | undefined,
    isError: body.result?.isError === true,
    text,
    result: parsed as Record<string, any> | undefined,
  };
}

const NAME_ONLY_CALLER = { id: 'demo-golfer-1', name: 'Demo Golfer' };

test.describe('MCP run_workspace_card with a name-only caller', () => {
  test('accepts a caller with no email, runs the tap at once, and records who tapped', async ({ request }) => {
    const before = readRuns().length;

    const tap = await callTool(request, 'run_workspace_card', {
      conversation_id: fixtures.tap.conversationId,
      card_id: fixtures.tap.cardId,
      caller: NAME_ONLY_CALLER,
    });

    // (1) The call went through and the caller passed the tool's input schema.
    expect(tap.httpStatus).toBe(200);
    expect(tap.rpcError).toBeUndefined();
    expect(tap.isError, tap.text).toBe(false);
    expect(tap.text ?? '').not.toMatch(/invalid|email/i);

    // (2) `failed`, not `pending`: the tap ran at once, then the action failed
    // because the workspace has no zendesk source. The failure text is fixed,
    // never the action's own message.
    const result = tap.result!;

    expect(fixtures.statuses).toContain(result.status);
    expect(result.status).toBe('failed');
    expect(result.outcome).toBe('created');
    expect(result.actionId).toBe('zendesk.create_ticket');
    expect(result.error).toBe(fixtures.failedMessage);
    expect(result.runId).toBeGreaterThan(0);

    // (3) The stored run: failed, approved by the tap, and the caller exactly
    // as sent, with no `email` key at all.
    const runs = readRuns();

    expect(runs).toHaveLength(before + 1);

    const stored = runs.find(run => run.id === result.runId);

    expect(stored).toMatchObject({ actionId: 'zendesk.create_ticket', status: 'failed' });
    expect(stored?.proposal?.origin?.approvedByTap).toBe(true);
    expect(stored?.proposal?.origin?.caller).toEqual(NAME_ONLY_CALLER);
    expect(stored?.proposal?.origin?.caller).not.toHaveProperty('email');
  });

  test('refuses a caller with an empty email at the boundary and creates no run', async ({ request }) => {
    const before = readRuns().length;

    const refused = await callTool(request, 'run_workspace_card', {
      conversation_id: fixtures.rejected.conversationId,
      card_id: fixtures.rejected.cardId,
      caller: { ...NAME_ONLY_CALLER, email: '' },
    });

    // The MCP SDK answers a failed input schema as an error result (or a
    // JSON-RPC error), never as a run.
    expect(refused.rpcError !== undefined || refused.isError).toBe(true);
    expect(refused.result?.runId).toBeUndefined();
    expect(readRuns()).toHaveLength(before);
  });
});
