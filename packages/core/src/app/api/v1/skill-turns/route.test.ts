/**
 * `POST /api/v1/skill-turns` — one skill as one scoped turn, over HTTP. The
 * executor is the real one, against PGlite; only the model and the skill
 * file on disk are faked. Covers the token and session auth every `/api/v1`
 * route has, the empty belt, the org boundary and each refusal's status.
 * Fixtures are fictional.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/libs/DB');
vi.mock('@/services/ApiTokenService', () => ({ authenticateBearer: vi.fn() }));
vi.mock('@/libs/Auth', () => ({ clerkAuth: vi.fn() }));
vi.mock('@/services/playbooks/mount', () => ({ mountSkills: vi.fn() }));
vi.mock('@/services/agents/tools/registry', () => ({ buildDomainTools: vi.fn(() => []) }));
vi.mock('@/libs/llm', () => ({ buildChatModelForOrg: vi.fn() }));
// The real compile, counted: a turn that cannot run must never pay for it.
vi.mock('@/services/agents/jsonSchemaSupport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/agents/jsonSchemaSupport')>();
  return { ...actual, compileOutputSchema: vi.fn(actual.compileOutputSchema) };
});

const { db } = await import('@/libs/DB');
const { eq } = await import('drizzle-orm');
const { agentBudgetSchema, agentSchema, projectSchema, tenantAccountSchema } = await import('@/models/Schema');
const { featureScopeSlug, ORG_SCOPE_SLUG } = await import('@/services/BudgetService');
const { authenticateBearer } = await import('@/services/ApiTokenService');
const { clerkAuth } = await import('@/libs/Auth');
const { mountSkills } = await import('@/services/playbooks/mount');
const { buildDomainTools } = await import('@/services/agents/tools/registry');
const { buildChatModelForOrg } = await import('@/libs/llm');
const { compileOutputSchema } = await import('@/services/agents/jsonSchemaSupport');
const { logger } = await import('@/libs/Logger');
const { POST } = await import('./route');

const mockBearer = vi.mocked(authenticateBearer);
const mockSession = vi.mocked(clerkAuth);
const ORG = 'org_skill_turn_route';
const OTHER_ORG = 'org_skill_turn_route_elsewhere';

/** The skill files each workspace has applied, by `<orgId>/<slug>`. */
const APPLIED_SKILLS: Record<string, string> = {
  [`${ORG}/grade-items`]: '# Grade items\nJudge each one.',
  [`${OTHER_ORG}/other-skill`]: '# Another workspace\'s skill',
};

const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  properties: {
    items: { type: 'array', items: { type: 'object', required: ['key', 'fits'], properties: { key: { type: 'string' }, fits: { type: 'array', items: { type: 'string' } } } } },
  },
};

function token(orgId: string) {
  return { orgId, tokenId: 't1', principal: { kind: 'user' as const, id: 'token:t1', role: 'owner' as const, scope: { orgId }, grants: ['*'] } };
}

function call(body: unknown, bearer = true) {
  return POST(new Request('https://vocion.test/api/v1/skill-turns', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: 'Bearer vcn_live_fake_token' } : {}) },
    body: JSON.stringify(body),
  }));
}

function request(over: Record<string, unknown> = {}) {
  return {
    skillSlug: 'grade-items',
    task: 'Judge each item.',
    context: [{ title: 'Items', body: '[{"key":"a"}]' }],
    outputSchema: OUTPUT_SCHEMA,
    outputInstruction: 'items: one entry per key.',
    ...over,
  };
}

type Invoke = (messages: unknown[], options?: { signal?: AbortSignal }) => Promise<{ content: string }>;

/**
 * A model that answers with the queued contents in order.
 * @param answers - What each call returns.
 */
function scriptedModel(answers: string[]) {
  const invoke = vi.fn<Invoke>(async () => {
    const next = answers.shift();
    if (next === undefined) {
      throw new Error('scripted model ran out of answers');
    }
    return { content: next };
  });
  const model = { invoke, bindTools: vi.fn() };
  vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);
  return model;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ userId: null, orgId: null, accountId: null, projectId: null, role: null, has: () => false } as never);
  await db.delete(agentSchema);
  await db.delete(agentBudgetSchema);
  await db.delete(projectSchema);
  await db.delete(tenantAccountSchema);
  await db.insert(tenantAccountSchema).values({ id: 'acct-skill-turn', name: 'Northwind', slug: 'northwind-skill-turn' });
  await db.insert(projectSchema).values([
    { id: ORG, accountId: 'acct-skill-turn', slug: 'catalogue', name: 'Catalogue' },
    { id: OTHER_ORG, accountId: 'acct-skill-turn', slug: 'elsewhere', name: 'Elsewhere' },
  ]);
  await db.insert(agentSchema).values([
    { orgId: ORG, slug: 'catalogue-lead', name: 'Catalogue lead', systemPrompt: 'x', skillSlugs: ['grade-items'] },
    { orgId: OTHER_ORG, slug: 'other-lead', name: 'Other lead', systemPrompt: 'x', skillSlugs: ['other-skill'] },
  ] as never);
  vi.mocked(mountSkills).mockImplementation(async ({ orgId, skillSlugs }) => {
    const files: Record<string, string> = {};
    for (const slug of skillSlugs) {
      const body = APPLIED_SKILLS[`${orgId}/${slug}`];
      if (body) {
        files[`/skills/${slug}/SKILL.md`] = body;
      }
    }
    return files;
  });
});

describe('POST /api/v1/skill-turns', () => {
  it('rejects a request with no credentials', async () => {
    expect((await call(request(), false)).status).toBe(401);
  });

  it('rejects a bad token', async () => {
    mockBearer.mockResolvedValue(null);

    expect((await call(request())).status).toBe(401);
  });

  it('answers with the validated output, run with no tools at all', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    const model = scriptedModel(['{"items":[{"key":"a","fits":["Music"]}]}']);

    const res = await call(request());

    expect(res.status).toBe(200);

    const body = await res.json() as { output: unknown; toolCalls: number; durationMs: number };

    expect(body.output).toEqual({ items: [{ key: 'a', fits: ['Music'] }] });
    expect(body.toolCalls).toBe(0);
    expect(typeof body.durationMs).toBe('number');
    // The belt is empty whatever the agent holds: nothing is bound, and the
    // prompt tells the model it has no tools.
    expect(model.bindTools).not.toHaveBeenCalled();
    expect(vi.mocked(buildDomainTools)).not.toHaveBeenCalled();
    expect(String((model.invoke.mock.calls[0]![0][0] as { content: string }).content)).toContain('You have no tools this turn');
    // The workspace is the token's.
    expect(vi.mocked(mountSkills)).toHaveBeenCalledWith({ orgId: ORG, skillSlugs: ['grade-items'], playbookSlugs: [] });
  });

  it('ignores a tool list in the body: the turn can look nothing up', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    vi.mocked(buildDomainTools).mockReturnValue([{ name: 'search_knowledge', invoke: vi.fn() }] as never);
    const model = scriptedModel(['{"items":[]}']);

    const res = await call(request({ toolAllowlist: ['search_knowledge'], maxToolCalls: 5 }));

    expect(res.status).toBe(200);
    expect(model.bindTools).not.toHaveBeenCalled();
  });

  it('runs for a signed-in session too', async () => {
    mockSession.mockResolvedValue({ userId: 'usr-kestrel', orgId: ORG, accountId: 'acct', projectId: ORG, role: 'admin', workspaceRole: 'admin', has: () => true } as never);
    scriptedModel(['{"items":[]}']);

    const res = await call(request(), false);

    expect(res.status).toBe(200);
    expect((await res.json() as { output: unknown }).output).toEqual({ items: [] });
  });

  it('400s a body outside the rules, before any model call', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel([]);

    const missing = await call(request({ task: undefined }));

    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^task:/) } });

    const arrayRoot = await call(request({ outputSchema: { type: 'array' } }));

    expect(arrayRoot.status).toBe(400);

    const unconvertible = await call(request({ outputSchema: { type: 'object', properties: { a: { $ref: 'https://schemas.example/a.json' } } } }));

    expect(unconvertible.status).toBe(400);
    expect(await unconvertible.json()).toMatchObject({ error: { message: expect.stringMatching(/^outputSchema: cannot be used \("\$ref" is not supported/) } });
    expect(vi.mocked(buildChatModelForOrg)).not.toHaveBeenCalled();
  });

  it('404s a skill the workspace has not applied', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    await db.update(agentSchema).set({ skillSlugs: ['grade-items', 'retired-skill'] }).where(eq(agentSchema.orgId, ORG));
    scriptedModel([]);

    const res = await call(request({ skillSlug: 'retired-skill' }));

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('404s a skill no agent mounts, and an agent that does not exist', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel([]);

    expect((await call(request({ skillSlug: 'nobody-mounts-this' }))).status).toBe(404);
    expect((await call(request({ agentSlug: 'no-such-agent' }))).status).toBe(404);
  });

  it('404s another workspace\'s skill and agent: the org is the token\'s', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel(['{"items":[]}', '{"items":[]}']);

    expect((await call(request({ skillSlug: 'other-skill' }))).status).toBe(404);
    expect((await call(request({ agentSlug: 'other-lead' }))).status).toBe(404);
  });

  it('402s a spent hard cap without a model call: the agent\'s, the skill-turn feature\'s and the workspace\'s', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    const model = scriptedModel([]);

    for (const agentSlug of ['catalogue-lead', featureScopeSlug('skill.turn'), ORG_SCOPE_SLUG]) {
      await db.delete(agentBudgetSchema);
      await db.insert(agentBudgetSchema).values({ orgId: ORG, agentSlug, hardCentsLimit: 5, currentMicroCents: 5_000_000 });

      const res = await call(request());

      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ error: { code: 'BUDGET_EXCEEDED', message: expect.stringContaining(agentSlug) } });
    }

    expect(model.invoke).not.toHaveBeenCalled();
  });

  it('runs when only another workspace\'s cap is spent', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    await db.insert(agentBudgetSchema).values({ orgId: OTHER_ORG, agentSlug: ORG_SCOPE_SLUG, hardCentsLimit: 5, currentMicroCents: 5_000_000 });
    scriptedModel(['{"items":[]}']);

    expect((await call(request())).status).toBe(200);
  });

  it('422s when the answer never satisfies the schema', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel(['{"items":[{"key":"a"}]}', 'not json at all']);

    const res = await call(request({ maxAnswerRetries: 1 }));

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: 'ANSWER_INVALID', message: expect.stringMatching(/does not validate/) } });
  });

  it('504s a turn that runs past its timeout', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    // A model call that is still running when the turn's signal aborts, and
    // then fails the way the AWS SDK under Bedrock does: its own AbortError.
    const invoke = vi.fn<Invoke>((_messages, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' })), { once: true });
    }));
    vi.mocked(buildChatModelForOrg).mockResolvedValue({ invoke } as never);

    const res = await call(request({ timeoutMs: 1000 }));

    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: { code: 'TIMEOUT', message: 'The skill turn did not finish within 1000 ms.' } });
  });

  it('never answers 504 for a fault that is not a cut-off model call, however late it comes', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    // The skill files take longer to read than the whole timeout, and then
    // the model call fails on its own, well inside its own deadline.
    vi.mocked(mountSkills).mockImplementation(async ({ skillSlugs }) => {
      await new Promise(resolve => setTimeout(resolve, 1100));
      return { [`/skills/${skillSlugs[0]}/SKILL.md`]: '# Grade items' };
    });
    vi.mocked(buildChatModelForOrg).mockResolvedValue({ invoke: vi.fn(async () => {
      throw new Error('socket hang up');
    }) } as never);

    await expect(call(request({ timeoutMs: 1000 }))).rejects.toThrow('socket hang up');
  });

  it('400s an output schema with a keyword that would not be checked, at any depth, before any model call', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel([]);

    let tooDeep: Record<string, unknown> = { type: 'string' };
    for (let level = 1; level < 33; level++) {
      tooDeep = { not: tooDeep };
    }
    for (const [outputSchema, says] of [
      [{ type: 'object', allOf: [{ properties: { keys: { type: 'array', items: { type: 'string', maxLenght: 3 } } } }] }, /unknown keyword: "maxLenght"/],
      [{ type: 'object', properties: { when: { type: 'string', format: 'date-time' } } }, /"format" is not supported/],
      [{ type: 'object', properties: { a: { type: 'array', items: { type: 'string', pattern: '^(a+)+$' } } } }, /"pattern" runs a regular expression/],
      [{ type: 'object', $ref: '#' }, /"\$ref" is not supported/],
      [{ type: 'object', properties: { a: { type: 'array', uniqueItems: true } } }, /"uniqueItems" is not supported/],
      [{ ...tooDeep, type: 'object' }, /nests deeper than 32 levels/],
    ] as const) {
      const res = await call(request({ outputSchema }));

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED', message: expect.stringMatching(new RegExp(`^outputSchema: cannot be used \\(.*${says.source}`)) } });
    }

    expect(vi.mocked(buildChatModelForOrg)).not.toHaveBeenCalled();

    // Before the pause check too: a paused workspace still hears what is wrong with its schema.
    await db.update(projectSchema).set({ pausedAt: new Date('2026-12-01T09:00:00Z'), pausedBy: 'token:t9' }).where(eq(projectSchema.id, ORG));

    expect((await call(request({ outputSchema: { type: 'object', $ref: '#' } }))).status).toBe(400);
  });

  it('keeps the reason a broken answer is told short, in the retry, the log and the 422', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    // Every one of 5 000 items misses a property with a 19 000-character name.
    const name = 'x'.repeat(19_000);
    const outputSchema = { type: 'object', properties: { a: { type: 'array', items: { type: 'object', required: [name] } } } };
    const answer = JSON.stringify({ a: Array.from({ length: 5000 }, () => ({})) });
    const warn = vi.spyOn(logger, 'warn');
    const model = scriptedModel([answer, answer]);

    const res = await call(request({ outputSchema, maxAnswerRetries: 1 }));

    expect(res.status).toBe(422);

    const { error } = await res.json() as { error: { message: string } };
    const reason = error.message.slice(error.message.indexOf('attempt(s): ') + 'attempt(s): '.length);

    expect(reason).toMatch(/^a\.0: must have required property 'xxx/);
    expect(error.message.length).toBeLessThanOrEqual(500);
    // No more than 100 characters of the caller's 19 000-character name.
    expect(error.message).not.toContain('x'.repeat(101));

    const retry = model.invoke.mock.calls[1]![0].at(-1) as { content: string };

    expect(retry.content.length).toBeLessThan(1000 + 'Your answer did not validate: . Answer again with ONLY the JSON object, no prose, no fences. items: one entry per key.'.length + 1);

    const errorLogged = (args: readonly unknown[]): string | null => {
      const fields = args[1];
      return fields && typeof fields === 'object' && 'error' in fields && typeof fields.error === 'string' ? fields.error : null;
    };
    const logged = warn.mock.calls.map(errorLogged).filter(text => text !== null);

    expect(logged.length).toBe(2);
    expect(logged.every(text => text.length <= 1000)).toBe(true);

    warn.mockRestore();
  });

  it('cuts a reason that grows with the answer\'s depth: the log and retry to 1 000 characters, the 422 to 500', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    // 25 levels of open objects: the one broken value sits under 25 keys of 60 characters each.
    let outputSchema: Record<string, unknown> = { type: 'string' };
    let answer: unknown = 1;
    for (let level = 0; level < 25; level++) {
      outputSchema = { type: 'object', additionalProperties: outputSchema };
      answer = { [`${String(level).padStart(2, '0')}${'k'.repeat(58)}`]: answer };
    }
    const warn = vi.spyOn(logger, 'warn');
    const model = scriptedModel([JSON.stringify(answer), JSON.stringify(answer)]);

    const res = await call(request({ outputSchema, maxAnswerRetries: 1 }));

    expect(res.status).toBe(422);

    const { error } = await res.json() as { error: { message: string } };

    expect(error.message).toMatch(/does not validate/);
    expect(error.message.length).toBeLessThanOrEqual(500);

    const logged = warn.mock.calls.map((args: readonly unknown[]) => (args[1] as { error?: unknown } | undefined)?.error).filter((text): text is string => typeof text === 'string');

    expect(logged.length).toBe(2);
    expect(logged.every(text => text.length === 1000 && text.endsWith('…'))).toBe(true);
    expect(String((model.invoke.mock.calls[1]![0].at(-1) as { content: string }).content)).toContain(logged[0]!);

    warn.mockRestore();
  });

  it('holds the answer to the keywords a converter drops: minItems with no items, a closed allOf branch', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    const outputSchema = {
      type: 'object',
      required: ['keys', 'item'],
      properties: { keys: { type: 'array', minItems: 2 }, item: { type: 'object', allOf: [{ properties: { key: { type: 'string' } }, additionalProperties: false }] } },
    };
    const model = scriptedModel([
      '{"keys":["a"],"item":{"key":"a"}}',
      '{"keys":["a","b"],"item":{"key":"a","note":"x"}}',
      '{"keys":["a","b"],"item":{"key":"a"}}',
    ]);

    const res = await call(request({ outputSchema }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ output: { keys: ['a', 'b'], item: { key: 'a' } } });
    // Each broken answer was sent back with the rule it broke.
    expect(model.invoke).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(model.invoke.mock.calls[1]![0])).toContain('keys: must NOT have fewer than 2 items');
    expect(JSON.stringify(model.invoke.mock.calls[2]![0])).toContain('item: must NOT have additional properties (\\"note\\")');

    scriptedModel(['{"keys":["a"],"item":{"key":"a"}}']);
    const refused = await call(request({ outputSchema, maxAnswerRetries: 0 }));

    expect(refused.status).toBe(422);
  });

  it('gives a broken answer two retries when the body names none: three answers, then 422', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    const model = scriptedModel(['{}', '{}', '{}', '{}', '{}', '{"items":[]}']);

    const res = await call(request());

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { message: expect.stringContaining('after 3 attempt(s)') } });
    expect(model.invoke).toHaveBeenCalledTimes(3);
  });

  it('413s a body over 512 KB before parsing it, whether or not it says its length', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel([]);
    const parse = vi.spyOn(JSON, 'parse');
    const over = JSON.stringify(request({ task: 'x'.repeat(530_000) }));

    const declared = await call(request({ task: 'x'.repeat(530_000) }));

    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body must be at most 524288 bytes.', details: null } });

    // A stream with no Content-Length, and one whose Content-Length lies: counted as it arrives.
    const stream = () => new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(over);
        for (let at = 0; at < bytes.length; at += 64 * 1024) {
          controller.enqueue(bytes.slice(at, at + 64 * 1024));
        }
        controller.close();
      },
    });
    for (const headers of [{}, { 'content-length': '100' }]) {
      const res = await POST(new Request('https://vocion.test/api/v1/skill-turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': 'Bearer vcn_live_fake_token', ...headers },
        body: stream(),
        duplex: 'half',
      } as RequestInit));

      expect(res.status).toBe(413);
    }

    expect(parse).not.toHaveBeenCalledWith(expect.stringContaining('xxxxxxxx'));

    parse.mockRestore();
  });

  it('400s a body that is not a JSON object, quoting none of it', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel([]);

    for (const raw of ['{"task": "secret-ish', '[1,2]', '"text"', 'null']) {
      const res = await POST(new Request('https://vocion.test/api/v1/skill-turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'authorization': 'Bearer vcn_live_fake_token' },
        body: raw,
      }));

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).not.toContain('secret-ish');
    }
  });

  it('refuses the verifier\'s bodies fast, in a message of at most 500 characters', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    scriptedModel([]);
    const keys: Record<string, number> = {};
    for (let i = 0; i < 40_000; i++) {
      keys[`k${i}`] = 1;
    }

    for (const body of [
      request({ context: Array.from({ length: 200_000 }, () => 1) }),
      request({ context: Array.from({ length: 20_000 }, () => ({ title: 1, body: 'x' })) }),
      request({ skillSlug: 'x'.repeat(400_000) }),
      request({ agentSlug: 'x'.repeat(400_000) }),
      request({ outputSchema: { type: 'object', properties: keys } }),
    ]) {
      const started = performance.now();
      const res = await call(body);
      const ms = performance.now() - started;
      const { error } = await res.json() as { error: { message: string } };

      expect(res.status).toBe(400);
      expect(error.message.length).toBeLessThanOrEqual(500);
      expect(error.message).not.toContain('xxxx');
      expect(ms).toBeLessThan(100);
    }

    expect(vi.mocked(buildChatModelForOrg)).not.toHaveBeenCalled();
  });

  it('409s while the workspace is paused, before any model call, and only that workspace', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    const model = scriptedModel(['{"items":[]}']);
    await db.update(projectSchema).set({ pausedAt: new Date('2026-12-01T09:00:00Z'), pausedBy: 'token:t9', pausedNote: 'Quiet week' }).where(eq(projectSchema.id, ORG));

    const res = await call(request());

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'WORKSPACE_PAUSED', message: expect.stringContaining('Quiet week') } });
    expect(model.invoke).not.toHaveBeenCalled();

    await db.update(projectSchema).set({ pausedAt: null, pausedBy: null, pausedNote: null }).where(eq(projectSchema.id, ORG));
    await db.update(projectSchema).set({ pausedAt: new Date('2026-12-01T09:00:00Z'), pausedBy: 'token:t9' }).where(eq(projectSchema.id, OTHER_ORG));

    expect((await call(request())).status).toBe(200);
  });

  describe('the order of the checks', () => {
    /** A schema near the 20 000-character limit with 500-odd `oneOf` branches: the costliest compile the route accepts. */
    function maximalSchema() {
      const branches: unknown[] = [];
      const schema = { type: 'object', oneOf: branches };
      for (let i = 0; JSON.stringify(schema).length < 19_950; i++) {
        branches.push({ required: [`p${i}`], properties: { [`p${i}`]: { const: i } } });
      }
      return schema;
    }
    /** Passes the bounded subset walk; only the validator's own compile refuses it. */
    const UNCOMPILABLE = { type: 'object', properties: { a: { type: 'strng' } } };

    it('never compiles the schema for a turn that cannot run: a missing skill or agent, a paused workspace', async () => {
      mockBearer.mockResolvedValue(token(ORG) as never);
      const model = scriptedModel([]);
      const outputSchema = maximalSchema();

      expect(JSON.stringify(outputSchema).length).toBeLessThanOrEqual(20_000);
      expect((await call(request({ skillSlug: 'nobody-mounts-this', outputSchema }))).status).toBe(404);
      expect((await call(request({ agentSlug: 'no-such-agent', outputSchema }))).status).toBe(404);

      await db.update(agentSchema).set({ skillSlugs: ['grade-items', 'retired-skill'] }).where(eq(agentSchema.orgId, ORG));

      expect((await call(request({ skillSlug: 'retired-skill', outputSchema }))).status).toBe(404);

      await db.update(projectSchema).set({ pausedAt: new Date('2026-12-01T09:00:00Z'), pausedBy: 'token:t9' }).where(eq(projectSchema.id, ORG));

      expect((await call(request({ outputSchema }))).status).toBe(409);
      expect(vi.mocked(compileOutputSchema)).not.toHaveBeenCalled();
      expect(model.invoke).not.toHaveBeenCalled();
    });

    it('compiles once for a turn that runs, and holds the answer to that schema', async () => {
      mockBearer.mockResolvedValue(token(ORG) as never);
      scriptedModel(['{"p3":3}']);

      const res = await call(request({ outputSchema: maximalSchema() }));

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ output: { p3: 3 } });
      expect(vi.mocked(compileOutputSchema)).toHaveBeenCalledTimes(1);
    });

    it('answers a schema only the compile refuses with the same 400 as before, unless an earlier check answers first', async () => {
      mockBearer.mockResolvedValue(token(ORG) as never);
      const model = scriptedModel([]);

      const alone = await call(request({ outputSchema: UNCOMPILABLE }));

      expect(alone.status).toBe(400);
      expect(await alone.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED', message: expect.stringMatching(/^outputSchema: cannot be used \(schema is invalid/) } });

      // Two faults: the missing skill answers, then the pause, each ahead of the compile.
      expect((await call(request({ skillSlug: 'nobody-mounts-this', outputSchema: UNCOMPILABLE }))).status).toBe(404);

      await db.update(projectSchema).set({ pausedAt: new Date('2026-12-01T09:00:00Z'), pausedBy: 'token:t9' }).where(eq(projectSchema.id, ORG));

      expect((await call(request({ outputSchema: UNCOMPILABLE }))).status).toBe(409);
      // A malformed body is still a 400 ahead of everything, the pause included.
      expect((await call(request({ task: undefined }))).status).toBe(400);
      expect(model.invoke).not.toHaveBeenCalled();
    });
  });

  it('lets any other fault surface as a server error', async () => {
    mockBearer.mockResolvedValue(token(ORG) as never);
    vi.mocked(buildChatModelForOrg).mockResolvedValue({ invoke: vi.fn(async () => {
      throw new Error('socket hang up');
    }) } as never);

    await expect(call(request())).rejects.toThrow('socket hang up');
  });
});
