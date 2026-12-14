/**
 * Credential platform registry — the pure rules that decide which platforms
 * exist, which of them Vocion mints, what a pasted key must look like, and how
 * much of a key the UI is allowed to show.
 *
 * These are the guards standing between "a person pasted something" and "we
 * stored it as a live credential", so every branch gets a case, including the
 * ones that refuse.
 */

import type { CredentialPlatformId } from './registry';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import {
  credentialsAreShareable,
  DEFAULT_PLATFORM_ID,
  editsCredentialsInPlace,
  getPlatform,
  holdsManyCredentials,
  isCredentialPlatformId,
  keyHint,
  listPlatforms,
  MANY_CREDENTIAL_PLATFORM_IDS,
  platformForConnectorSlug,
  platformForLLMProvider,
  validatePlatformCredential,
  validatePlatformKey,
  visibleFields,
} from './registry';

describe('platform table', () => {
  it('lists vocion first, as the default selection', () => {
    expect(listPlatforms()[0]?.id).toBe(DEFAULT_PLATFORM_ID);
  });

  it('mints only the vocion platform; every other key is supplied', () => {
    const minted = listPlatforms().filter(platform => platform.keySource === 'minted');

    expect(minted.map(platform => platform.id)).toEqual(['vocion']);
  });

  it('gives every platform a label, a shape hint and help text', () => {
    for (const platform of listPlatforms()) {
      expect(platform.label.length).toBeGreaterThan(0);
      expect(platform.keyShapeHint.length).toBeGreaterThan(0);
      expect(platform.helpText.length).toBeGreaterThan(0);
    }
  });

  it('maps at most one platform to any given LLM provider', () => {
    // Two platforms claiming the same provider would make "the org's OpenAI
    // key" ambiguous at resolution time.
    const providers = listPlatforms()
      .map(platform => platform.llmProvider)
      .filter(provider => provider !== null);

    expect(new Set(providers).size).toBe(providers.length);
  });
});

describe('isCredentialPlatformId', () => {
  it('accepts a known id', () => {
    expect(isCredentialPlatformId('anthropic')).toBe(true);
  });

  it('rejects an unknown id', () => {
    expect(isCredentialPlatformId('mystery-llm')).toBe(false);
  });

  it('rejects non-strings coming off the wire', () => {
    expect(isCredentialPlatformId(undefined)).toBe(false);
    expect(isCredentialPlatformId(7)).toBe(false);
    expect(isCredentialPlatformId({ id: 'openai' })).toBe(false);
  });
});

describe('getPlatform', () => {
  it('returns the descriptor for a known id', () => {
    expect(getPlatform('openai').label).toBe('OpenAI');
  });

  it('throws on an unknown id rather than returning undefined', () => {
    // @ts-expect-error — deliberately outside the union; this is the runtime guard.
    expect(() => getPlatform('mystery-llm')).toThrow(/unknown credential platform/);
  });
});

describe('platformForLLMProvider', () => {
  it('finds the platform whose key authenticates a provider', () => {
    expect(platformForLLMProvider('anthropic')?.id).toBe('anthropic');
    expect(platformForLLMProvider('openai')?.id).toBe('openai');
    expect(platformForLLMProvider('vertex')?.id).toBe('vertex');
  });
});

describe('validatePlatformKey', () => {
  it('accepts a well-formed OpenAI key and trims it', () => {
    const key = validatePlatformKey('openai', '  sk-abcdefghijklmnop1234  ');

    expect(key).toBe('sk-abcdefghijklmnop1234');
  });

  it('accepts an OpenAI project key, which shares the sk- shape', () => {
    expect(validatePlatformKey('openai', 'sk-proj-abcdefghijklmnop1234')).toBe('sk-proj-abcdefghijklmnop1234');
  });

  it('accepts a well-formed Anthropic key', () => {
    expect(validatePlatformKey('anthropic', 'sk-ant-abcdefghijklmnop1234')).toBe('sk-ant-abcdefghijklmnop1234');
  });

  it('rejects a key that does not match its platform shape', () => {
    expect(() => validatePlatformKey('openai', 'hello')).toThrow(/does not look like a valid OpenAI key/);
  });

  it('rejects an Anthropic key pasted into the OpenAI slot only when the shape differs', () => {
    // `sk-ant-…` also satisfies the looser OpenAI pattern, so the shape check
    // cannot catch this — the person picked the wrong platform, and the
    // provider will reject the key. Documented here so the looseness is a
    // known choice rather than an accident.
    expect(() => validatePlatformKey('openai', 'sk-ant-abcdefghijklmnop1234')).not.toThrow();
    // The reverse IS caught: an OpenAI key in the Anthropic slot.
    expect(() => validatePlatformKey('anthropic', 'sk-abcdefghijklmnop1234')).toThrow(/Anthropic key/);
  });

  it('rejects an empty or whitespace-only key', () => {
    expect(() => validatePlatformKey('openai', '')).toThrow(/Enter the OpenAI key/);
    expect(() => validatePlatformKey('custom', '   ')).toThrow(/Enter the Credential/);
  });

  it('accepts any non-empty string for the custom platform', () => {
    expect(validatePlatformKey('custom', 'whatever-my-vendor-issued')).toBe('whatever-my-vendor-issued');
  });

  it('accepts any non-empty credential for Vertex, whose format we do not model', () => {
    expect(validatePlatformKey('vertex', '{"type":"service_account"}')).toBe('{"type":"service_account"}');
  });

  it('enforces the Azure shape', () => {
    expect(validatePlatformKey('azure-openai', 'a'.repeat(32))).toBe('a'.repeat(32));
    expect(() => validatePlatformKey('azure-openai', 'a'.repeat(31))).toThrow(/Azure OpenAI key/);
  });

  it('refuses to accept a supplied key for a minted platform', () => {
    expect(() => validatePlatformKey('vocion', 'vcn_live_abc_def')).toThrow(/generated by Vocion/);
  });

  it('never echoes the key back in the error message', () => {
    const secret = 'sk-ant-super-secret-value-here';
    try {
      validatePlatformKey('azure-openai', secret);
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe('AWS, the one platform whose credential is a pair', () => {
  it('declares an access key id and a secret access key, in that order', () => {
    expect(getPlatform('aws').fields.map(field => field.name)).toEqual(['accessKeyId', 'secretAccessKey']);
  });

  it('marks the access key id as non-secret and the secret key as secret', () => {
    const [id, secret] = getPlatform('aws').fields;

    expect(id?.secret).toBe(false);
    expect(secret?.secret).toBe(true);
  });

  it('is wired to bedrock, so a Bedrock model call spends the org\'s own AWS key', () => {
    expect(getPlatform('aws').llmProvider).toBe('bedrock');
    expect(platformForLLMProvider('bedrock')?.id).toBe('aws');
  });

  it('accepts a well-formed pair', () => {
    const values = validatePlatformCredential('aws', {
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });

    expect(values.accessKeyId).toBe('AKIAIOSFODNN7EXAMPLE');
  });

  it('accepts a temporary ASIA key id', () => {
    expect(() => validatePlatformCredential('aws', {
      accessKeyId: 'ASIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    })).not.toThrow();
  });

  it('names the offending field when one is malformed', () => {
    expect(() => validatePlatformCredential('aws', {
      accessKeyId: 'not-an-aws-key-id',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    })).toThrow(/Access key ID/);
  });

  it('refuses a pair with the secret missing', () => {
    expect(() => validatePlatformCredential('aws', {
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    })).toThrow(/Enter the Secret access key/);
  });

  it('refuses to be treated as a single-secret platform', () => {
    expect(() => validatePlatformKey('aws', 'AKIAIOSFODNN7EXAMPLE')).toThrow(/more than one value/);
  });

  it('never echoes a secret in a rejection', () => {
    const secret = 'short-but-secret';
    try {
      validatePlatformCredential('aws', { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: secret });
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe('Google Analytics, the measurement platform', () => {
  it('holds ONE live credential, because a verified measure names a connector and not a row', () => {
    // Every other connector platform is `many`, told apart by the row id an
    // install names. A measure's source carries no row id — `connector:
    // web-analytics` says what is being measured, not which secret to spend —
    // so there has to be exactly one answer per workspace for
    // `resolvePlatformCredential` to give.
    expect(holdsManyCredentials('google-analytics')).toBe(false);
    expect(MANY_CREDENTIAL_PLATFORM_IDS).not.toContain('google-analytics');
  });

  it('carries the property alongside the service account, so no team file holds an account id', () => {
    expect(getPlatform('google-analytics').fields.map(f => f.name)).toEqual(['propertyId', 'clientEmail', 'privateKey']);
  });

  it('shows the property and the service account in full and keeps only the private key secret', () => {
    const secrecy = Object.fromEntries(getPlatform('google-analytics').fields.map(f => [f.name, f.secret]));

    expect(secrecy).toEqual({ propertyId: false, clientEmail: false, privateKey: true });
  });

  it('claims no source connector — the GA4 INGEST connector authenticates as Google instead', () => {
    // Two different reads of the same product: `sources/ga4.ts` pulls report
    // rows in as documents on the shared Google OAuth consent; this platform
    // answers one measure as a service account. Letting this descriptor claim
    // the `ga4` slug would point every existing install at the wrong
    // credential.
    expect(getPlatform('google-analytics').connectorSlugs).toEqual([]);
    expect(platformForConnectorSlug('ga4')?.id).toBe('google');
  });

  it('accepts a complete service-account credential', () => {
    const values = validatePlatformCredential('google-analytics', {
      propertyId: '100000001',
      clientEmail: 'reader@example-org.iam.gserviceaccount.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
    });

    expect(values.propertyId).toBe('100000001');
  });

  it('refuses the G-XXXXXXX measurement id, which the Data API cannot address', () => {
    expect(() => validatePlatformCredential('google-analytics', {
      propertyId: 'G-ABCDEFGHIJ',
      clientEmail: 'reader@example-org.iam.gserviceaccount.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
    })).toThrow(/numeric GA4 property ID/);
  });

  it('refuses an end-user email in the service account slot', () => {
    expect(() => validatePlatformCredential('google-analytics', {
      propertyId: '100000001',
      clientEmail: 'someone@example.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
    })).toThrow(/iam\.gserviceaccount\.com/);
  });

  it('refuses a private key that is not a PEM block, and never echoes it', () => {
    try {
      validatePlatformCredential('google-analytics', {
        propertyId: '100000001',
        clientEmail: 'reader@example-org.iam.gserviceaccount.com',
        privateKey: 'hunter2-not-a-key',
      });

      expect.unreachable('a non-PEM private key must be refused');
    } catch (error) {
      expect((error as Error).message).not.toContain('hunter2');
      expect((error as Error).message).toMatch(/BEGIN PRIVATE KEY/);
    }
  });

  it('refuses a credential missing the property, which would otherwise read nothing', () => {
    expect(() => validatePlatformCredential('google-analytics', {
      clientEmail: 'reader@example-org.iam.gserviceaccount.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
    })).toThrow();
  });
});

describe('keyHint', () => {
  it('shows only the last four characters', () => {
    expect(keyHint('sk-abcdefghijkl6789')).toBe('…6789');
  });

  it('masks a key too short to hint at safely', () => {
    expect(keyHint('abcd')).toBe('…');
    expect(keyHint('a')).toBe('…');
  });
});

describe('connector platforms', () => {
  /** Connectors whose platform is named after the connector itself. */
  const CONNECTOR_SLUGS = ['granola', 'hubspot', 'jira', 'strapi', 'slack', 'zoom'] as const;

  /** Connectors that share one Google credential, whose platform is `google`. */
  const GOOGLE_SLUGS = ['gmail', 'drive', 'google-calendar', 'ga4', 'google-ads'] as const;

  it('gives every API-key connector a platform of its own', () => {
    for (const slug of CONNECTOR_SLUGS) {
      expect(platformForConnectorSlug(slug)?.id).toBe(slug);
    }
  });

  it('points every Google connector at the one Google credential', () => {
    // One OAuth consent covers all five, so five separate platforms would only
    // make a workspace paste the same refresh token five times.
    for (const slug of GOOGLE_SLUGS) {
      expect(platformForConnectorSlug(slug)?.id).toBe('google');
    }
  });

  it('does not claim a connector that needs no stored credential', () => {
    for (const slug of ['web', 's3', 'local-files', 'file-import']) {
      expect(platformForConnectorSlug(slug)).toBeNull();
    }
  });

  it('shares an account-wide credential and keeps a per-instance one exclusive', () => {
    // A Slack bot token reads every channel and a Google consent covers every
    // Google connector, so several sources may hold one. A Strapi token is
    // worthless against any instance but its own, so offering it to a second
    // source could only produce a failing sync.
    for (const id of ['google', 'slack', 'zoom'] as const) {
      expect(credentialsAreShareable(id)).toBe(true);
    }
    for (const id of ['granola', 'hubspot', 'jira', 'strapi'] as const) {
      expect(credentialsAreShareable(id)).toBe(false);
    }
  });

  it('treats an unknown platform id as a bug rather than answering for it', () => {
    // Silently returning false would let a typo turn an exclusive credential
    // shareable, which no test downstream would notice.
    expect(() => credentialsAreShareable('not-a-platform' as CredentialPlatformId)).toThrow(/unknown credential platform/);
  });

  it('accepts a Google credential without the Ads-only developer token', () => {
    const values = validatePlatformCredential('google', {
      clientId: 'client-1.apps.googleusercontent.com',
      clientSecret: 'secret-1',
      refreshToken: 'refresh-1',
    });

    expect(values.developerToken).toBeUndefined();
    expect(values.refreshToken).toBe('refresh-1');
  });

  it('keeps the Ads developer token when it is supplied', () => {
    const values = validatePlatformCredential('google', {
      clientId: 'client-1.apps.googleusercontent.com',
      clientSecret: 'secret-1',
      refreshToken: 'refresh-1',
      developerToken: 'dev-1',
    });

    expect(values.developerToken).toBe('dev-1');
  });

  it('still refuses a Google credential missing a required value', () => {
    expect(() => validatePlatformCredential('google', {
      clientId: 'client-1.apps.googleusercontent.com',
      clientSecret: 'secret-1',
    })).toThrow(/Refresh token/i);
  });

  it('lets a workspace hold as many connector credentials as it wants', () => {
    for (const slug of CONNECTOR_SLUGS) {
      expect(holdsManyCredentials(slug)).toBe(true);
    }
  });

  it('still caps every implicitly-resolved platform at one live credential', () => {
    // The invariant the carve-out must not loosen: "the org's OpenAI key" has
    // to stay a single deterministic row.
    for (const id of ['openai', 'anthropic', 'vertex', 'azure-openai', 'aws', 'custom'] as const) {
      expect(holdsManyCredentials(id)).toBe(false);
    }
  });

  it('holds many Vocion tokens, one per integration', () => {
    expect(holdsManyCredentials('vocion')).toBe(true);
  });

  it('keeps the instance URL with the Strapi token, and shows it in full', () => {
    // A Strapi token is worthless against any other instance, so the URL is
    // part of the credential rather than configuration sitting next to it.
    const strapi = getPlatform('strapi');

    expect(strapi.fields.map(field => field.name)).toEqual(['baseUrl', 'token']);
    expect(visibleFields(strapi).map(field => field.name)).toEqual(['baseUrl']);
  });

  it('rejects a Strapi credential whose instance URL is not a URL', () => {
    expect(() => validatePlatformCredential('strapi', { baseUrl: 'cms.example.com', token: 'tok' }))
      .toThrow(/Instance URL/);
  });

  it('accepts a Strapi credential with a URL and a token', () => {
    expect(validatePlatformCredential('strapi', {
      baseUrl: ' https://cms.example.com ',
      token: ' strapi-token ',
    })).toEqual({ baseUrl: 'https://cms.example.com', token: 'strapi-token' });
  });

  it('keeps the base URL with the REST bearer token, shows it in full, and serves the rest connector', () => {
    // Same shape and same cap as Strapi, for the same reason: a token is
    // issued for one API, so a workspace with two APIs holds two credentials
    // and each source names the one it uses.
    const rest = getPlatform('rest');

    expect(rest.label).toBe('REST or MCP API (bearer token)');
    expect(platformForConnectorSlug('mcp')?.id).toBe('rest');
    expect(rest.credentialsPerOrg).toBe('many');
    expect(rest.fields.map(field => field.name)).toEqual(['baseUrl', 'token']);
    expect(visibleFields(rest).map(field => field.name)).toEqual(['baseUrl']);
    expect(platformForConnectorSlug('rest')?.id).toBe('rest');
    expect(() => validatePlatformCredential('rest', { baseUrl: 'api.example', token: 'tok' })).toThrow(/API base URL/);
    expect(validatePlatformCredential('rest', { baseUrl: ' https://api.example ', token: ' tok ' })).toEqual({ baseUrl: 'https://api.example', token: 'tok' });
  });

  it('holds one QuickBooks login per workspace, and refuses a paste, since QuickBooks has no key to paste', () => {
    const quickbooks = getPlatform('quickbooks');

    expect(quickbooks.credentialsPerOrg).toBe('one-live');
    expect(quickbooks.fields).toEqual([]);
    expect(platformForConnectorSlug('quickbooks')?.id).toBe('quickbooks');
    expect(() => validatePlatformCredential('quickbooks', {})).toThrow(/QuickBooks has no key to paste\. Log in with QuickBooks on the Connectors page instead\./);
  });

  it('pairs the Jira token with the email it was issued to', () => {
    const jira = getPlatform('jira');

    expect(jira.fields.map(field => field.name)).toEqual(['email', 'apiToken']);
    expect(visibleFields(jira).map(field => field.name)).toEqual(['email']);
  });

  it('rejects a Jira credential whose email is not an email', () => {
    expect(() => validatePlatformCredential('jira', { email: 'not-an-email', apiToken: 'tok' }))
      .toThrow(/Atlassian account email/);
  });

  it('needs no URL for a Jira credential, because the token works site-wide', () => {
    expect(getPlatform('jira').fields.some(field => field.name === 'baseUrl')).toBe(false);
  });

  it('names each field what the connector reads out of ctx.credentials', () => {
    // The field name is the storage contract between the credential and the
    // connector: store a Granola key under `apiKey` and the connector, which
    // reads `credentials.token`, refuses to sync with a credential that is
    // sitting right there.
    expect(getPlatform('granola').fields.map(field => field.name)).toEqual(['token']);
    expect(getPlatform('hubspot').fields.map(field => field.name)).toEqual(['token']);
    expect(getPlatform('jira').fields.map(field => field.name)).toEqual(['email', 'apiToken']);
    expect(getPlatform('strapi').fields.map(field => field.name)).toEqual(['baseUrl', 'token']);
    expect(getPlatform('posthog').fields.map(field => field.name)).toEqual(['host', 'projectId', 'apiKey']);
    expect(getPlatform('github').fields.map(field => field.name)).toEqual(['token']);
  });

  it('keeps the PostHog host and project id with the key, shown in full, and refuses the public project token', () => {
    // The personal key is only ever spent against one host and project, so
    // the three rotate together; the host and id are identifiers, not secrets.
    const secrecy = Object.fromEntries(getPlatform('posthog').fields.map(f => [f.name, f.secret]));

    expect(secrecy).toEqual({ host: false, projectId: false, apiKey: true });
    expect(getPlatform('posthog').connectorSlugs).toEqual(['posthog']);
    expect(credentialsAreShareable('posthog')).toBe(true);
    expect(holdsManyCredentials('posthog')).toBe(false);
    expect(getPlatform('posthog').helpText).toMatch(/read-only/);
    expect(getPlatform('posthog').helpText).toMatch(/phc_.*NOT what goes here/);

    const stored = validatePlatformCredential('posthog', {
      host: 'https://eu.posthog.com',
      projectId: '4242',
      apiKey: 'phx_fixture_key_0001',
    });

    expect(stored).toEqual({ host: 'https://eu.posthog.com', projectId: '4242', apiKey: 'phx_fixture_key_0001' });
    // The `phc_` project token is public and reads nothing: refused at paste
    // time with the reason, rather than failing on the first sync.
    expect(() => validatePlatformCredential('posthog', { host: 'https://eu.posthog.com', projectId: '4242', apiKey: 'phc_public_token_0001' }))
      .toThrow(/starts with "phx_".*phc_ token is the public project token/);
    expect(() => validatePlatformCredential('posthog', { host: 'eu.posthog.com', projectId: '4242', apiKey: 'phx_fixture_key_0001' }))
      .toThrow(/starts with http/);
    expect(() => validatePlatformCredential('posthog', { host: 'https://eu.posthog.com', projectId: 'phc_public', apiKey: 'phx_fixture_key_0001' }))
      .toThrow(/numeric project id/);
  });

  it('keeps the Zendesk subdomain and client ID in full, the client secret hidden, and refuses another host', () => {
    // The subdomain and client ID name the account and the OAuth client; only
    // the secret authenticates.
    const secrecy = Object.fromEntries(getPlatform('zendesk').fields.map(f => [f.name, f.secret]));

    expect(secrecy).toEqual({
      subdomain: false,
      clientId: false,
      clientSecret: true,
      // Third-party live chat's Conversations API key: ids shown, secrets hidden, all optional.
      conversationsAppId: false,
      conversationsKeyId: false,
      conversationsKeySecret: true,
      conversationsWebhookSecret: true,
    });
    expect(() => validatePlatformCredential('zendesk', { subdomain: 'acme', clientId: 'vocion', clientSecret: 'fixture-secret-0001', conversationsAppId: '../apps' }))
      .toThrow(/Conversations API app ID/);
    expect(getPlatform('zendesk').connectorSlugs).toEqual(['zendesk']);
    expect(credentialsAreShareable('zendesk')).toBe(true);
    expect(holdsManyCredentials('zendesk')).toBe(false);
    expect(validatePlatformCredential('zendesk', { subdomain: 'https://acme.zendesk.com/', clientId: 'vocion', clientSecret: 'fixture-secret-0001' }))
      .toEqual({ subdomain: 'https://acme.zendesk.com/', clientId: 'vocion', clientSecret: 'fixture-secret-0001' });

    for (const subdomain of ['evil.com', 'acme.zendesk.com.evil.com', 'https://acme.zendesk.com/agent']) {
      expect(() => validatePlatformCredential('zendesk', { subdomain, clientId: 'vocion', clientSecret: 'fixture-secret-0001' }), subdomain)
        .toThrow(/before \.zendesk\.com/);
    }
  });

  it('keeps the Sentry host and organization with the token, shown in full, and refuses a DSN', () => {
    // A token is spent against one region and one organization; both are
    // identifiers, and the token is the only secret.
    const secrecy = Object.fromEntries(getPlatform('sentry').fields.map(f => [f.name, f.secret]));

    expect(secrecy).toEqual({ host: false, org: false, token: true });
    expect(getPlatform('sentry').connectorSlugs).toEqual(['sentry']);
    expect(credentialsAreShareable('sentry')).toBe(true);
    expect(holdsManyCredentials('sentry')).toBe(false);
    expect(getPlatform('sentry').helpText).toMatch(/read-only/);
    expect(validatePlatformCredential('sentry', { host: 'https://us.sentry.io', org: 'northwind', token: 'sntrys_fixture_token_0001' }))
      .toEqual({ host: 'https://us.sentry.io', org: 'northwind', token: 'sntrys_fixture_token_0001' });
    // A DSN can only send events: refused at paste time, with the reason.
    expect(() => validatePlatformCredential('sentry', { host: 'https://us.sentry.io', org: 'northwind', token: 'https://0000@o0.ingest.us.sentry.io/1' }))
      .toThrow(/not a DSN/);
    expect(() => validatePlatformCredential('sentry', { host: 'us.sentry.io', org: 'northwind', token: 'sntrys_fixture_token_0001' }))
      .toThrow(/https:\/\/us\.sentry\.io/);
  });

  it('shares one GitHub token across github sources and names the read-only permissions it needs', () => {
    // One token reads every repository it was granted; a source narrows by its
    // repository list, so a second source over the same account types nothing.
    expect(getPlatform('github').connectorSlugs).toEqual(['github']);
    expect(credentialsAreShareable('github')).toBe(true);
    expect(holdsManyCredentials('github')).toBe(false);
    expect(platformForConnectorSlug('github')?.id).toBe('github');

    for (const permission of ['pull_requests:read', 'checks:read', 'contents:read', 'metadata:read', 'actions:read']) {
      expect(getPlatform('github').helpText).toContain(permission);
    }

    // Fine-grained, classic and installation tokens all work, so none is refused by shape.
    expect(validatePlatformCredential('github', { token: ' github_pat_fixture_0001 ' })).toEqual({ token: 'github_pat_fixture_0001' });
    expect(validatePlatformCredential('github', { token: 'ghs_fixture_0001' })).toEqual({ token: 'ghs_fixture_0001' });
    expect(() => validatePlatformCredential('github', { token: '  ' })).toThrow();
  });

  it('hints at the secret half of a two-field connector credential', () => {
    // The list view masks the token, not the email or the URL beside it.
    const stored = validatePlatformCredential('jira', { email: 'ops@example.com', apiToken: 'abcd1234wxyz' });

    expect(keyHint(stored.apiToken!)).toBe('…wxyz');
  });
});

/** The migration that last rebuilt `api_token_org_platform_live_idx`. */
const LATEST_INDEX_MIGRATION = '0237_remove_software_factory.sql';

/**
 * Read a repo file by path segments, relative to the package root.
 * @param segments - Path segments under `packages/core`.
 */
function fileText(...segments: string[]): string {
  return readFileSync(path.join(process.cwd(), ...segments), 'utf8');
}

/**
 * The platform ids the index's `platform NOT IN (...)` predicate carves out,
 * sorted.
 *
 * Anchored on the index name and read from the first predicate after it, so
 * that an unrelated `NOT IN` elsewhere in a long file cannot be mistaken for
 * this one. Reads both spellings: the migration's SQL, and the Drizzle
 * declaration in `Schema.ts`, which says `not in` in lower case against a
 * column reference.
 * @param text - File contents naming the index and then its predicate.
 */
function carveOutIn(text: string): string[] {
  const declaredAt = text.indexOf('api_token_org_platform_live_idx');

  expect(declaredAt).toBeGreaterThan(-1);

  const carveOut = /not\s+in\s+\(([^)]*)\)/i.exec(text.slice(declaredAt));

  expect(carveOut).not.toBeNull();

  return (carveOut?.[1] ?? '')
    .split(',')
    .map(entry => entry.trim().replace(/^'|'$/g, ''))
    .filter(entry => entry.length > 0)
    .sort();
}

describe('editsCredentialsInPlace', () => {
  // A source names its connector credential by row id, so that credential is
  // edited in place; everything else is replaced by a new row on save. Getting
  // this wrong one way breaks every source on the credential after a save
  // (a revoked row); the other way lets an edit overwrite a model key's audit
  // trail. One row per case the rule has to tell apart.
  it.each<[CredentialPlatformId, boolean, string]>([
    ['zendesk', true, 'a connector platform holding one live credential'],
    ['strapi', true, 'a connector platform holding several'],
    ['ahrefs', true, 'a tool provider that is also a connector, which a source names by id'],
    ['anthropic', false, 'a model key, which no source names'],
    ['aws', false, 'an AWS key pair, which no source names'],
    ['tavily', false, 'a tool provider that is not a connector'],
    ['quickbooks', false, 'a connector with no fields to paste, which only logs in'],
    ['hubspot-login-app', false, 'a login app, whose replace ends the logins made with it'],
    ['vocion', false, 'a token Vocion mints, which nobody supplies'],
  ])('%s edits in place: %s (%s)', (platformId, expected) => {
    expect(editsCredentialsInPlace(platformId)).toBe(expected);
  });
});

describe('MANY_CREDENTIAL_PLATFORM_IDS', () => {
  it('names every platform an org may hold several live credentials for', () => {
    // Apollo is deliberately absent: it is a connector, but nothing holds an
    // Apollo key at all, so the cap has never been in anyone's way. See the
    // `apollo` descriptor in registry.ts.
    expect([...MANY_CREDENTIAL_PLATFORM_IDS].sort()).toEqual(
      ['google', 'granola', 'hubspot', 'jira', 'rest', 'slack', 'strapi', 'vocion', 'zoom'],
    );
  });

  it('matches the list the partial unique index carves out', () => {
    // A partial index cannot call into TypeScript, so the migration that last
    // rebuilt the index spells the same platform ids out in SQL. If the two
    // ever drift, an org either loses the one-live cap on an LLM key or cannot
    // hold a second connector credential — and neither shows up until someone
    // tries it.
    expect(carveOutIn(fileText('migrations', LATEST_INDEX_MIGRATION)))
      .toEqual([...MANY_CREDENTIAL_PLATFORM_IDS].sort());
  });

  it('matches the copy of the predicate declared in Schema.ts', () => {
    // A third copy, and the one with no feedback of its own: nothing applies
    // DDL from Schema.ts, so a list that drifts here is wrong in silence and
    // stays wrong until someone reads it and believes it. That is not
    // hypothetical. The Apollo connector added `apollo` to this declaration on
    // 2026-09-04 and to no migration, so Schema.ts said an org could hold
    // several Apollo keys while the database allowed one, and nothing noticed
    // for three weeks. Migration 0153 squared the two up.
    expect(carveOutIn(fileText('src', 'models', 'Schema.ts')))
      .toEqual([...MANY_CREDENTIAL_PLATFORM_IDS].sort());
  });
});

describe('the numbers platforms — warehouses, product analytics, ad platforms', () => {
  const NUMBERS = ['snowflake', 'bigquery', 'databricks', 'redshift', 'mixpanel', 'amplitude', 'linkedin-ads', 'meta-ads'] as const;

  it('gives each connector a platform of its own, one live credential each, so no migration touches the live index', () => {
    for (const id of NUMBERS) {
      expect(platformForConnectorSlug(id)?.id, id).toBe(id);
      expect(holdsManyCredentials(id), id).toBe(false);
      expect(getPlatform(id).howToConnect, id).toBeDefined();
    }
  });

  it('names each field what the provider reads out of the credential, keeping only the secret half masked', () => {
    // The field name is the storage contract between the credential and the
    // provider, as for every connector platform above.
    const contract = Object.fromEntries(NUMBERS.map(id => [id, getPlatform(id).fields.map(f => [f.name, f.secret])]));

    expect(contract).toEqual({
      'snowflake': [['account', false], ['user', false], ['privateKey', true], ['privateKeyPassphrase', true]],
      'bigquery': [['projectId', false], ['clientEmail', false], ['privateKey', true]],
      'databricks': [['host', false], ['token', true]],
      'redshift': [['accessKeyId', false], ['secretAccessKey', true], ['roleArn', false]],
      'mixpanel': [['username', false], ['secret', true]],
      'amplitude': [['apiKey', false], ['secretKey', true]],
      'linkedin-ads': [['token', true]],
      'meta-ads': [['token', true]],
    });
  });

  it('accepts a well-formed credential and refuses a private key that is not a PEM block, never echoing it', () => {
    expect(validatePlatformCredential('snowflake', { account: 'northwind-analytics', user: 'VOCION_READER', privateKey: '-----BEGIN PRIVATE KEY-----\nMIIfixture\n-----END PRIVATE KEY-----' }))
      .toMatchObject({ account: 'northwind-analytics', user: 'VOCION_READER' });
    expect(() => validatePlatformCredential('bigquery', { projectId: 'northwind-analytics', clientEmail: 'vocion-reader@northwind-analytics.iam.gserviceaccount.com', privateKey: 'not-a-key-0001' }))
      .toThrow(/beginning -----BEGIN PRIVATE KEY-----/);
    expect(() => validatePlatformCredential('bigquery', { projectId: 'northwind-analytics', clientEmail: 'vocion-reader@northwind-analytics.iam.gserviceaccount.com', privateKey: 'not-a-key-0001' }))
      .not
      .toThrow(/not-a-key-0001/);
    expect(() => validatePlatformCredential('databricks', { host: 'dbc-1a2b3c4d-5e6f.cloud.databricks.com', token: 'dapi0000fixture0000' }))
      .toThrow(/https:\/\/dbc-/);
  });

  it('takes Redshift as a key pair, a role to assume, or both, each in the AWS shape', () => {
    expect(validatePlatformCredential('redshift', { roleArn: 'arn:aws:iam::123456789012:role/vocion-redshift-read' }))
      .toEqual({ roleArn: 'arn:aws:iam::123456789012:role/vocion-redshift-read' });
    expect(validatePlatformCredential('redshift', { accessKeyId: 'AKIAFIXTURE000000001', secretAccessKey: 'fixture/secret/0000000000000000000000000001' }))
      .toMatchObject({ accessKeyId: 'AKIAFIXTURE000000001' });
    expect(() => validatePlatformCredential('redshift', { roleArn: 'vocion-redshift-read' })).toThrow(/role ARN/);
  });

  it('logs in to LinkedIn and to Facebook (click to auth, 2026-10-25) and asks for the ad account after; a pasted token is the advanced path', () => {
    expect(getPlatform('linkedin-ads').howToConnect?.login).toEqual({ provider: 'linkedin', access: ['r_ads', 'r_ads_reporting'], settingsAfterLogin: [{ key: 'accountId', label: 'ad account' }] });
    expect(getPlatform('meta-ads').howToConnect?.login).toMatchObject({ provider: 'meta', settingsAfterLogin: [{ key: 'accountId', label: 'ad account' }] });
    expect(getPlatform('meta-ads').howToConnect?.paste).toBeDefined();
    expect(getPlatform('linkedin-login-app').loginAppFor).toBe('linkedin');
    expect(getPlatform('meta-login-app').loginAppFor).toBe('meta');
  });
});
