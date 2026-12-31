import type { StackProps } from 'aws-cdk-lib';
/**
 * The single-EC2 Vocion box, in CDK.
 *
 * Reproduces infra/terraform one resource at a time: a one-subnet VPC, a
 * security group, an instance role, the instance, an encrypted data volume
 * that outlives the stack, an Elastic IP, the env secret (created empty, never
 * with a value), daily snapshots of the data volume, and optional Route 53
 * records. What runs ON the box is unchanged: user-data hands off to
 * infra/aws/bootstrap.sh, exactly as it does under Terraform.
 *
 * Every name carries `<namePrefix>-<env>`, so a CDK environment can share an
 * account with the Terraform stack (whose names are fixed) or with another
 * CDK environment.
 */
import type { Construct } from 'constructs';
import type { VocionCdkConfig } from './config';
import { CfnOutput, Duration, RemovalPolicy, Size, Stack, Tags, Validations } from 'aws-cdk-lib';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { renderUserData } from './user-data';

export type VocionBoxStackProps = StackProps & {
  config: VocionCdkConfig;
  /** The first-boot script, still in templatefile() form. */
  userDataTemplate: string;
};

/**
 * The name of the data volume, and the tag the snapshot policy selects.
 * @param c - The deployment's name prefix and env.
 */
export const dataVolumeName = (c: Pick<VocionCdkConfig, 'namePrefix' | 'env'>) => `${c.namePrefix}-data-${c.env}`;

/**
 * Records why a cdk-nag finding is accepted, on the construct it concerns.
 * @param scope - The construct the findings are on.
 * @param findings - Rule ids with the reason each is accepted.
 */
function acknowledge(scope: Construct, findings: { id: string; reason: string }[]) {
  for (const f of findings) {
    Validations.of(scope).acknowledge(f);
  }
}

export class VocionBoxStack extends Stack {
  private readonly zone: string;

  /**
   * The one zone the config names. Answering here instead of looking the
   * account's zones up keeps synth free of AWS calls (and of credentials).
   */
  override get availabilityZones(): string[] {
    return [this.zone];
  }

  constructor(scope: Construct, id: string, props: VocionBoxStackProps) {
    const { config: c } = props;
    super(scope, id, { ...props, env: { account: c.account, region: c.region } });
    this.zone = c.availabilityZone;

    const name = (suffix: string) => `${c.namePrefix}-${c.env}-${suffix}`;
    const partition = this.partition;

    // ----- Network: one public subnet, no NAT (main.tf: vpc, igw, subnet, route table) -----
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: name('vpc'),
      ipAddresses: ec2.IpAddresses.cidr('10.0.0.0/16'),
      availabilityZones: [c.availabilityZone],
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
      restrictDefaultSecurityGroup: false,
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });

    const sg = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc,
      securityGroupName: name('app'),
      description: 'Vocion box: HTTP and HTTPS public, SSH only when configured',
      allowAllOutbound: true,
    });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP (Caddy and the Lets Encrypt HTTP-01 challenge)');
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    if (!c.access.ssmOnly) {
      sg.addIngressRule(ec2.Peer.ipv4(c.access.sshCidr), ec2.Port.tcp(22), 'SSH from the operator');
    }

    // ----- The env secret: created EMPTY, or imported. Never a value in the template. -----
    let secretArn: string;
    let secretId: string;
    if ('create' in c.secret) {
      const secretName = `${c.namePrefix}/${c.env}`;
      // CfnSecret, not secretsmanager.Secret: the L2 adds GenerateSecretString
      // when given no value. With neither property CloudFormation creates an
      // empty secret, which an operator then fills.
      const cfnSecret = new secretsmanager.CfnSecret(this, 'EnvSecret', {
        name: secretName,
        description: `Env vars for the Vocion box (${c.env}). Filled by an operator; never in source.`,
      });
      cfnSecret.applyRemovalPolicy(RemovalPolicy.RETAIN);
      secretArn = cfnSecret.ref;
      secretId = secretName;
    } else {
      const imported = secretsmanager.Secret.fromSecretNameV2(this, 'EnvSecret', c.secret.importName);
      secretArn = `${imported.secretArn}-??????`;
      secretId = c.secret.importName;
    }

    // ----- Instance role (main.tf: aws_iam_role.ec2 + its policies) -----
    const role = new iam.Role(this, 'InstanceRole', {
      roleName: name('ec2-role'),
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Vocion box: reads its own env secret, writes its logs, invokes its agent runtime',
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'ReadOwnEnvSecret',
      actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
      resources: [secretArn],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'WriteOwnLogs',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [`arn:${partition}:logs:${c.region}:${c.account}:log-group:/vocion/*`],
    }));
    // docs/deployment/parent-project-pattern.md: the identity core signs with
    // needs both invoke actions, and both delete actions for harness teardown.
    const agentcoreArn = (kind: string) => `arn:${partition}:bedrock-agentcore:${c.region}:${c.account}:${kind}/*`;
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'AgentRuntime',
      actions: [
        'bedrock-agentcore:InvokeAgentRuntime',
        'bedrock-agentcore:InvokeAgentRuntimeForUser',
        'bedrock-agentcore:DeleteHarness',
        'bedrock-agentcore:DeleteAgentRuntime',
      ],
      resources: [agentcoreArn('runtime'), agentcoreArn('harness')],
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'AgentRuntimeOutputs',
      actions: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath'],
      resources: [`arn:${partition}:ssm:${c.region}:${c.account}:parameter/vocion/agentcore/${c.env}/*`],
    }));
    const bedrockModelStatement = () => new iam.PolicyStatement({
      sid: 'InvokeFoundationModels',
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: [
        ...c.bedrock.modelIdPrefixes.map(p => `arn:${partition}:bedrock:*::foundation-model/${p}*`),
        `arn:${partition}:bedrock:${c.region}:${c.account}:inference-profile/*`,
      ],
    });
    if (c.bedrock.invokeModels) {
      // VOCION_LLM_PROVIDER=bedrock with no org key falls back to this role
      // (libs/llm/bedrockCredentials.ts), so model spend lands on this account.
      role.addToPrincipalPolicy(bedrockModelStatement());
    }

    // ----- The instance (main.tf: aws_instance.app) -----
    const instance = new ec2.Instance(this, 'Instance', {
      instanceName: name('app'),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      availabilityZone: c.availabilityZone,
      instanceType: new ec2.InstanceType(c.instanceType),
      // Cached in context: without the cache every new AMI release would
      // REPLACE the instance (Terraform's ignore_changes = [ami]).
      machineImage: ec2.MachineImage.latestAmazonLinux2023({ cachedInContext: true, cpuType: ec2.AmazonLinuxCpuType.X86_64 }),
      securityGroup: sg,
      role,
      keyPair: c.access.ssmOnly ? undefined : ec2.KeyPair.fromKeyPairName(this, 'KeyPair', c.access.keyName),
      httpTokens: ec2.HttpTokens.REQUIRED,
      // The app reaches AWS from inside a container, one network hop past the
      // instance. Hop limit 1 would cut it off from the role's credentials.
      httpPutResponseHopLimit: c.imdsHopLimit,
      blockDevices: [{
        deviceName: '/dev/xvda',
        volume: ec2.BlockDeviceVolume.ebs(c.rootVolumeGb, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true, deleteOnTermination: true }),
      }],
      userData: ec2.UserData.custom(renderUserData(props.userDataTemplate, {
        secret_id: secretId,
        region: c.region,
        git_repo: c.gitRepo,
        git_ref: c.gitRef,
      })),
      // Terraform: user_data_replace_on_change = false. A changed first-boot
      // script must not replace a running box.
      userDataCausesReplacement: false,
    });

    // ----- Data volume: survives the stack (main.tf: prevent_destroy) -----
    const dataName = dataVolumeName(c);
    const dataVolume = new ec2.Volume(this, 'DataVolume', {
      volumeName: dataName,
      availabilityZone: c.availabilityZone,
      size: Size.gibibytes(c.dataVolumeGb),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      encrypted: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new ec2.CfnVolumeAttachment(this, 'DataVolumeAttachment', {
      instanceId: instance.instanceId,
      volumeId: dataVolume.volumeId,
      device: '/dev/sdf',
    });

    // ----- Elastic IP -----
    const eip = new ec2.CfnEIP(this, 'Eip', { domain: 'vpc', tags: [{ key: 'Name', value: name('eip') }] });
    new ec2.CfnEIPAssociation(this, 'EipAssociation', { allocationId: eip.attrAllocationId, instanceId: instance.instanceId });

    // ----- Daily snapshots (snapshots.tf). Targets THIS env's volume name only:
    // the Terraform policy selects Name=vocion-data account-wide. -----
    const dlmRole = new iam.Role(this, 'SnapshotRole', {
      roleName: name('dlm'),
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSDataLifecycleManagerServiceRole')],
    });
    new dlm.CfnLifecyclePolicy(this, 'DataVolumeSnapshots', {
      // DLM descriptions allow only letters, digits, spaces, _ and -.
      description: `Vocion ${c.env} daily snapshot of ${dataName}`,
      executionRoleArn: dlmRole.roleArn,
      state: 'ENABLED',
      policyDetails: {
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: 'Name', value: dataName }],
        schedules: [{
          name: 'daily',
          createRule: { interval: 24, intervalUnit: 'HOURS', times: ['07:00'] },
          retainRule: { count: c.snapshotRetentionCount },
          copyTags: true,
          tagsToAdd: [{ key: 'SnapshotCreator', value: 'dlm' }, { key: 'Environment', value: c.env }],
        }],
      },
    });

    // ----- DNS (route53.tf), or nothing when the client manages it -----
    if (c.dns) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: c.dns.hostedZoneId,
        zoneName: c.dns.zoneName,
      });
      c.dns.records.forEach((record, i) => {
        new route53.ARecord(this, `Record${i}`, {
          zone,
          recordName: record === '@' ? undefined : record,
          target: route53.RecordTarget.fromIpAddresses(eip.attrPublicIp),
          ttl: Duration.minutes(5),
        });
      });
    }

    // ----- Optional: the role AgentCore harnesses run as (parent-project-pattern.md) -----
    if (c.agentcore.harnessRole) {
      const harness = new iam.Role(this, 'AgentCoreHarnessRole', {
        roleName: 'VocionAgentCoreHarnessRole',
        assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
          conditions: { StringEquals: { 'aws:SourceAccount': c.account } },
        }),
        description: 'Role AgentCore assumes to run Vocion aws-managed-harness agents',
      });
      harness.addToPrincipalPolicy(bedrockModelStatement());
      acknowledge(harness, [
        { id: 'AwsSolutions-IAM5', reason: 'Model access is by provider prefix across regions, which cross-region inference profiles require.' },
      ]);
    }

    // ----- Tags -----
    Tags.of(this).add('vocion:env', c.env);
    Tags.of(this).add('vocion:iac', 'cdk');
    for (const [k, v] of Object.entries(c.tags)) {
      Tags.of(this).add(k, v);
    }

    // ----- Outputs (outputs.tf) -----
    new CfnOutput(this, 'PublicIp', { value: eip.attrPublicIp, description: 'Elastic IP of the box. Point DNS here when dns is null.' });
    new CfnOutput(this, 'Hostname', { value: c.hostname });
    new CfnOutput(this, 'Url', { value: `https://${c.hostname}` });
    new CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'DataVolumeId', { value: dataVolume.volumeId });
    new CfnOutput(this, 'SecretArn', { value: secretArn });
    new CfnOutput(this, 'SessionCommand', { value: `aws ssm start-session --region ${c.region} --target ${instance.instanceId}` });

    // ----- cdk-nag: every suppression says why -----
    acknowledge(vpc, [
      { id: 'AwsSolutions-VPC7', reason: 'Parity with infra/terraform, which has no flow logs; a single public web box. Add them per deployment if required.' },
    ]);
    acknowledge(sg, [
      { id: 'AwsSolutions-EC23', reason: 'A public web server: 80 and 443 are open to the internet on purpose. SSH is never open to 0.0.0.0/0 (config validation).' },
    ]);
    acknowledge(role, [
      { id: 'AwsSolutions-IAM4', reason: 'AmazonSSMManagedInstanceCore is the AWS-maintained policy for Session Manager access to the box.' },
      { id: 'AwsSolutions-IAM5', reason: 'Wildcards are suffix-only and scoped to this account and region: log groups under /vocion/, this env\'s SSM outputs, AgentCore runtimes and harnesses whose ids AWS generates, models by provider prefix (cross-region inference needs any region), and the imported secret\'s random ARN suffix.' },
    ]);
    acknowledge(dlmRole, [
      { id: 'AwsSolutions-IAM4', reason: 'AWSDataLifecycleManagerServiceRole is the AWS-maintained policy DLM requires (parity with snapshots.tf).' },
    ]);
    acknowledge(instance, [
      { id: 'AwsSolutions-EC28', reason: 'Detailed monitoring is a per-deployment cost choice; parity with infra/terraform.' },
      { id: 'AwsSolutions-EC29', reason: 'Termination protection is left to the operator; the data volume is retained regardless.' },
    ]);
    if ('create' in c.secret) {
      acknowledge(this, [
        { id: 'AwsSolutions-SMG4', reason: 'The secret holds many unrelated app settings filled by an operator; there is no single credential to rotate.' },
      ]);
    }
  }
}
