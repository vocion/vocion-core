/**
 * The config a deployment passes to the CDK app (`-c config=<path>`).
 *
 * Everything a client varies lives here and nowhere else. There are no
 * defaults for the account, the region or the hostname: a synth that
 * silently targeted someone else's account is worse than one that refuses.
 * Validation collects every problem before failing, so one run shows them all.
 */
import fs from 'node:fs';
import path from 'node:path';

export type DnsConfig = {
  hostedZoneId: string;
  zoneName: string;
  /** Record names relative to the zone. `@` is the zone apex. */
  records: string[];
};

export type AccessConfig
  = | { ssmOnly: true }
    | { ssmOnly: false; sshCidr: string; keyName: string };

export type SecretConfig = { create: true } | { importName: string };

export type VocionCdkConfig = {
  env: string;
  /** Prefix for every resource name. Default `vocion`. */
  namePrefix: string;
  account: string;
  region: string;
  availabilityZone: string;
  hostname: string;
  dns: DnsConfig | null;
  instanceType: string;
  rootVolumeGb: number;
  dataVolumeGb: number;
  snapshotRetentionCount: number;
  access: AccessConfig;
  secret: SecretConfig;
  gitRepo: string;
  gitRef: string;
  /** Resolved absolute path, or null for core's own first-boot script. */
  userDataPath: string | null;
  agentcore: { harnessRole: boolean };
  bedrock: { invokeModels: boolean; modelIdPrefixes: string[] };
  /** IMDS PUT hop limit. 2 lets containers on the box reach the instance role. */
  imdsHopLimit: number;
  tags: Record<string, string>;
};

export class ConfigError extends Error {
  constructor(source: string, readonly problems: string[]) {
    super(`Invalid CDK config (${source}):\n${problems.map(p => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const DEFAULT_GIT_REPO = 'https://github.com/vocion/core.git';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function ipv4CidrProblem(cidr: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!m) {
    return `access.sshCidr "${cidr}" is not an IPv4 CIDR such as 203.0.113.7/32`;
  }
  if (m.slice(1, 5).some(o => Number(o) > 255) || Number(m[5]) > 32) {
    return `access.sshCidr "${cidr}" is not a valid IPv4 CIDR`;
  }
  if (Number(m[5]) === 0) {
    return 'access.sshCidr must not open SSH to the whole internet (/0); use your own address as /32, or ssmOnly';
  }
  return null;
}

/**
 * Validates a parsed config object. `baseDir` resolves a relative
 * `userDataPath` (the folder the config file sits in).
 * @param raw - The parsed JSON.
 * @param source - Where it came from, for error messages.
 * @param baseDir - Folder a relative `userDataPath` resolves from.
 */
export function validateConfig(raw: unknown, source = 'config', baseDir = process.cwd()): VocionCdkConfig {
  const problems: string[] = [];
  if (!isObject(raw)) {
    throw new ConfigError(source, ['the config must be a JSON object']);
  }

  const str = (key: string, opts: { required?: boolean; pattern?: RegExp; hint?: string } = {}): string | undefined => {
    const v = raw[key];
    if (v === undefined || v === null || v === '') {
      if (opts.required) {
        problems.push(`${key} is required${opts.hint ? ` (${opts.hint})` : ''}`);
      }
      return undefined;
    }
    if (typeof v !== 'string') {
      problems.push(`${key} must be a string`);
      return undefined;
    }
    if (opts.pattern && !opts.pattern.test(v)) {
      problems.push(`${key} "${v}" is not valid${opts.hint ? ` (${opts.hint})` : ''}`);
      return undefined;
    }
    return v;
  };

  const int = (key: string, fallback: number, min: number, max: number): number => {
    const v = raw[key];
    if (v === undefined) {
      return fallback;
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      problems.push(`${key} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return v;
  };

  const env = str('env', { required: true, pattern: /^[a-z][a-z0-9-]{0,23}$/, hint: 'lowercase letters, digits and dashes, e.g. production' });
  const namePrefix = str('namePrefix', { pattern: /^[a-z][a-z0-9-]{0,31}$/, hint: 'lowercase letters, digits and dashes' }) ?? 'vocion';
  const account = str('account', { required: true, pattern: /^\d{12}$/, hint: 'the 12-digit AWS account id' });
  const region = str('region', { required: true, pattern: /^[a-z]{2}(-[a-z]+)+-\d$/, hint: 'e.g. us-east-1' });
  const hostname = str('hostname', {
    required: true,
    pattern: /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    hint: 'a lowercase DNS name such as app.example.com',
  });
  const az = str('availabilityZone', { pattern: /^[a-z]{2}(-[a-z]+)+-\d[a-z]$/, hint: 'e.g. us-east-1a' });
  if (az && region && !az.startsWith(region)) {
    problems.push(`availabilityZone ${az} is not in region ${region}`);
  }
  const instanceType = str('instanceType', { pattern: /^[a-z][a-z0-9-]*\.[a-z0-9]+$/, hint: 'e.g. r6i.large' }) ?? 'r6i.large';

  // dns
  let dns: DnsConfig | null = null;
  if (raw.dns === undefined) {
    problems.push('dns is required: an object with hostedZoneId, zoneName and records, or null when the client manages DNS');
  } else if (raw.dns !== null) {
    if (!isObject(raw.dns)) {
      problems.push('dns must be an object or null');
    } else {
      const { hostedZoneId, zoneName, records } = raw.dns;
      const before = problems.length;
      if (typeof hostedZoneId !== 'string' || !/^Z[A-Z0-9]{1,31}$/.test(hostedZoneId)) {
        problems.push('dns.hostedZoneId must be a Route 53 zone id such as Z0123456789ABCDEFGHIJ');
      }
      if (typeof zoneName !== 'string' || zoneName.length === 0) {
        problems.push('dns.zoneName is required');
      }
      if (!Array.isArray(records) || records.length === 0 || !records.every(r => typeof r === 'string' && /^(?:@|[a-z0-9*](?:[a-z0-9.-]*[a-z0-9])?)$/.test(r))) {
        problems.push('dns.records must be a non-empty list of record names relative to the zone, e.g. ["app"] or ["@"]');
      }
      if (problems.length === before) {
        dns = { hostedZoneId: hostedZoneId as string, zoneName: (zoneName as string).replace(/\.$/, ''), records: records as string[] };
      }
    }
  }

  // access
  let access: AccessConfig = { ssmOnly: true };
  if (raw.access !== undefined) {
    if (!isObject(raw.access)) {
      problems.push('access must be an object');
    } else if (raw.access.ssmOnly === true || (raw.access.ssmOnly === undefined && raw.access.sshCidr === undefined)) {
      if (raw.access.sshCidr !== undefined) {
        problems.push('access: ssmOnly and sshCidr cannot both be set');
      }
    } else {
      const { sshCidr, keyName } = raw.access;
      if (typeof sshCidr !== 'string') {
        problems.push('access.sshCidr is required when ssmOnly is false');
      } else {
        const p = ipv4CidrProblem(sshCidr);
        if (p) {
          problems.push(p);
        }
      }
      if (typeof keyName !== 'string' || keyName.length === 0) {
        problems.push('access.keyName (an existing EC2 key pair) is required with sshCidr');
      }
      if (typeof sshCidr === 'string' && typeof keyName === 'string') {
        access = { ssmOnly: false, sshCidr, keyName };
      }
    }
  }

  // secret
  let secret: SecretConfig = { create: true };
  if (raw.secret !== undefined) {
    if (isObject(raw.secret) && raw.secret.create === true && raw.secret.importName === undefined) {
      secret = { create: true };
    } else if (isObject(raw.secret) && typeof raw.secret.importName === 'string' && raw.secret.importName.length > 0 && raw.secret.create === undefined) {
      secret = { importName: raw.secret.importName };
    } else {
      problems.push('secret must be { "create": true } or { "importName": "<existing secret name>" }');
    }
  }

  // agentcore / bedrock
  let harnessRole = false;
  if (raw.agentcore !== undefined) {
    if (!isObject(raw.agentcore) || (raw.agentcore.harnessRole !== undefined && typeof raw.agentcore.harnessRole !== 'boolean')) {
      problems.push('agentcore must be { "harnessRole": true | false }');
    } else {
      harnessRole = raw.agentcore.harnessRole === true;
    }
  }
  let bedrock = { invokeModels: false, modelIdPrefixes: ['anthropic.'] };
  if (raw.bedrock !== undefined) {
    const b = raw.bedrock;
    if (!isObject(b) || (b.invokeModels !== undefined && typeof b.invokeModels !== 'boolean')) {
      problems.push('bedrock must be { "invokeModels": true | false, "modelIdPrefixes"?: ["anthropic."] }');
    } else {
      const prefixes = b.modelIdPrefixes ?? ['anthropic.'];
      if (!Array.isArray(prefixes) || prefixes.length === 0 || !prefixes.every(p => typeof p === 'string' && /^[a-z0-9-]+\.$/.test(p))) {
        problems.push('bedrock.modelIdPrefixes must be provider prefixes ending in a dot, e.g. ["anthropic."]');
      } else {
        bedrock = { invokeModels: b.invokeModels === true, modelIdPrefixes: prefixes as string[] };
      }
    }
  }

  // tags
  const tags: Record<string, string> = {};
  if (raw.tags !== undefined) {
    if (!isObject(raw.tags) || !Object.values(raw.tags).every(v => typeof v === 'string')) {
      problems.push('tags must be an object of string values');
    } else {
      Object.assign(tags, raw.tags);
    }
  }

  const userDataRaw = str('userDataPath');
  let userDataPath: string | null = null;
  if (userDataRaw) {
    userDataPath = path.resolve(baseDir, userDataRaw);
    if (!fs.existsSync(userDataPath)) {
      problems.push(`userDataPath ${userDataPath} does not exist`);
    }
  }

  const known = new Set(['env', 'namePrefix', 'account', 'region', 'availabilityZone', 'hostname', 'dns', 'instanceType', 'rootVolumeGb', 'dataVolumeGb', 'snapshotRetentionCount', 'access', 'secret', 'gitRepo', 'gitRef', 'userDataPath', 'agentcore', 'bedrock', 'imdsHopLimit', 'tags', '$comment']);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      problems.push(`unknown key "${key}"`);
    }
  }

  const config = {
    env: env ?? '',
    namePrefix,
    account: account ?? '',
    region: region ?? '',
    availabilityZone: az ?? `${region ?? ''}a`,
    hostname: hostname ?? '',
    dns,
    instanceType,
    rootVolumeGb: int('rootVolumeGb', 32, 8, 16384),
    dataVolumeGb: int('dataVolumeGb', 100, 1, 16384),
    snapshotRetentionCount: int('snapshotRetentionCount', 7, 1, 1000),
    access,
    secret,
    gitRepo: str('gitRepo', { pattern: /^(https:\/\/|git@)\S+$/, hint: 'an https:// or git@ URL' }) ?? DEFAULT_GIT_REPO,
    gitRef: str('gitRef', { pattern: /^[\w./-]+$/, hint: 'a branch name' }) ?? 'main',
    userDataPath,
    agentcore: { harnessRole },
    bedrock,
    imdsHopLimit: int('imdsHopLimit', 2, 1, 64),
    tags,
  };

  if (problems.length > 0) {
    throw new ConfigError(source, problems);
  }
  return config;
}

/**
 * Reads and validates a config file. Relative paths resolve from the current working directory.
 * @param configPath - Path to the JSON config file.
 */
export function loadConfig(configPath: string): VocionCdkConfig {
  const abs = path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(abs)) {
    throw new ConfigError(abs, [`config file not found (resolved from ${process.cwd()})`]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    throw new ConfigError(abs, [`not valid JSON: ${(e as Error).message}`]);
  }
  return validateConfig(parsed, abs, path.dirname(abs));
}
