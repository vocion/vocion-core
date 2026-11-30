/**
 * The Bedrock credential seam.
 *
 * The behavior under test is narrow but load-bearing: the model client is
 * built once per agent definition and cached across invocations, while the
 * AWS session it signs with belongs to a single invocation. If the credential
 * were captured by value at build time, the cached client would keep signing
 * with the first caller's session — one tenant spending another tenant's AWS
 * account. These tests pin the read-through behavior that prevents it.
 */
import type { InvocationRequest } from './contract.js';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bedrockCredentialProvider, bedrockModelId, buildChatModel, resolveProvider } from './model.js';
import { CachingChatAnthropic, CachingChatBedrockConverse } from './promptCache.js';

type CredentialProvider = () => Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}>;

/**
 * The credential provider the Bedrock client will actually call.
 *
 * Always a function: the AWS SDK normalises whatever it was handed, so the
 * useful question is not "is one set" but "what does it resolve to".
 * @param model - The chat model whose Bedrock client credential to read.
 */
function clientCredentialsOf(model: unknown): CredentialProvider {
  return (model as { client: { config: { credentials: CredentialProvider } } }).client.config.credentials;
}

const SESSION_A: InvocationRequest['aws'] = {
  accessKeyId: 'ASIAAAAAAAAAAAAAAAAA',
  secretAccessKey: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  sessionToken: 'token-for-org-a',
  expiresAt: '2026-09-04T12:00:00.000Z',
};

const SESSION_B: InvocationRequest['aws'] = {
  accessKeyId: 'ASIABBBBBBBBBBBBBBBB',
  secretAccessKey: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  sessionToken: 'token-for-org-b',
};

const savedEnv = { ...process.env };

beforeEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
  process.env.VOCION_MODEL_PROVIDER = 'bedrock';
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
});

describe('resolveProvider', () => {
  it('picks bedrock when no Anthropic key is present', () => {
    delete process.env.VOCION_MODEL_PROVIDER;

    expect(resolveProvider()).toBe('bedrock');
  });

  it('picks anthropic when an Anthropic key is present', () => {
    delete process.env.VOCION_MODEL_PROVIDER;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';

    expect(resolveProvider()).toBe('anthropic');
  });

  it('honours an explicit override over the key heuristic', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    process.env.VOCION_MODEL_PROVIDER = 'bedrock';

    expect(resolveProvider()).toBe('bedrock');
  });

  it('ignores an override it does not recognise', () => {
    process.env.VOCION_MODEL_PROVIDER = 'nonsense';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';

    expect(resolveProvider()).toBe('anthropic');
  });
});

describe('bedrockCredentialProvider', () => {
  it('declines to override the credential chain when the invocation sent no session', () => {
    expect(bedrockCredentialProvider(() => undefined)).toBeUndefined();
  });

  it('resolves the session the invocation supplied', async () => {
    const provider = bedrockCredentialProvider(() => SESSION_A);

    await expect(provider!()).resolves.toEqual({
      accessKeyId: SESSION_A!.accessKeyId,
      secretAccessKey: SESSION_A!.secretAccessKey,
      sessionToken: SESSION_A!.sessionToken,
      expiration: new Date(SESSION_A!.expiresAt!),
    });
  });

  it('omits the expiration when the session did not carry one', async () => {
    const provider = bedrockCredentialProvider(() => SESSION_B);

    await expect(provider!()).resolves.toEqual({
      accessKeyId: SESSION_B!.accessKeyId,
      secretAccessKey: SESSION_B!.secretAccessKey,
      sessionToken: SESSION_B!.sessionToken,
    });
  });

  it('follows the reader to the next invocation instead of keeping the first session', async () => {
    // The cached-model case, in miniature: one provider, two callers.
    let current: InvocationRequest['aws'] = SESSION_A;
    const provider = bedrockCredentialProvider(() => current)!;

    await expect(provider()).resolves.toMatchObject({ sessionToken: 'token-for-org-a' });

    current = SESSION_B;

    await expect(provider()).resolves.toMatchObject({ sessionToken: 'token-for-org-b' });
  });

  it('refuses to sign once the session has been cleared', async () => {
    let current: InvocationRequest['aws'] = SESSION_A;
    const provider = bedrockCredentialProvider(() => current)!;

    current = undefined;

    await expect(provider()).rejects.toThrow(/session was cleared/);
  });
});

describe('buildChatModel on the bedrock path', () => {
  it('hands the invocation session to the Bedrock client', async () => {
    const model = await buildChatModel({ readAwsSession: () => SESSION_A });

    await expect(clientCredentialsOf(model)()).resolves.toMatchObject({
      accessKeyId: SESSION_A!.accessKeyId,
      sessionToken: SESSION_A!.sessionToken,
    });
  });

  it('does not hand it a session when the org stored no key', async () => {
    const model = await buildChatModel({ readAwsSession: () => undefined });

    // Left on the SDK's own chain, so whatever it resolves is not our session.
    await expect(clientCredentialsOf(model)()
      .then(c => c.sessionToken)
      .catch(() => undefined)).resolves.not.toBe(SESSION_A!.sessionToken);
  });

  it('does not hand it a session when no reader is supplied at all', async () => {
    const model = await buildChatModel({});

    await expect(clientCredentialsOf(model)()
      .then(c => c.sessionToken)
      .catch(() => undefined)).resolves.not.toBe(SESSION_A!.sessionToken);
  });
});

/**
 * A Converse stream holding one call to a tool, with no input at all.
 * @yields {Record<string, unknown>} The stream's events.
 */
async function* callWithNoInput(): AsyncGenerator<Record<string, unknown>> {
  yield { messageStart: { role: 'assistant' } };
  yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 'tooluse_list', name: 'list_articles' } } } };
  yield { contentBlockStop: { contentBlockIndex: 0 } };
  yield { messageStop: { stopReason: 'tool_use' } };
}

/**
 * Answer a Converse command with the no-input tool call instead of calling AWS.
 */
function sendCallWithNoInput(): Promise<unknown> {
  return Promise.resolve({ stream: callWithNoInput() });
}

describe('the Bedrock model buildChatModel returns', () => {
  it.each([
    ['with prompt caching', true],
    ['without prompt caching', false],
  ])('runs a call to a tool that takes no input, %s', async (_label, promptCache) => {
    // AWS's client answers with the stream; everything above it is the model
    // exactly as the runtime builds it.
    // The client's class is read off a throwaway model, so the fake is in
    // place before the model under test wraps its client's `send`.
    const throwaway = await buildChatModel({ promptCache, readAwsSession: () => SESSION_A }) as unknown as { client: object };
    const awsClientClass = Object.getPrototypeOf(throwaway.client) as { send: (...args: unknown[]) => Promise<unknown> };
    const awsSend = vi.spyOn(awsClientClass, 'send').mockImplementation(sendCallWithNoInput);
    const model = await buildChatModel({ promptCache, readAwsSession: () => SESSION_A }) as unknown as { streamEvents: (input: string) => Promise<{ tool_calls?: unknown[] }> };

    const message = await model.streamEvents('list the articles');

    expect(awsSend).toHaveBeenCalledTimes(1);
    expect(message.tool_calls).toEqual([expect.objectContaining({ name: 'list_articles', id: 'tooluse_list', args: {} })]);
  });
});

describe('buildChatModel on the anthropic path', () => {
  it('ignores an AWS session entirely', async () => {
    process.env.VOCION_MODEL_PROVIDER = 'anthropic';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
    const model = await buildChatModel({ readAwsSession: () => SESSION_A });

    expect((model as { client?: unknown }).client).toBeUndefined();
    expect(model.getName()).toBe('ChatAnthropic');
  });
});

/**
 * Prompt caching in the deployed artifact.
 *
 * The runtime is where the agent loop actually runs for a BYOA deployment, so
 * an artifact built without the caching class pays full input price for the
 * system prompt and the settled history on every turn of every run — the exact
 * cost this ticket is about, on the exact path that produced the measurement.
 * `promptCache.ts` here is a copy of core's; these pin that the copy is wired
 * in, for both vendors, and that the kill switch reaches it.
 */
describe('buildChatModel and prompt caching', () => {
  it('caches the prompt prefix on bedrock by default', async () => {
    const model = await buildChatModel({ readAwsSession: () => SESSION_A });

    expect(model).toBeInstanceOf(CachingChatBedrockConverse);
  });

  it('caches the prompt prefix on anthropic by default', async () => {
    process.env.VOCION_MODEL_PROVIDER = 'anthropic';
    process.env.ANTHROPIC_API_KEY = 'not-a-real-key';
    const model = await buildChatModel({});

    expect(model).toBeInstanceOf(CachingChatAnthropic);
  });

  it('builds the plain class for a model from a vendor Bedrock cannot cache', async () => {
    const model = await buildChatModel({ readAwsSession: () => SESSION_A, model: 'deepseek.v3.2' });

    expect(model).not.toBeInstanceOf(CachingChatBedrockConverse);
    expect((model as unknown as { model: string }).model).toBe('deepseek.v3.2');
  });

  it('builds the plain class when the caller opts out', async () => {
    const model = await buildChatModel({ readAwsSession: () => SESSION_A, promptCache: false });

    expect(model).not.toBeInstanceOf(CachingChatBedrockConverse);
  });

  it('is forced off by VOCION_PROMPT_CACHE=0, over the caller', async () => {
    process.env.VOCION_PROMPT_CACHE = '0';
    const model = await buildChatModel({ readAwsSession: () => SESSION_A, promptCache: true });

    expect(model).not.toBeInstanceOf(CachingChatBedrockConverse);
  });

  it('still signs with the caller\'s own AWS session when caching is on', async () => {
    // The caching subclass must not swallow the credential provider: a cached
    // client signing with the wrong session is one tenant spending another
    // tenant's AWS account, which is what `bedrockCredentialProvider` prevents.
    const model = await buildChatModel({ readAwsSession: () => SESSION_A });

    await expect(clientCredentialsOf(model)().then(c => c.sessionToken)).resolves.toBe(SESSION_A!.sessionToken);
  });
});

/**
 * An agent authored for Anthropic's own API names `claude-opus-5`; Bedrock
 * only answers to the inference-profile spelling. The container rewrites the
 * bare id so the same agent row runs on either loop — the in-process one the
 * kill switch falls back to reads the Anthropic spelling.
 */
describe('bedrockModelId', () => {
  it('names a bare Anthropic id by its US inference profile', () => {
    expect(bedrockModelId('claude-opus-5', 'us-east-1')).toBe('us.anthropic.claude-opus-5');
    expect(bedrockModelId('claude-sonnet-5', 'us-west-2')).toBe('us.anthropic.claude-sonnet-5');
  });

  it('adds the version suffix a dated id carries on Bedrock', () => {
    expect(bedrockModelId('claude-haiku-4-5-20251001', 'us-east-1')).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
  });

  it('picks the geography from the region', () => {
    expect(bedrockModelId('claude-sonnet-5', 'eu-west-1')).toBe('eu.anthropic.claude-sonnet-5');
    expect(bedrockModelId('claude-sonnet-5', 'ap-northeast-1')).toBe('apac.anthropic.claude-sonnet-5');
  });

  it('leaves an id that is already a Bedrock id, or another vendor\'s, alone', () => {
    expect(bedrockModelId('us.anthropic.claude-sonnet-4-6', 'us-east-1')).toBe('us.anthropic.claude-sonnet-4-6');
    expect(bedrockModelId('global.anthropic.claude-sonnet-5', 'us-east-1')).toBe('global.anthropic.claude-sonnet-5');
    expect(bedrockModelId('amazon.nova-pro-v1:0', 'us-east-1')).toBe('amazon.nova-pro-v1:0');
  });

  it('is what the Bedrock client is built with', async () => {
    process.env.AWS_REGION = 'us-east-1';
    const model = await buildChatModel({ model: 'claude-opus-5' });

    expect((model as unknown as { model: string }).model).toBe('us.anthropic.claude-opus-5');
  });
});
