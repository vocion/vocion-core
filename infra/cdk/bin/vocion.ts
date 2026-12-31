/**
 * CDK entrypoint for the Vocion box.
 *
 *   cdk synth|diff|deploy -c config=<path to config JSON>
 *
 * The config path resolves from the CURRENT WORKING DIRECTORY, so a parent
 * project runs the CDK CLI from its own folder and keeps its config, its
 * cdk.context.json and its cdk.out there (infra/cdk/README.md). The default
 * first-boot script resolves from this file, i.e. core's own
 * infra/terraform/user-data.sh.
 */
import fs from 'node:fs';
import path from 'node:path';
import { App } from 'aws-cdk-lib';
import { ConfigError, loadConfig } from '../lib/config';
import { VocionBoxStack } from '../lib/vocion-box-stack';

const CORE_USER_DATA = path.resolve(__dirname, '../../terraform/user-data.sh');

const app = new App();
const configArg = app.node.tryGetContext('config');
if (typeof configArg !== 'string' || configArg.length === 0) {
  console.error('Pass a config file: cdk <command> -c config=config/<env>.json (see infra/cdk/README.md)');
  process.exit(1);
}

let config;
try {
  config = loadConfig(configArg);
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}

new VocionBoxStack(app, `${config.namePrefix}-${config.env}`, {
  stackName: `${config.namePrefix}-${config.env}`,
  description: `Vocion box (${config.env}), CDK option of vocion-core infra`,
  config,
  userDataTemplate: fs.readFileSync(config.userDataPath ?? CORE_USER_DATA, 'utf8'),
});
