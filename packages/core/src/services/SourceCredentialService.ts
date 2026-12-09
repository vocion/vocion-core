/**
 * SourceCredentialService — the read/write bridge between the encrypted
 * credential vault and a connector's sync.
 *
 * The vault (`libs/crypto/credentialVault`) and the `source_install` /
 * `source_credential` / `source_dek` tables already exist. This service is the
 * missing link: it stores a connector's credentials encrypted-at-rest, and —
 * the part the sync pipeline needs — resolves the decrypted credentials for a
 * source at sync time so the connector can authenticate. Without it,
 * `ctx.credentials` is always empty and every OAuth/token connector refuses.
 *
 * A connector's credentials come from one of two places, and the connector row
 * says which:
 *
 *   - `knowledge_source.api_token_id` set — an API-key connector (Jira,
 *     Strapi, HubSpot, Granola) pointing at a credential the workspace stores
 *     under API credentials. One value, typed once, rotated in one place.
 *
 *     The link is per connector rather than per install, because a workspace
 *     runs several connectors of one kind and they point at different places
 *     when it does — a Strapi against staging and another against production.
 *     Each names its own credential.
 *
 *     One credential, one connector: two connectors may never name the same
 *     one. A credential is issued for the instance or account its connector
 *     talks to, so a second connector naming it is somebody having picked the
 *     wrong row, and revoking it would then take down a connector nobody was
 *     looking at. A partial unique index on `knowledge_source.api_token_id`
 *     is what actually holds the rule.
 *   - otherwise — `source_credential`, where every OAuth grant lives. A grant
 *     is issued to one installation and carries a refresh token, so there is
 *     nothing to share and nothing to point at.
 */

import type { DbTransaction } from '@/libs/DbTransaction';
import type { CredentialPlatformId, CredentialValues } from '@/libs/platforms/registry';
import type { RotatedCredential } from '@/services/ApiTokenService';
import type { ConnectionScope } from '@/services/connect/connectionScope';
import { Buffer } from 'node:buffer';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { buildCredentialVault } from '@/libs/crypto/credentialVault';
import { db } from '@/libs/DB';
import { platformForConnectorSlug } from '@/libs/platforms/registry';
import { apiTokenSchema, knowledgeSourceSchema, sourceCredentialSchema, sourceInstallSchema } from '@/models/Schema';
import { resolveCredentialById, rotatePlatformCredential } from '@/services/ApiTokenService';

/** Decrypted connector credentials (e.g. `{ token, refreshToken, developerToken }`). */
export type RawCredentials = Record<string, unknown>;

/**
 * Encrypt + persist credentials for an install. Returns the new credential id.
 * The plaintext never touches the DB — only the AES-GCM ciphertext + the dek id.
 * @param input
 * @param input.orgId
 * @param input.installId
 * @param input.displayName
 * @param input.raw
 * @param input.userId
 */
export async function storeCredential(input: {
  orgId: string;
  installId: number;
  displayName: string;
  raw: RawCredentials;
  userId?: string | null;
}): Promise<number> {
  const vault = buildCredentialVault();
  const { ciphertext, nonce, authTag, dekId } = await vault.encrypt(
    input.orgId,
    Buffer.from(JSON.stringify(input.raw), 'utf8'),
  );
  const [row] = await db
    .insert(sourceCredentialSchema)
    .values({
      installId: input.installId,
      userId: input.userId ?? null,
      displayName: input.displayName,
      dekId,
      ciphertext,
      nonce,
      authTag,
    })
    .returning({ id: sourceCredentialSchema.id });
  return row!.id;
}

/**
 * Find-or-create the org-scoped `source_install` for a connector slug. Nothing
 * else creates installs (sources are added as `knowledge_source` rows), so
 * without this the credential vault has no anchor and every apikey/OAuth
 * connector refuses at sync time. Returns the install id.
 * @param orgId
 * @param sourceSlug
 * @param userId
 * @param projectId
 */
export async function ensureInstall(
  orgId: string,
  sourceSlug: string,
  userId?: string | null,
  projectId?: string | null,
): Promise<number> {
  const [existing] = await db
    .select({ id: sourceInstallSchema.id })
    .from(sourceInstallSchema)
    .where(and(
      eq(sourceInstallSchema.orgId, orgId),
      eq(sourceInstallSchema.sourceSlug, sourceSlug),
    ))
    .limit(1);
  if (existing) {
    // Re-enable if it was soft-disabled; credentials outlive the toggle.
    await db
      .update(sourceInstallSchema)
      .set({ disabled: 'false' })
      .where(eq(sourceInstallSchema.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(sourceInstallSchema)
    .values({
      orgId,
      projectId: projectId ?? orgId,
      sourceSlug,
      installedBy: userId ?? 'system',
    })
    .returning({ id: sourceInstallSchema.id });
  return row!.id;
}

/**
 * The onboarding entry point: encrypt + persist credentials for a source slug,
 * creating the install if needed. This is what the Sources UI + the creds CLI
 * call — the one path that turns a pasted token into a live, decryptable
 * credential the sync pipeline can use.
 * @param input
 * @param input.orgId
 * @param input.sourceSlug
 * @param input.raw
 * @param input.displayName
 * @param input.userId
 * @param input.projectId
 */
export async function storeCredentialForSource(input: {
  orgId: string;
  sourceSlug: string;
  raw: RawCredentials;
  displayName?: string;
  userId?: string | null;
  projectId?: string | null;
}): Promise<{ installId: number; credentialId: number }> {
  const installId = await ensureInstall(input.orgId, input.sourceSlug, input.userId, input.projectId);
  const credentialId = await storeCredential({
    orgId: input.orgId,
    installId,
    displayName: input.displayName ?? `${input.sourceSlug} credential`,
    raw: input.raw,
    userId: input.userId,
  });
  await announceConnected(input.orgId, {
    connector: input.sourceSlug,
    installId,
    credentialId,
    connectedBy: input.userId ?? 'system',
    connectedAt: new Date().toISOString(),
  });
  return { installId, credentialId };
}

/**
 * Tell the workspace a connector was connected (`source.connected`), so a
 * plugin automation can carry setup on from here. Best-effort and after the
 * write: the credential is stored whether or not anyone hears about it, and
 * a failure to announce is logged, never thrown into the connect flow.
 * @param orgId - Tenant.
 * @param payload - The event payload.
 */
async function announceConnected(orgId: string, payload: import('@/services/EventService').SourceConnectedPayload): Promise<void> {
  try {
    // Through the bridge: this service is imported widely, and the bus would
    // bring every workflow, agent and connector with it (`libs/eventBridge.ts`).
    const [{ emitEventDetached }, { SOURCE_CONNECTED }] = await Promise.all([import('@/libs/eventBridge'), import('@/services/eventNames')]);
    await emitEventDetached({
      orgId,
      type: SOURCE_CONNECTED,
      payload,
      dedupeKey: `source-connected:${payload.credentialId}`,
      invokedBy: 'source-connect',
      // The connect callback is a request, and a subscribed mission check is
      // an agent pass: `auto` answers the redirect first and runs the pass
      // after the response; the CLI and the deploy seed run it inline.
      dispatchMode: 'auto',
    });
  } catch (err) {
    console.error('[source-credential] stored, but source.connected could not be dispatched', {
      orgId,
      connector: payload.connector,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Replace the values of an install's live per-install credential, in place,
 * but only if it still holds the refresh token the caller refreshed from.
 *
 * For grants whose vendor ROTATES the refresh token on every refresh
 * (Atlassian): the connector that refreshed mid-sync holds a new refresh
 * token the stored row does not, and the next refresh would fail with the
 * old one. Writing a new row instead would leave one dead row per refresh
 * behind, so the newest live `source_credential` of the connector's install
 * is re-encrypted with the new bag; id, display name and owner stay as they
 * were.
 *
 * The compare-and-swap is what makes this safe when the row is shared. Every
 * source of one connector in an org shares one install, so two Jira sources
 * syncing at once both start from the same refresh token; without the check
 * the second persist would overwrite the first's rotated token with a second
 * one Atlassian minted from an already-retired parent. The same check covers
 * a person reconnecting mid-sync: the fresh consent they stored must not be
 * overwritten by the running sync's older lineage. A mismatch writes nothing
 * and returns `false`; the caller re-reads and carries on with whatever won.
 *
 * Also `false`, with nothing written, when the install or a live row does not
 * exist — the credential the sync used may have come from the workspace
 * `api_token` path instead, which this does not touch.
 * @param input - Which connector, the new bag, and the token it was refreshed from.
 * @param input.orgId - The org that owns the install.
 * @param input.connectorSlug - Connector slug the install is keyed by, e.g. `jira`.
 * @param input.raw - The complete new credential bag.
 * @param input.expectedRefreshToken - The stored bag's `refreshToken` when the caller read it; the write happens only if it is unchanged.
 */
export async function updateCredentialValuesForConnector(input: {
  orgId: string;
  connectorSlug: string;
  raw: RawCredentials;
  expectedRefreshToken: string;
}): Promise<boolean> {
  const [install] = await db
    .select({ id: sourceInstallSchema.id })
    .from(sourceInstallSchema)
    .where(and(
      eq(sourceInstallSchema.orgId, input.orgId),
      eq(sourceInstallSchema.sourceSlug, input.connectorSlug),
      eq(sourceInstallSchema.disabled, 'false'),
    ))
    .limit(1);
  if (!install) {
    return false;
  }
  const [credential] = await db
    .select()
    .from(sourceCredentialSchema)
    .where(and(
      eq(sourceCredentialSchema.installId, install.id),
      isNull(sourceCredentialSchema.revokedAt),
    ))
    .orderBy(desc(sourceCredentialSchema.createdAt))
    .limit(1);
  if (!credential) {
    return false;
  }
  const vault = buildCredentialVault();
  const stored = JSON.parse(
    (await vault.decrypt(input.orgId, credential.ciphertext, credential.nonce, credential.authTag, credential.dekId)).toString('utf8'),
  ) as RawCredentials;
  if (stored.refreshToken !== input.expectedRefreshToken) {
    return false;
  }
  const { ciphertext, nonce, authTag, dekId } = await vault.encrypt(
    input.orgId,
    Buffer.from(JSON.stringify(input.raw), 'utf8'),
  );
  // The JS compare above is the cheap first check; this is the one that
  // holds. Two callers can both read the same row and both pass the compare,
  // so the write itself insists the ciphertext is still the one that was
  // read. A concurrent rotation changes it, the update matches no row, and
  // the loser learns so from the empty return.
  const written = await db
    .update(sourceCredentialSchema)
    .set({ ciphertext, nonce, authTag, dekId, lastRefreshedAt: new Date() })
    .where(and(
      eq(sourceCredentialSchema.id, credential.id),
      eq(sourceCredentialSchema.ciphertext, credential.ciphertext),
    ))
    .returning({ id: sourceCredentialSchema.id });
  return written.length === 1;
}

/** Why a credential an install points at cannot be used. */
export type BrokenCredentialReason = 'revoked' | 'expired' | 'missing';

/**
 * The credential an install points at exists as a reference but cannot be used.
 *
 * A distinct type because this is the failure the whole "point at a stored
 * credential" design exists to make legible. Someone revoked a key in one
 * place and three connectors stopped working; the connector has to be able to
 * say so, rather than reporting whatever 401 the vendor happened to return.
 */
export class ConnectorCredentialError extends Error {
  readonly reason: BrokenCredentialReason;

  constructor(reason: BrokenCredentialReason, message: string) {
    super(message);
    this.name = 'ConnectorCredentialError';
    this.reason = reason;
  }
}

/**
 * Sentence to show for a broken credential, written for whoever has to fix it.
 * @param reason - Why the credential cannot be used.
 * @param platformLabel - The platform it belongs to, e.g. `Strapi`.
 */
function brokenCredentialMessage(reason: BrokenCredentialReason, platformLabel: string): string {
  if (reason === 'revoked') {
    return `The ${platformLabel} credential this connector uses was revoked. Point it at a live credential, or store a new one.`;
  }
  if (reason === 'expired') {
    return `The ${platformLabel} credential this connector uses has expired. Rotate it, or point the connector at a live credential.`;
  }
  return `The ${platformLabel} credential this connector uses no longer exists. Point it at a live credential, or store a new one.`;
}

/**
 * A credential another connector already uses.
 *
 * Its own type because the route shows this message to whoever picked it, and
 * "that credential is already in use" is the whole explanation — unlike a
 * constraint violation, which says the same thing in words nobody can act on.
 */
export class CredentialInUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialInUseError';
  }
}

/**
 * Point one connector at a credential the workspace already holds.
 *
 * This is the "pick a stored credential" half of connector setup — the half
 * that means a Jira key already saved under API credentials does not have to be
 * pasted a second time.
 *
 * Scoped to the single connector named by `sourceId`, so a workspace running a
 * staging Strapi and a production one can point each at its own credential.
 *
 * Refuses a credential belonging to a different platform. A HubSpot token
 * cannot authenticate Jira, and a mismatch here would surface as an
 * unexplainable 401 at the next sync instead of an error at the moment someone
 * chose the wrong thing.
 *
 * Refuses a credential another connector already uses, too. A key is issued
 * for the one instance or account its connector talks to, so a second
 * connector naming it is a mis-pick — and revoking it later would take down a
 * connector nobody was looking at.
 * @param input - The connector and the credential to link.
 * @param input.orgId - The org both belong to.
 * @param input.sourceId - The `knowledge_source` row to point at the credential.
 * @param input.connectorSlug - Which connector that row runs, e.g. `strapi`.
 * @param input.apiTokenId - The stored credential row to point at.
 * @param input.tx - The caller's transaction, when it has one.
 */
export async function linkSourceToStoredCredential(input: {
  orgId: string;
  sourceId: number;
  connectorSlug: string;
  apiTokenId: string;
  /** The caller's transaction, when the link must land or fail with other writes. */
  tx?: DbTransaction;
}): Promise<void> {
  if (input.tx) {
    return linkWithin(input.tx, input);
  }
  return db.transaction(tx => linkWithin(tx, input));
}

/**
 * Edit a stored credential and point a connector at it, both or neither.
 *
 * A source's credential dialog does this when an admin changes fields of the
 * credential they picked. The edit and the link share one transaction, so a
 * link that fails (the credential revoked a moment ago, or another connector
 * claiming it at the same instant) rolls the edit back: the stored values stay
 * as they were, and the refusal the caller reports is true. Editing first and
 * linking separately would leave the new values saved behind an error saying
 * nothing was.
 *
 * Everything else is {@link rotatePlatformCredential}'s: only the fields sent
 * change, an empty one clears, the merged document is validated, a credential
 * of another platform than `expectedPlatform` is refused before it is read, and
 * a concurrent edit is merged rather than lost.
 * @param input - The edit and the connector to link.
 * @param input.orgId - The org both belong to.
 * @param input.sourceId - The `knowledge_source` row to point at the credential.
 * @param input.connectorSlug - Which connector that row runs, e.g. `zendesk`.
 * @param input.apiTokenId - The stored credential row to edit and link.
 * @param input.values - The fields to change. Left out keeps, empty clears.
 * @param input.expectedPlatform - The platform the credential must be: the
 * connector's own.
 */
export async function editCredentialAndLinkSource(input: {
  orgId: string;
  sourceId: number;
  connectorSlug: string;
  apiTokenId: string;
  values: CredentialValues;
  expectedPlatform: CredentialPlatformId;
}): Promise<RotatedCredential> {
  return rotatePlatformCredential({
    orgId: input.orgId,
    tokenId: input.apiTokenId,
    values: input.values,
    expectedPlatform: input.expectedPlatform,
    alsoInTransaction: tx => linkWithin(tx, input),
  });
}

/**
 * The work of {@link linkSourceToStoredCredential}, inside one transaction.
 * @param conn - The transaction to read and write in.
 * @param input - The connector and the credential to link.
 * @param input.orgId - The org both belong to.
 * @param input.sourceId - The `knowledge_source` row to point at the credential.
 * @param input.connectorSlug - Which connector that row runs.
 * @param input.apiTokenId - The stored credential row to point at.
 */
async function linkWithin(
  conn: DbTransaction,
  input: { orgId: string; sourceId: number; connectorSlug: string; apiTokenId: string },
): Promise<void> {
  const platform = platformForConnectorSlug(input.connectorSlug);
  if (!platform) {
    throw new Error(`${input.connectorSlug} does not authenticate with a stored API credential`);
  }

  const [credential] = await conn
    .select({ platform: apiTokenSchema.platform })
    .from(apiTokenSchema)
    .where(and(
      eq(apiTokenSchema.orgId, input.orgId),
      eq(apiTokenSchema.id, input.apiTokenId),
      isNull(apiTokenSchema.revokedAt),
    ))
    .limit(1);
  if (!credential) {
    throw new ConnectorCredentialError('missing', 'That credential does not exist, or has been revoked.');
  }
  if (credential.platform !== platform.id) {
    throw new Error(
      `that credential belongs to ${credential.platform}, not ${platform.id}`,
    );
  }

  // A credential issued for one place may only be held by one source; a
  // shareable one — a Slack bot token, a Google refresh token — is meant to be
  // held by several. The answer is written onto the row as well as checked
  // here, because `knowledge_source_api_token_exclusive_idx` is what actually
  // enforces it and a partial index cannot read a platform descriptor.
  const exclusive = !platform.credentialsShareable;
  if (exclusive) {
    // Checked before writing so the refusal can name the source holding it.
    // The index is still the rule: two people picking the same credential at
    // once both pass this check, and one of the two writes then fails, which
    // the catch below turns into the same message.
    const heldBy = await connectorHoldingCredential(input.orgId, input.apiTokenId, input.sourceId, conn);
    if (heldBy !== null) {
      throw new CredentialInUseError(credentialInUseMessage(heldBy));
    }
  }

  let linked: { id: number }[];
  try {
    linked = await conn
      .update(knowledgeSourceSchema)
      .set({ apiTokenId: input.apiTokenId, apiTokenExclusive: exclusive })
      .where(and(
        eq(knowledgeSourceSchema.orgId, input.orgId),
        eq(knowledgeSourceSchema.id, input.sourceId),
      ))
      .returning({ id: knowledgeSourceSchema.id });
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
    // Two people picked the same exclusive credential at the same time. The
    // index refused the second write, which is the rule doing its job.
    console.error('[linkSourceToStoredCredential] a concurrent link claimed the credential first', {
      sourceId: input.sourceId,
      connectorSlug: input.connectorSlug,
      message: error instanceof Error ? error.message : String(error),
    });
    throw new CredentialInUseError(
      'Another connector just claimed that credential. Store a separate one for this connector.',
    );
  }
  if (linked.length === 0) {
    throw new Error(`connector ${input.sourceId} not found for org ${input.orgId}`);
  }
}

/**
 * The connector already using a credential, or null when none is — so a caller
 * can refuse before it changes anything.
 *
 * Rotation needs this. Rotating first and linking afterwards would let somebody
 * replace the value of a credential another connector depends on, and only
 * then be told they could not have it.
 * @param orgId - The org that owns both.
 * @param apiTokenId - The credential to ask about.
 * @param exceptSourceId - A connector that does not count, normally the one asking.
 * @param conn - Where to read: the caller's transaction, or the pool.
 */
export async function connectorHoldingCredential(
  orgId: string,
  apiTokenId: string,
  exceptSourceId?: number,
  conn: DbTransaction | typeof db = db,
): Promise<string | null> {
  const [holder] = await conn
    .select({ id: knowledgeSourceSchema.id, slug: knowledgeSourceSchema.slug })
    .from(knowledgeSourceSchema)
    .where(and(
      eq(knowledgeSourceSchema.orgId, orgId),
      eq(knowledgeSourceSchema.apiTokenId, apiTokenId),
    ))
    .limit(1);
  if (!holder || holder.id === exceptSourceId) {
    return null;
  }
  return holder.slug;
}

/**
 * What to tell somebody who picked a credential another connector holds.
 * @param connectorSlug - The connector already using it.
 */
export function credentialInUseMessage(connectorSlug: string): string {
  return `The ${connectorSlug} connector already uses that credential. Store a separate one for this connector.`;
}

/**
 * Whether a database error is a unique-constraint violation.
 *
 * Postgres says so with SQLSTATE 23505. Drizzle wraps the driver's error in one
 * of its own carrying the failed query, so the code sits on `cause` — checked
 * on both, because the wrapping is drizzle's business and not something to
 * depend on.
 * @param error - Whatever the query threw.
 */
export function isUniqueViolation(error: unknown): boolean {
  return sqlStateOf(error) === '23505' || sqlStateOf((error as { cause?: unknown })?.cause) === '23505';
}

/**
 * The SQLSTATE a database error carries, or undefined for anything else.
 * @param error - A candidate error object.
 */
function sqlStateOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

/**
 * The stored credentials this org's connectors already use, so setup can offer
 * only the ones still free.
 *
 * Offering a credential another connector holds would put a choice in front of
 * somebody that the link then refuses — worse than not offering it at all.
 * @param orgId - The org whose connectors to read.
 * @param exceptSourceId - A connector to leave out, so its own credential still shows as its current pick.
 */
export async function credentialIdsInUse(
  orgId: string,
  exceptSourceId?: number,
): Promise<string[]> {
  const rows = await db
    .select({ sourceId: knowledgeSourceSchema.id, apiTokenId: knowledgeSourceSchema.apiTokenId })
    .from(knowledgeSourceSchema)
    .where(and(
      eq(knowledgeSourceSchema.orgId, orgId),
      isNotNull(knowledgeSourceSchema.apiTokenId),
    ));
  const inUse: string[] = [];
  for (const row of rows) {
    if (row.apiTokenId !== null && row.sourceId !== exceptSourceId) {
      inUse.push(row.apiTokenId);
    }
  }
  return inUse;
}

/**
 * The stored credential one connector points at, or null when it points at
 * none — an OAuth connector, one needing no auth, or an API-key connector
 * nobody has connected yet.
 * @param orgId - The org that owns the connector.
 * @param sourceId - The `knowledge_source` row to read.
 */
export async function storedCredentialIdForSource(
  orgId: string,
  sourceId: number,
): Promise<string | null> {
  const [source] = await db
    .select({ apiTokenId: knowledgeSourceSchema.apiTokenId })
    .from(knowledgeSourceSchema)
    .where(and(
      eq(knowledgeSourceSchema.orgId, orgId),
      eq(knowledgeSourceSchema.id, sourceId),
    ))
    .limit(1);
  return source?.apiTokenId ?? null;
}

/**
 * Whether a connector has a live credential, when it was set, and — when it
 * has one that cannot be used — why not.
 *
 * `broken` is the case worth naming. A connector pointing at a credential
 * somebody revoked is not the same as one nobody has connected yet: one needs
 * a key, the other needs the key it already names put back in service, and
 * offering "Connect" for the second hides what actually happened.
 */
export type CredentialStatus = {
  connected: boolean;
  updatedAt: string | null;
  broken: BrokenCredentialReason | null;
};

/**
 * Connection status for one org, in the two shapes the connectors page needs.
 *
 * Two maps rather than one, because the two kinds of credential are not
 * addressed the same way. An OAuth grant belongs to the org's single install of
 * a connector, so its status is the same for every connector row of that kind.
 * A stored API credential is named by one connector row, so two Strapi
 * connectors can be connected, revoked or untouched independently and only a
 * per-row answer can say so.
 */
export type OrgCredentialStatus = {
  /** Keyed by connector slug — OAuth grants, and anything still on its own copy. */
  byConnectorSlug: Record<string, CredentialStatus>;
  /** Keyed by `knowledge_source.id` — connectors naming a stored credential. */
  bySourceId: Record<number, CredentialStatus>;
};

/**
 * Connection status for an org's connectors — drives the "Connected / Needs
 * credentials" badge in the connectors UI without decrypting anything.
 *
 * A connector row naming a stored API credential is answered from that
 * credential's own row: live, revoked, or expired. Everything else is answered
 * from `source_credential` against the install, as before.
 * @param orgId - The org to report on.
 */
export async function credentialStatusForOrg(orgId: string): Promise<OrgCredentialStatus> {
  const byConnectorSlug: Record<string, CredentialStatus> = {};
  const bySourceId: Record<number, CredentialStatus> = {};

  const installs = await db
    .select({
      slug: sourceInstallSchema.sourceSlug,
      createdAt: sourceCredentialSchema.createdAt,
      revokedAt: sourceCredentialSchema.revokedAt,
    })
    .from(sourceInstallSchema)
    .leftJoin(sourceCredentialSchema, eq(sourceCredentialSchema.installId, sourceInstallSchema.id))
    .where(eq(sourceInstallSchema.orgId, orgId));

  for (const install of installs) {
    const live = !!install.createdAt && !install.revokedAt;
    const previous = byConnectorSlug[install.slug];
    // One install can have several credential rows over its life. A live one
    // wins over a revoked one, so a reconnected connector reads as connected.
    if (!previous || (live && !previous.connected)) {
      byConnectorSlug[install.slug] = {
        connected: live,
        updatedAt: install.createdAt ? new Date(install.createdAt).toISOString() : null,
        broken: null,
      };
    }
  }

  const linked = await db
    .select({
      sourceId: knowledgeSourceSchema.id,
      updatedAt: knowledgeSourceSchema.updatedAt,
      credentialId: apiTokenSchema.id,
      revokedAt: apiTokenSchema.revokedAt,
      expiresAt: apiTokenSchema.expiresAt,
    })
    .from(knowledgeSourceSchema)
    .leftJoin(apiTokenSchema, eq(apiTokenSchema.id, knowledgeSourceSchema.apiTokenId))
    .where(and(
      eq(knowledgeSourceSchema.orgId, orgId),
      isNotNull(knowledgeSourceSchema.apiTokenId),
    ));

  for (const source of linked) {
    bySourceId[source.sourceId] = {
      connected: !!source.credentialId && !source.revokedAt && !isPast(source.expiresAt),
      updatedAt: source.updatedAt ? new Date(source.updatedAt).toISOString() : null,
      broken: brokenReasonFor(source),
    };
  }

  return { byConnectorSlug, bySourceId };
}

/**
 * Whether a moment has already passed. A null date never expires.
 * @param at - The moment to test, or null.
 */
function isPast(at: Date | null): boolean {
  return at !== null && at.getTime() <= Date.now();
}

/**
 * Why the credential a connector names cannot be used, or null when it can.
 * @param row - The connector row joined to the credential it points at.
 * @param row.credentialId - Credential row id, or null when the join found none.
 * @param row.revokedAt - When the credential was revoked, if it was.
 * @param row.expiresAt - When the credential expires, if it does.
 */
function brokenReasonFor(row: {
  credentialId: string | null;
  revokedAt: Date | null;
  expiresAt: Date | null;
}): BrokenCredentialReason | null {
  if (!row.credentialId) {
    return 'missing';
  }
  if (row.revokedAt) {
    return 'revoked';
  }
  if (isPast(row.expiresAt)) {
    return 'expired';
  }
  return null;
}

/**
 * The decrypted credentials one connector authenticates with, or `undefined`
 * when it has none to authenticate with (e.g. the `web` connector, which needs
 * none).
 *
 * `apiTokenId` is the connector row's link to a stored workspace credential.
 * When it is set that credential is the answer, and the copy `source_credential`
 * may still hold from before the two were joined up is not read at all. When it
 * is null the install's most recent non-revoked `source_credential` row is
 * decrypted instead, which is where every OAuth grant lives.
 * @param input - Which connector to resolve for.
 * @param input.orgId - The org that owns it.
 * @param input.connectorSlug - Connector slug, e.g. `strapi` — names the install.
 * @param input.apiTokenId - The stored credential this connector names, or null.
 */
export async function getCredentialsForConnector(input: {
  orgId: string;
  connectorSlug: string;
  apiTokenId: string | null;
}): Promise<RawCredentials | undefined> {
  if (input.apiTokenId) {
    const platformLabel = platformForConnectorSlug(input.connectorSlug)?.label ?? input.connectorSlug;
    const resolved = await resolveCredentialById(input.orgId, input.apiTokenId);
    if (resolved.status === 'ok') {
      return resolved.values;
    }
    // Every remaining case is a reference to something unusable. Thrown rather
    // than returned as "no credentials", because the connector would then fail
    // with the vendor's own 401 and nothing would say that a key was revoked.
    const reason: BrokenCredentialReason = resolved.status === 'revoked' || resolved.status === 'expired'
      ? resolved.status
      : 'missing';
    throw new ConnectorCredentialError(reason, brokenCredentialMessage(reason, platformLabel));
  }

  const [install] = await db
    .select({ id: sourceInstallSchema.id })
    .from(sourceInstallSchema)
    .where(and(
      eq(sourceInstallSchema.orgId, input.orgId),
      eq(sourceInstallSchema.sourceSlug, input.connectorSlug),
      eq(sourceInstallSchema.disabled, 'false'),
    ))
    .limit(1);
  if (!install) {
    return undefined;
  }

  const [credential] = await db
    .select()
    .from(sourceCredentialSchema)
    .where(and(
      eq(sourceCredentialSchema.installId, install.id),
      isNull(sourceCredentialSchema.revokedAt),
    ))
    .orderBy(desc(sourceCredentialSchema.createdAt))
    .limit(1);
  if (!credential) {
    return undefined;
  }

  const vault = buildCredentialVault();
  const plaintext = await vault.decrypt(
    input.orgId,
    credential.ciphertext,
    credential.nonce,
    credential.authTag,
    credential.dekId,
  );
  return JSON.parse(plaintext.toString('utf8')) as RawCredentials;
}

/**
 * The `api_token` row a connector slug resolves to, or null when it resolves to
 * the per-install `source_credential` instead.
 *
 * The row named by the slug wins; failing that, the oldest row running the
 * connector that has a credential. Split out of `getCredentialsForSource` so a
 * caller that goes on to WRITE (the Jira refresh) can write to the very row it
 * read from, rather than re-deriving the answer a second way.
 * @param orgId - The org that owns the connector.
 * @param sourceSlug - A connector row's slug, or the slug of the connector it runs.
 * @param scope - The work's scope (`connectionScope.ts`), the current work's when omitted; `'any'` for a caller serving no work.
 */
export async function resolveApiTokenIdForSource(orgId: string, sourceSlug: string, scope?: Partial<ConnectionScope> | 'any'): Promise<string | null> {
  // For work, only the connections it may use (`connectionScope.ts`); 'any'
  // is for a caller that serves no work (a settings page reading a grant).
  const { inScope, scopeOf, ConnectionOutOfScopeError, projectTitles } = await import('@/services/connect/connectionScope');
  const s = scope === 'any' ? null : scopeOf(scope);
  const [namedRow] = await db
    .select({ apiTokenId: knowledgeSourceSchema.apiTokenId, dataRoomId: knowledgeSourceSchema.dataRoomId })
    .from(knowledgeSourceSchema)
    .where(and(
      eq(knowledgeSourceSchema.orgId, orgId),
      eq(knowledgeSourceSchema.slug, sourceSlug),
    ))
    .limit(1);
  if (namedRow && s && !inScope(namedRow, s)) {
    // Named outright, and another project's: said by name, never a quiet
    // fall-through to some other credential nobody chose.
    const title = (await projectTitles(orgId, [namedRow.dataRoomId!])).get(namedRow.dataRoomId!) ?? `#${namedRow.dataRoomId}`;
    throw new ConnectionOutOfScopeError(platformForConnectorSlug(sourceSlug)?.label ?? sourceSlug, title);
  }

  let apiTokenId = namedRow?.apiTokenId ?? null;
  if (apiTokenId === null) {
    const running = await db
      .select({ apiTokenId: knowledgeSourceSchema.apiTokenId, dataRoomId: knowledgeSourceSchema.dataRoomId })
      .from(knowledgeSourceSchema)
      .where(and(
        eq(knowledgeSourceSchema.orgId, orgId),
        isNotNull(knowledgeSourceSchema.apiTokenId),
        eq(sql`${knowledgeSourceSchema.configJson} ->> '_connector'`, sourceSlug),
      ))
      .orderBy(knowledgeSourceSchema.id);
    apiTokenId = running.find(r => !s || inScope(r, s))?.apiTokenId ?? null;
  }

  return apiTokenId;
}

/**
 * The decrypted credentials for a connector named by slug, for callers holding
 * a slug and nothing else — the agent tools and the action runner.
 *
 * The slug arrives in two shapes, and both have to work:
 *
 *   - a connector row's own slug (`strapi-staging`), which the agent tools
 *     pass straight off the row they just read;
 *   - a connector slug (`hubspot`), which an action declares once in its
 *     definition and which may name no row of that name at all.
 *
 * So a row is looked for by slug first, then by the connector it runs. Without
 * the second lookup an action would fall through to the copy in
 * `source_credential` that the backfill deliberately leaves behind — the old
 * key, while every sync used the rotated one.
 *
 * When several rows run that connector and hold credentials, the oldest wins.
 * It is arbitrary between equals, but it is stable, and an action naming a
 * connector rather than a connector row has not said which it meant. A caller
 * that has the row should pass its `apiTokenId` to
 * `getCredentialsForConnector` instead and skip the guessing.
 * @param orgId - The org that owns the connector.
 * @param sourceSlug - A connector row's slug, or the slug of the connector it runs.
 * @param scope - The work's scope (`connectionScope.ts`), the current work's when omitted; `'any'` for a caller serving no work.
 */
export async function getCredentialsForSource(
  orgId: string,
  sourceSlug: string,
  scope?: Partial<ConnectionScope> | 'any',
): Promise<RawCredentials | undefined> {
  const apiTokenId = await resolveApiTokenIdForSource(orgId, sourceSlug, scope);
  return getCredentialsForConnector({
    orgId,
    connectorSlug: sourceSlug,
    apiTokenId,
  });
}
