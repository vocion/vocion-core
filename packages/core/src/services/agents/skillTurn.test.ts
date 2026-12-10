/**
 * The scoped skill-turn executor's contract: one skill, a borrowed read-only
 * tool belt, a capped budget, structured output. Generic on purpose — the
 * second-caller test below is the genericity proof the plan's acceptance
 * criteria name: nothing in the executor knows what Regenerate is.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/libs/DB');

// The mounting machinery is exercised by its own tests; here it hands back a
// deterministic file map so the prompt composition is observable.
vi.mock('@/services/playbooks/mount', () => ({
  mountSkills: vi.fn(),
}));

// The registry is the real gate in production; the fake belt here proves the
// executor filters by allowlist and dispatches by name.
vi.mock('@/services/agents/tools/registry', () => ({
  buildDomainTools: vi.fn(),
}));

vi.mock('@/libs/llm', () => ({
  buildChatModelForOrg: vi.fn(),
}));

const { db } = await import('@/libs/DB');
const { agentBudgetSchema, agentSchema } = await import('@/models/Schema');
const { mountSkills } = await import('@/services/playbooks/mount');
const { buildDomainTools } = await import('@/services/agents/tools/registry');
const { buildChatModelForOrg } = await import('@/libs/llm');
const { MAX_ANSWER_ERROR_CHARS, runSkillTurn, SkillTurnError } = await import('./skillTurn');

const ORG = 'org_skill_turn';

type FakeResponse = { content: string; tool_calls?: Array<{ id?: string; name: string; args: Record<string, unknown> }> };

/**
 * A scripted chat model: hands back the queued responses in order and records
 * every invocation's messages.
 * @param responses
 */
function fakeModel(responses: FakeResponse[]) {
  const calls: unknown[][] = [];
  const model = {
    bindTools: vi.fn(() => model),
    invoke: vi.fn(async (messages: unknown[]) => {
      calls.push(messages);
      const next = responses.shift();
      if (!next) {
        throw new Error('fake model ran out of scripted responses');
      }
      return next;
    }),
  };
  return { model, calls };
}

/**
 * A fake registry tool the executor can find by name.
 * @param name
 * @param result
 */
function fakeTool(name: string, result: string) {
  return { name, invoke: vi.fn(async () => result) } as never;
}

async function seedAgent(over: Partial<typeof agentSchema.$inferInsert> = {}) {
  await db.insert(agentSchema).values({
    orgId: ORG,
    slug: 'revenue-lead',
    name: 'RevOps Lead',
    systemPrompt: 'x',
    skillSlugs: ['regenerate-sequence-copy'],
    connectorSources: ['hubspot'],
    objectTypeSlugs: [],
    harnessConfig: { grantTools: ['get_lead_brief', 'hubspot_list_sequences'] },
    ...over,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(agentSchema);
  await db.delete(agentBudgetSchema);
  vi.mocked(mountSkills).mockResolvedValue({
    '/skills/regenerate-sequence-copy/SKILL.md': '# Regenerate the sequence copy\nFollow the units.',
    '/playbooks/generate-sequence-copy/SKILL.md': '# Generate the sequence copy\nGround only in the brief.',
  });
  vi.mocked(buildDomainTools).mockReturnValue([]);
});

describe('runSkillTurn', () => {
  it('returns the validated structured output from a plain one-turn answer', async () => {
    await seedAgent();
    const { model, calls } = fakeModel([{ content: '{"sends": [{"subject": "s", "body": "b"}]}' }]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const res = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'rewrite send 2',
      outputSchema: z.object({ sends: z.array(z.object({ subject: z.string(), body: z.string() })) }),
      outputInstruction: 'sends: the full list.',
    });

    expect(res.output.sends).toEqual([{ subject: 's', body: 'b' }]);
    expect(res.toolCalls).toBe(0);

    // The mounted skill AND its attached playbook both reached the prompt —
    // the one-document-every-consumer property the units depend on.
    const system = String((calls[0]![0] as { content: string }).content);

    expect(system).toContain('Regenerate the sequence copy');
    expect(system).toContain('Ground only in the brief');
  });

  it('dispatches allowlisted tools by name and enforces the call budget', async () => {
    await seedAgent();
    const brief = fakeTool('get_lead_brief', '{"ok":true}');
    const sequences = fakeTool('hubspot_list_sequences', '{"sequences":[]}');
    const forbidden = fakeTool('save_draft_sequence', 'NEVER');
    vi.mocked(buildDomainTools).mockReturnValue([brief, sequences, forbidden]);
    const { model } = fakeModel([
      // Four requested calls against a budget of 3: the fourth gets the
      // budget-exhausted tool message instead of an execution.
      { content: '', tool_calls: [
        { id: 't1', name: 'get_lead_brief', args: {} },
        { id: 't2', name: 'hubspot_list_sequences', args: {} },
        { id: 't3', name: 'get_lead_brief', args: {} },
        { id: 't4', name: 'hubspot_list_sequences', args: {} },
      ] },
      { content: '{"ok": true}' },
    ]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const res = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'look things up then answer',
      outputSchema: z.object({ ok: z.boolean() }),
      outputInstruction: 'ok: true.',
      toolAllowlist: ['get_lead_brief', 'hubspot_list_sequences'],
    });

    expect(res.toolCalls).toBe(3);
    expect(vi.mocked(brief as { invoke: ReturnType<typeof vi.fn> }).invoke).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sequences as { invoke: ReturnType<typeof vi.fn> }).invoke).toHaveBeenCalledTimes(1);
    // The write tool was never bound: the allowlist is the whole belt.
    expect(model.bindTools).toHaveBeenCalledWith([brief, sequences]);
    expect(vi.mocked(forbidden as { invoke: ReturnType<typeof vi.fn> }).invoke).not.toHaveBeenCalled();
  });

  it('retries once on a malformed answer, with the validation error named', async () => {
    await seedAgent();
    const { model, calls } = fakeModel([
      { content: 'Sure! Here you go: {"ok": "yes"}' },
      { content: '{"ok": true}' },
    ]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const res = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'answer',
      outputSchema: z.object({ ok: z.boolean() }),
      outputInstruction: 'ok: boolean.',
    });

    expect(res.output).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it('stops after maxAnswerRetries and fails loudly, naming what did not validate', async () => {
    await seedAgent();
    // A judgement schema — a voice gate, say — that the model keeps failing.
    // Burning the whole model-turn budget to fail anyway is just a slower
    // failure, and the caller must never get copy that did not validate.
    const { model, calls } = fakeModel([
      { content: '{"body": "Curious about the rollout."}' },
      { content: '{"body": "Curious about how that works."}' },
      { content: '{"body": "clean"}' },
    ]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    await expect(runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'answer',
      outputSchema: z.object({
        body: z.string().refine(v => !v.toLowerCase().includes('curious about'), '"Curious about" is banned'),
      }),
      outputInstruction: 'body: string.',
      maxAnswerRetries: 1,
    })).rejects.toMatchObject({ reason: 'answer_invalid', message: expect.stringMatching(/"Curious about" is banned/) });

    // One answer, one corrective retry, then stop — the third scripted
    // response is never asked for.
    expect(calls).toHaveLength(2);
  });

  it('with capAnswerError, cuts what did not validate to 1 000 characters, however many rules the answer broke', async () => {
    await seedAgent();
    const answer = JSON.stringify({ tags: Array.from({ length: 5000 }, () => 1) });
    const { model, calls } = fakeModel([{ content: answer }, { content: answer }]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const failure = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'answer',
      // A zod schema reports every broken item: 5 000 findings.
      outputSchema: z.object({ tags: z.array(z.string()) }),
      outputInstruction: 'tags: strings.',
      maxAnswerRetries: 1,
      capAnswerError: true,
    }).then(() => {
      throw new Error('expected the turn to fail');
    }, (error: unknown) => error as Error);
    const reason = failure.message.slice(failure.message.indexOf('attempt(s): ') + 'attempt(s): '.length);

    expect(reason).toMatch(/^tags\.0: /);
    expect(reason).toHaveLength(MAX_ANSWER_ERROR_CHARS);
    expect(reason.endsWith('…')).toBe(true);

    const retry = calls[1]!.at(-1) as { content: string };

    expect(retry.content.length).toBeLessThan(MAX_ANSWER_ERROR_CHARS + 120);
  });

  it('without capAnswerError, tells the retry and the caller every problem, as in-app callers always got', async () => {
    await seedAgent();
    const answer = JSON.stringify({ tags: Array.from({ length: 300 }, () => 1) });
    const { model, calls } = fakeModel([{ content: answer }, { content: answer }]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const failure = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'answer',
      outputSchema: z.object({ tags: z.array(z.string()) }),
      outputInstruction: 'tags: strings.',
      maxAnswerRetries: 1,
    }).then(() => {
      throw new Error('expected the turn to fail');
    }, (error: unknown) => error as Error);
    const reason = failure.message.slice(failure.message.indexOf('attempt(s): ') + 'attempt(s): '.length);

    // All 300 findings, uncut: a voice gate's list of banned phrases reaches the retry whole.
    expect(reason.split('; ')).toHaveLength(300);
    expect(reason).toContain('tags.299: ');
    expect(reason.length).toBeGreaterThan(MAX_ANSWER_ERROR_CHARS);

    const retry = calls[1]!.at(-1) as { content: string };

    expect(retry.content).toContain(reason);
  });

  it('still converges when the retry fixes it', async () => {
    await seedAgent();
    const { model } = fakeModel([
      { content: '{"body": "Curious about the rollout."}' },
      { content: '{"body": "How does the rollout work?"}' },
    ]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const res = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'answer',
      outputSchema: z.object({
        body: z.string().refine(v => !v.toLowerCase().includes('curious about'), '"Curious about" is banned'),
      }),
      outputInstruction: 'body: string.',
      maxAnswerRetries: 1,
    });

    expect(res.output.body).toBe('How does the rollout work?');
  });

  it('is generic: a second caller with its own skill, schema and belt runs through the same executor', async () => {
    await seedAgent({ slug: 'follow-up-coordinator', skillSlugs: ['regenerate-followup-email'], harnessConfig: { grantTools: [] } });
    vi.mocked(mountSkills).mockResolvedValue({
      '/skills/regenerate-followup-email/SKILL.md': '# Regenerate the follow-up email',
    });
    const { model } = fakeModel([{ content: '{"subject": "hi", "body": "there"}' }]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    const res = await runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-followup-email',
      task: 'rewrite the follow-up',
      outputSchema: z.object({ subject: z.string(), body: z.string() }),
      outputInstruction: 'subject and body.',
    });

    expect(res.output).toEqual({ subject: 'hi', body: 'there' });
    expect(vi.mocked(mountSkills)).toHaveBeenCalledWith({ orgId: ORG, skillSlugs: ['regenerate-followup-email'], playbookSlugs: [] });
  });

  it('refuses a skill no applied workspace mounts', async () => {
    await seedAgent();
    vi.mocked(mountSkills).mockResolvedValue({});
    vi.mocked(buildChatModelForOrg).mockResolvedValue(fakeModel([]).model as never);

    await expect(runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'x',
      outputSchema: z.object({}),
      outputInstruction: 'x',
    })).rejects.toThrow(SkillTurnError);
    await expect(runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'x',
      outputSchema: z.object({}),
      outputInstruction: 'x',
    })).rejects.toMatchObject({ reason: 'skill_not_applied' });
  });

  it('refuses when no agent mounts the skill (no belt to borrow)', async () => {
    // No agent seeded at all.
    vi.mocked(buildChatModelForOrg).mockResolvedValue(fakeModel([]).model as never);

    await expect(runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'x',
      outputSchema: z.object({}),
      outputInstruction: 'x',
    })).rejects.toMatchObject({ reason: 'no_agent_mounts_skill', message: expect.stringMatching(/no agent mounts/) });
  });

  it('refuses over a spent hard cap only for a caller that asks, before any model call', async () => {
    await seedAgent();
    await db.insert(agentBudgetSchema).values({ orgId: ORG, agentSlug: 'revenue-lead', hardTokenLimit: 100, currentTokens: 100 });
    const opts = {
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'x',
      outputSchema: z.object({ ok: z.boolean() }),
      outputInstruction: 'ok: true.',
    };

    const { model } = fakeModel([]);
    vi.mocked(buildChatModelForOrg).mockResolvedValue(model as never);

    await expect(runSkillTurn({ ...opts, refuseOverBudget: true })).rejects.toMatchObject({
      reason: 'budget_exceeded',
      message: expect.stringMatching(/"revenue-lead" has used 100 of a 100-token cap/),
    });
    expect(model.invoke).not.toHaveBeenCalled();

    // The in-app callers never asked, and keep running as they always have.
    vi.mocked(buildChatModelForOrg).mockResolvedValue(fakeModel([{ content: '{"ok": true}' }]).model as never);

    await expect(runSkillTurn(opts)).resolves.toMatchObject({ output: { ok: true } });
  });

  it('reports a model call cut off at timeoutMs as timed_out only for a caller that asks', async () => {
    await seedAgent();
    const abortError = Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    // A call still running when the turn's signal fires, failing the way the
    // AWS SDK under Bedrock does: with its own AbortError.
    const hanging = {
      invoke: vi.fn((_messages: unknown, options: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(abortError), { once: true });
      })),
    };
    vi.mocked(buildChatModelForOrg).mockResolvedValue(hanging as never);
    const opts = {
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'x',
      outputSchema: z.object({ ok: z.boolean() }),
      outputInstruction: 'ok: true.',
      timeoutMs: 20,
    };

    await expect(runSkillTurn({ ...opts, reportTimeout: true })).rejects.toMatchObject({
      name: 'SkillTurnError',
      reason: 'timed_out',
      message: 'skill turn for "regenerate-sequence-copy" did not finish within 20 ms',
      cause: abortError,
    });
    // The in-app callers never asked, and get the provider's error as before.
    await expect(runSkillTurn(opts)).rejects.toBe(abortError);
  });

  it('never reports a failure before the deadline as a timeout', async () => {
    await seedAgent();
    const hangUp = new Error('socket hang up');
    vi.mocked(buildChatModelForOrg).mockResolvedValue({ invoke: vi.fn(async () => {
      throw hangUp;
    }) } as never);

    await expect(runSkillTurn({
      orgId: ORG,
      skillSlug: 'regenerate-sequence-copy',
      task: 'x',
      outputSchema: z.object({ ok: z.boolean() }),
      outputInstruction: 'ok: true.',
      reportTimeout: true,
    })).rejects.toBe(hangUp);
  });
});
