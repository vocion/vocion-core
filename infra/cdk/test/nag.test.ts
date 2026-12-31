import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { expect, it } from 'vitest';
import { validateConfig } from '../lib/config';
import { VocionBoxStack } from '../lib/vocion-box-stack';

const CORE_USER_DATA = path.resolve(__dirname, '../../terraform/user-data.sh');
const EXAMPLE = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../config/example.json'), 'utf8'));
const AMI_CONTEXT_KEY = 'ssm:account=123456789012:parameterName=/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-6.1-x86_64:region=us-east-1';

it.each([
  ['the example', {}],
  ['with SSH, an imported secret, model access and the harness role', {
    access: { ssmOnly: false, sshCidr: '203.0.113.7/32', keyName: 'ops' },
    secret: { importName: 'team/app' },
    bedrock: { invokeModels: true },
    agentcore: { harnessRole: true },
  }],
])('passes AwsSolutionsChecks, every exception acknowledged with a reason: %s', (_name, overrides) => {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocion-cdk-nag-'));
  const app = new App({ outdir, context: { [AMI_CONTEXT_KEY]: 'ami-0123456789abcdef0' } });
  new VocionBoxStack(app, 'nag-stack', {
    config: validateConfig({ ...EXAMPLE, ...overrides }),
    userDataTemplate: fs.readFileSync(CORE_USER_DATA, 'utf8'),
  });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  let failure: unknown;
  try {
    app.synth();
  } catch (e) {
    failure = e;
  }
  const report = path.join(outdir, 'policy-validation-report.json');
  const text = fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : '';

  expect(failure, text || String(failure)).toBeUndefined();
});
