import type { VocionCdkConfig } from '../lib/config';
import fs from 'node:fs';
import path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../lib/config';
import { renderUserData } from '../lib/user-data';
import { VocionBoxStack } from '../lib/vocion-box-stack';

const CORE_USER_DATA = path.resolve(__dirname, '../../terraform/user-data.sh');
const EXAMPLE = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../config/example.json'), 'utf8'));
const AMI_CONTEXT_KEY = 'ssm:account=123456789012:parameterName=/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-6.1-x86_64:region=us-east-1';

function synth(overrides: Record<string, unknown> = {}) {
  const config: VocionCdkConfig = validateConfig({ ...EXAMPLE, ...overrides });
  // The AMI comes from context, so synth makes no AWS call.
  const app = new App({ context: { [AMI_CONTEXT_KEY]: 'ami-0123456789abcdef0' } });
  const stack = new VocionBoxStack(app, 'test-stack', { config, userDataTemplate: fs.readFileSync(CORE_USER_DATA, 'utf8') });
  return { app, stack, template: Template.fromStack(stack), json: Template.fromStack(stack).toJSON() };
}

type Statement = { Sid?: string; Action: string | string[]; Resource: unknown };
function roleStatements(json: Record<string, any>, roleLogicalIdPrefix: string): Statement[] {
  return Object.entries(json.Resources as Record<string, any>)
    .filter(([, r]) => r.Type === 'AWS::IAM::Policy')
    .filter(([, r]) => JSON.stringify(r.Properties.Roles).includes(roleLogicalIdPrefix))
    .flatMap(([, r]) => r.Properties.PolicyDocument.Statement as Statement[]);
}

describe('vocion box stack', () => {
  it('uses the AMI from context, with no lookup', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::EC2::Instance', { ImageId: 'ami-0123456789abcdef0' });
  });

  it('retains the data volume and names it for this env', () => {
    const { template } = synth();
    template.hasResource('AWS::EC2::Volume', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({
        Encrypted: true,
        VolumeType: 'gp3',
        Size: 100,
        Tags: Match.arrayWith([{ Key: 'Name', Value: 'vocion-data-production' }]),
      }),
    });
    template.hasResourceProperties('AWS::EC2::VolumeAttachment', { Device: '/dev/sdf' });
  });

  it('snapshots exactly this env\'s data volume', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
      State: 'ENABLED',
      PolicyDetails: Match.objectLike({
        TargetTags: [{ Key: 'Name', Value: 'vocion-data-production' }],
        Schedules: [Match.objectLike({ RetainRule: { Count: 7 } })],
      }),
    });
  });

  it('never puts a secret value in the template', () => {
    const { json, template } = synth();
    // Property names, not the whole text: the first-boot script itself reads
    // `--query SecretString`, which is not a value.
    const secrets = Object.values(json.Resources as Record<string, any>).filter(r => r.Type === 'AWS::SecretsManager::Secret');

    expect(secrets).toHaveLength(1);

    for (const r of secrets) {
      expect(Object.keys(r.Properties)).not.toContain('SecretString');
      expect(Object.keys(r.Properties)).not.toContain('GenerateSecretString');
    }

    expect(JSON.stringify(json)).not.toContain('SecretStringTemplate');

    template.hasResource('AWS::SecretsManager::Secret', { DeletionPolicy: 'Retain', Properties: { Name: 'vocion/production', Description: Match.anyValue() } });
  });

  it('scopes the instance role: one secret, no bare * on secrets, ssm or agentcore', () => {
    const { json } = synth({ bedrock: { invokeModels: true } });
    const statements = roleStatements(json, 'InstanceRole');
    const secret = statements.find(s => s.Sid === 'ReadOwnEnvSecret')!;

    expect(secret.Resource).toEqual({ Ref: expect.stringMatching(/^EnvSecret/) });

    for (const s of statements) {
      const actions = ([] as string[]).concat(s.Action);
      if (actions.some(a => /^(?:secretsmanager|ssm|bedrock-agentcore|bedrock):/.test(a))) {
        expect(([] as unknown[]).concat(s.Resource)).not.toContain('*');
      }
    }
    const agent = statements.find(s => s.Sid === 'AgentRuntime')!;

    expect(agent.Action).toEqual(expect.arrayContaining([
      'bedrock-agentcore:InvokeAgentRuntime',
      'bedrock-agentcore:InvokeAgentRuntimeForUser',
      'bedrock-agentcore:DeleteHarness',
      'bedrock-agentcore:DeleteAgentRuntime',
    ]));
  });

  it('only grants model access when asked', () => {
    expect(roleStatements(synth().json, 'InstanceRole').some(s => s.Sid === 'InvokeFoundationModels')).toBe(false);
    expect(roleStatements(synth({ bedrock: { invokeModels: true } }).json, 'InstanceRole').some(s => s.Sid === 'InvokeFoundationModels')).toBe(true);
  });

  it('scopes an imported secret to its name and random suffix', () => {
    const { json } = synth({ secret: { importName: 'team/app' } });
    const secret = roleStatements(json, 'InstanceRole').find(s => s.Sid === 'ReadOwnEnvSecret')!;

    expect(JSON.stringify(secret.Resource)).toContain(':secret:team/app-??????');
    expect(JSON.stringify(json)).not.toContain('AWS::SecretsManager::Secret');
  });

  it('requires IMDSv2 and lets containers reach the role', () => {
    const { template } = synth();
    template.hasResourceProperties('AWS::EC2::Instance', {
      MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 2 },
    });
  });

  it('opens no SSH port when ssmOnly, and only the operator CIDR otherwise', () => {
    const ingress = (t: Record<string, any>) => Object.values(t.Resources as Record<string, any>)
      .filter(r => r.Type === 'AWS::EC2::SecurityGroup')
      .flatMap(r => r.Properties.SecurityGroupIngress ?? []);
    const closed = ingress(synth().json);

    expect(closed.map((r: any) => r.FromPort).sort()).toEqual([443, 80]);

    const open = ingress(synth({ access: { ssmOnly: false, sshCidr: '203.0.113.7/32', keyName: 'ops' } }).json);

    expect(open).toContainEqual(expect.objectContaining({ FromPort: 22, CidrIp: '203.0.113.7/32' }));
  });

  it('writes DNS records only when configured', () => {
    synth().template.resourceCountIs('AWS::Route53::RecordSet', 1);
    synth({ dns: null }).template.resourceCountIs('AWS::Route53::RecordSet', 0);
  });

  it('creates the harness role only on request', () => {
    synth().template.resourcePropertiesCountIs('AWS::IAM::Role', { RoleName: 'VocionAgentCoreHarnessRole' }, 0);
    synth({ agentcore: { harnessRole: true } }).template.resourcePropertiesCountIs('AWS::IAM::Role', { RoleName: 'VocionAgentCoreHarnessRole' }, 1);
  });

  it('matches the template snapshot', () => {
    expect(synth().json).toMatchSnapshot();
  });
});

describe('user-data', () => {
  const vars = { secret_id: 'vocion/production', region: 'us-east-1', git_repo: 'https://github.com/vocion/core.git', git_ref: 'main' };

  it('renders core\'s script exactly as Terraform templatefile() does', () => {
    // Fixture produced by OpenTofu itself: see README "Regenerating the user-data fixture".
    const expected = fs.readFileSync(path.resolve(__dirname, 'user-data.terraform-rendered.sh'), 'utf8');

    expect(renderUserData(fs.readFileSync(CORE_USER_DATA, 'utf8'), vars)).toBe(expected);
  });

  it('leaves no placeholder or escape behind', () => {
    const out = renderUserData(fs.readFileSync(CORE_USER_DATA, 'utf8'), vars);

    expect(out).not.toContain('$${');

    for (const name of Object.keys(vars)) {
      expect(out).not.toContain(`\${${name}}`);
    }
  });

  it('refuses an unknown variable', () => {
    // eslint-disable-next-line no-template-curly-in-string -- a templatefile() variable, on purpose
    expect(() => renderUserData('echo ${nope}', vars)).toThrow(/nope/);
  });

  it('refuses template directives it cannot render', () => {
    expect(() => renderUserData('%{ if true }x%{ endif }', vars)).toThrow(/directive/);
  });
});

describe('config validation', () => {
  const base = { ...EXAMPLE };

  it('accepts the example', () => {
    expect(validateConfig(base).hostname).toBe('app.example.com');
  });

  it.each(['account', 'region', 'hostname', 'env'])('rejects a missing %s', (key) => {
    const raw = { ...base };
    delete raw[key];

    expect(() => validateConfig(raw)).toThrow(new RegExp(`${key} is required`));
  });

  it('rejects SSH open to the internet', () => {
    expect(() => validateConfig({ ...base, access: { ssmOnly: false, sshCidr: '0.0.0.0/0', keyName: 'ops' } })).toThrow(/whole internet/);
  });

  it('requires dns to be stated, even as null', () => {
    const raw = { ...base };
    delete raw.dns;

    expect(() => validateConfig(raw)).toThrow(/dns is required/);
    expect(validateConfig({ ...base, dns: null }).dns).toBeNull();
  });

  it('rejects unknown keys so typos do not pass silently', () => {
    expect(() => validateConfig({ ...base, hostName: 'x' })).toThrow(/unknown key "hostName"/);
  });

  it('reports every problem at once', () => {
    try {
      validateConfig({ env: 'Bad Env', dns: null });

      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toMatch(/env/);
      expect((e as Error).message).toMatch(/account is required/);
      expect((e as Error).message).toMatch(/hostname is required/);
    }
  });
});
