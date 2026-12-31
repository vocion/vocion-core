# infra/cdk: the box, in AWS CDK

An alternative to [`infra/terraform`](../terraform) for clients whose
infrastructure is CDK. It builds the same single-EC2 box, and what runs on
the box is unchanged: the instance boots with
[`infra/terraform/user-data.sh`](../terraform/user-data.sh) (rendered here,
never forked), which hands off to [`infra/aws/bootstrap.sh`](../aws/bootstrap.sh).

**One tool per environment.** Choose OpenTofu or CDK when an environment is
created and keep it. Never point both at the same environment.

## What it creates

| Resource | Notes |
|---|---|
| VPC `10.0.0.0/16`, one public subnet, internet gateway | No NAT. Same shape as `main.tf`. |
| Security group | 80 and 443 public. Port 22 only when `access.sshCidr` is set, and never to `0.0.0.0/0`. |
| Instance role | Reads **this env's** secret only; writes log groups under `/vocion/`; Session Manager (`AmazonSSMManagedInstanceCore`); invokes and tears down AgentCore runtimes and harnesses in this account and region; reads `/vocion/agentcore/<env>/*`. Bedrock model access only with `bedrock.invokeModels`. |
| EC2 instance | Amazon Linux 2023 (cached in context, so a new AMI never replaces the box), encrypted gp3 root, IMDSv2 required, hop limit 2 so containers reach the role. A changed first-boot script does not replace the instance. |
| Data volume | Encrypted gp3 at `/dev/sdf`, named `<namePrefix>-data-<env>`, **retained** when the stack is deleted. |
| Elastic IP | Associated with the instance. |
| Env secret | `<namePrefix>/<env>`, created **empty** and retained, or imported by name. No value ever appears in code, config, context or the template. |
| Daily snapshots | DLM policy targeting `Name=<namePrefix>-data-<env>` only. (The Terraform policy selects `Name=vocion-data` account-wide; the names differ so the two never double-snapshot.) |
| Route 53 A records | Optional. With `dns: null` the client manages DNS from the `PublicIp` output. |
| `VocionAgentCoreHarnessRole` | Optional (`agentcore.harnessRole`), for `aws-managed-harness` agents. See `docs/deployment/parent-project-pattern.md`. |

Every name is prefixed `<namePrefix>-<env>`, so a CDK environment can share an
account with the Terraform stack or another environment. Everything is tagged
`vocion:env=<env>` and `vocion:iac=cdk`.

## Config

A JSON file passed as `-c config=<path>`. The path resolves from the **current
working directory**. [`config/example.json`](./config/example.json) shows every
key. Synth fails with every problem listed when a value is missing or wrong.

| Key | Default | Notes |
|---|---|---|
| `env` | required | `production`, `staging`, ... Prefixes every name. |
| `namePrefix` | `vocion` | Prefix for resource names. Change it when the account's IAM grants are scoped to a prefix. |
| `account`, `region` | required | No defaults, on purpose. |
| `availabilityZone` | `<region>a` | |
| `hostname` | required | The app hostname. Becomes the outputs; DNS records come from `dns`. |
| `dns` | required | `{ "hostedZoneId", "zoneName", "records": ["app"] }` (`@` is the apex), or `null` when the client manages DNS. |
| `instanceType`, `rootVolumeGb`, `dataVolumeGb`, `snapshotRetentionCount` | `r6i.large`, 32, 100, 7 | |
| `access` | `{ "ssmOnly": true }` | Or `{ "ssmOnly": false, "sshCidr": "x.x.x.x/32", "keyName": "<existing key pair>" }`. |
| `secret` | `{ "create": true }` | Or `{ "importName": "<existing secret>" }`. |
| `gitRepo`, `gitRef` | core's public URL, `main` | What the box clones on first boot. `gitRef` must be a **branch**: `bootstrap.sh` runs `git pull --ff-only` after checkout. |
| `userDataPath` | core's `infra/terraform/user-data.sh` | A parent project's own first-boot script, same placeholders. Relative to the config file. |
| `agentcore.harnessRole` | `false` | |
| `bedrock` | `{ "invokeModels": false, "modelIdPrefixes": ["anthropic."] }` | `true` lets the instance role call those models, so `VOCION_LLM_PROVIDER=bedrock` works with no stored key and spend lands on this account. |
| `imdsHopLimit` | 2 | |
| `tags` | `{}` | Extra tags on everything. |

## How a parent project uses it

Call core's app; never copy the stack, and never import core's TypeScript into
your own CDK app (two copies of `aws-cdk-lib` break construct type checks).

```
<client>-vocion/
├── vocion-core/                 the submodule, pinned to a release
└── infra/cdk/
    ├── cdk.json
    ├── cdk.context.json         committed here: pins the AMI for your account
    └── config/production.json
```

`infra/cdk/cdk.json`:

```json
{
  "app": "../../vocion-core/infra/cdk/node_modules/.bin/tsx ../../vocion-core/infra/cdk/bin/vocion.ts",
  "context": { "config": "config/production.json" }
}
```

Once per checkout, install core's CDK dependencies (`node_modules` is
gitignored in core, so the submodule stays clean):

```bash
npm ci --prefix vocion-core/infra/cdk
```

Then from `infra/cdk`, with core's CDK CLI:

```bash
CDK=../../vocion-core/infra/cdk/node_modules/.bin/cdk
$CDK synth
$CDK bootstrap aws://<account>/<region>   # once per account and region, if not already bootstrapped
$CDK diff
$CDK deploy
git add cdk.context.json
```

`cdk.out/` and `cdk.context.json` land in your folder, not in the submodule.
`git -C vocion-core status` stays clean.

## After the first deploy

1. **Fill the secret.** It starts empty, so the first boot stops at the
   secret fetch. Put the env (see `infra/aws/.env.production.example`) as one
   JSON object:

   ```bash
   aws secretsmanager put-secret-value --secret-id <namePrefix>/<env> --secret-string file://env.json
   ```

2. **Run the first boot again**, through Session Manager (no SSH needed):

   ```bash
   aws ssm send-command --instance-ids <InstanceId> --document-name AWS-RunShellScript \
     --parameters 'commands=["bash /var/lib/cloud/instance/scripts/part-001"]'
   ```

   Running it again is safe; every step is idempotent. It also mounts the data
   volume if the volume attached after the first boot started.

3. **Agent runtime**: core's scripts, unchanged:
   `infra/agentcore/provision.sh`, `deploy-runtime.sh`, `smoke-invoke.sh`.

## Developing this package

```bash
npm ci
npm test            # no AWS credentials needed: the AMI is fed in through context
npm run typecheck
```

`test/nag.test.ts` runs cdk-nag's `AwsSolutionsChecks`. Every accepted
finding is acknowledged on its construct with the reason.

### Regenerating the user-data fixture

`test/user-data.terraform-rendered.sh` is core's `user-data.sh` rendered by
OpenTofu's own `templatefile()`, so the CDK renderer is checked against the
real thing. After changing `user-data.sh`, re-render it (needs `tofu`, no AWS access):

```bash
bash infra/cdk/test/regenerate-fixture.sh
```

CI runs the same script and fails if the committed fixture is stale.
