/**
 * GET  /rpc/sources/[id]/credentials — what the connector's credential form
 *      needs to open.
 *
 *      Returns `{ credentials, available, linkedCredentialId, platform }`:
 *      the values currently in use (admin-only, and the ONLY place plaintext
 *      leaves the vault for the browser — an Edit form that cannot show the
 *      token it is about to keep reads as if it deleted it), plus, for an
 *      API-key connector, the credentials the workspace already holds for that
 *      platform so setup can offer them instead of asking for the key again.
 *
 * POST /rpc/sources/[id]/credentials — connect the connector to a credential.
 *
 *      Body is one of:
 *        `{ apiTokenId }` — point the install at a credential the workspace
 *          already holds. Nothing is pasted and nothing is duplicated.
 *        `{ apiTokenId, credentials: { ... } }` — edit that credential,
 *          keeping its id. Only the fields sent change: a value replaces the
 *          stored one, an empty string clears it (refused for a required
 *          field), and a field left out keeps what is stored. The credential
 *          must be this connector's platform. The edit and pointing this
 *          install at the credential land together or not at all. This is
 *          rotation too: every install pointing at it picks the new value up
 *          with no edit of its own.
 *        `{ credentials: { ... }, credentialName? }` — supply the values. For
 *          an API-key connector these are stored as a new workspace
 *          credential, so they show up under API credentials and the next
 *          connector can reuse them; for every other connector they are
 *          stored against the install as before.
 *
 *      Connector-specific keys: most read a single `token`; Jira takes an
 *      `email` alongside its `apiToken`; Strapi takes the instance `baseUrl`
 *      with its token; googleAds adds a `developerToken`; zoom takes a full
 *      Server-to-Server OAuth set ({ accountId, clientId, clientSecret }) and
 *      no token at all. At least one non-empty value is required. The
 *      plaintext is AES-GCM encrypted at rest; only ciphertext + dek id hit
 *      the DB. Admin-only.
 */

import { clerkAuth as auth } from '@/libs/Auth';
import { connectOptionFor } from '@/libs/connect/registry';
import { VaultDecryptionError } from '@/libs/crypto/credentialVault';
import { editedFieldNames } from '@/libs/platforms/credentialEdit';
import { CredentialValidationError, platformForConnectorSlug } from '@/libs/platforms/registry';
import { listPlatformCredentials, storePlatformKey } from '@/services/ApiTokenService';
import {
  ConnectorCredentialError,
  connectorHoldingCredential,
  credentialIdsInUse,
  CredentialInUseError,
  credentialInUseMessage,
  editCredentialAndLinkSource,
  getCredentialsForConnector,
  linkSourceToStoredCredential,
  storeCredentialForSource,
  storedCredentialIdForSource,
} from '@/services/SourceCredentialService';
import { getSourceById } from '@/services/SourceSyncService';

/**
 * The string values of a posted `credentials` object, trimmed, keyed by field
 * name. Anything that is not a string is dropped; an empty string is kept.
 * @param credentials - The body's `credentials`, whatever shape it arrived in.
 */
function trimmedStringValues(credentials: Record<string, unknown> | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(credentials ?? {})) {
    if (typeof value === 'string') {
      values[key] = value.trim();
    }
  }
  return values;
}

/**
 * The same values without the empty ones, for a credential stored new, which
 * has nothing to clear.
 * @param values - Trimmed values keyed by field name.
 */
function withoutEmptyValues(values: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== '') {
      kept[key] = value;
    }
  }
  return kept;
}

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string; locale: string }> },
) {
  const { orgId, role } = await auth();
  if (!orgId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // Same gate as writing one: an operator who can replace the token is the only
  // one who has any reason to read it.
  if (role !== 'admin') {
    return Response.json({ error: 'Only admins can read source credentials' }, { status: 403 });
  }
  const { id } = await ctx.params;
  const sourceId = Number.parseInt(id, 10);
  if (!Number.isInteger(sourceId)) {
    return Response.json({ error: 'Bad source id' }, { status: 400 });
  }
  const source = await getSourceById(orgId, sourceId);
  if (!source) {
    return Response.json({ error: 'Source not found' }, { status: 404 });
  }
  const connectorSlug = (source.config?._connector as string | undefined) ?? source.slug;
  const platform = platformForConnectorSlug(connectorSlug);
  // Metadata only — name and masked hint, nothing decrypted. This is what lets
  // setup offer a key the workspace already typed instead of asking again.
  const storedForPlatform = platform ? await listPlatformCredentials(orgId, platform.id) : [];
  const linkedCredentialId = await storedCredentialIdForSource(orgId, sourceId);
  // A credential issued for one place belongs to one connector, so one another
  // source already holds is left out rather than offered and then refused —
  // this source's own is kept, since it is the current pick. A shareable
  // credential is the opposite case: one Slack bot token is meant to serve
  // every channel the workspace syncs, so nothing is filtered out.
  const shareable = platform?.credentialsShareable === true;
  const takenElsewhere = shareable ? new Set<string>() : new Set(await credentialIdsInUse(orgId, sourceId));
  const available = storedForPlatform.filter(credential => !takenElsewhere.has(credential.id));
  // The form's fields come from the platform descriptor rather than a copy kept
  // in the page, so Strapi's instance URL and Jira's email arrive without the
  // browser needing to know either connector exists. RegExp does not survive
  // the wire, so the form gets the human hint and the server stays the only
  // place a shape is enforced.
  const fields = (platform?.fields ?? []).map(field => ({
    name: field.name,
    label: field.label,
    shapeHint: field.shapeHint,
    secret: field.secret,
    // Sent so the form does not demand a value the credential is complete
    // without — the Ads developer token on a Google credential a Gmail source
    // is connecting.
    optional: field.optional === true,
    // The sentence under the field's label, for the edit form, which shows
    // the same help as the API credentials screen's.
    help: field.help ?? null,
  }));
  try {
    const credentials = await getCredentialsForConnector({ orgId, connectorSlug, apiTokenId: linkedCredentialId });
    return Response.json({
      credentials: credentials ?? null,
      available,
      linkedCredentialId,
      platform: platform?.id ?? null,
      platformLabel: platform?.label ?? null,
      helpText: platform?.helpText ?? null,
      fields,
      // Whether this connector can be authorized at the vendor with a click
      // instead of a pasted key, and if the server is missing what that
      // needs, the env var names — never their values.
      connect: await connectOptionFor(orgId, connectorSlug),
    });
  } catch (err) {
    // Two different failures land here. A credential the install points at but
    // cannot use is reported with its own reason so the form can say which key
    // to fix; anything else is the vault-key case, whose message already says
    // what to do about it. Either way, reporting beats pretending there is no
    // credential, which would have the form silently offer to keep something
    // unusable.
    if (err instanceof ConnectorCredentialError) {
      return Response.json({
        credentials: null,
        available,
        linkedCredentialId,
        platform: platform?.id ?? null,
        platformLabel: platform?.label ?? null,
        helpText: platform?.helpText ?? null,
        fields,
        credentialBroken: err.reason,
        error: err.message,
      });
    }
    // Only `VaultDecryptionError` reaches the screen — its contract is that
    // the message names a cause and a fix and holds no secret. A raw one can
    // carry a constraint detail or a connection string. Log either way: the
    // operator who can act on this reads the server log, not the browser.
    const isSafeToShow = err instanceof VaultDecryptionError;
    console.error('[rpc/sources/credentials] could not read credentials for connector', {
      connectorSlug,
      message: err instanceof Error ? err.message : String(err),
      // The vault keeps Node's own wording out of the message it hands the
      // dashboard. The log is where that half belongs.
      cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
    });
    return Response.json(
      { error: isSafeToShow ? err.message : 'Could not read the stored credential.' },
      { status: 500 },
    );
  }
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string; locale: string }> },
) {
  const { orgId, userId, role } = await auth();
  if (!orgId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (role !== 'admin') {
    return Response.json({ error: 'Only admins can set source credentials' }, { status: 403 });
  }

  const { id } = await ctx.params;
  const sourceId = Number.parseInt(id, 10);
  if (!Number.isInteger(sourceId)) {
    return Response.json({ error: 'Bad source id' }, { status: 400 });
  }

  let body: {
    credentials?: Record<string, unknown>;
    displayName?: string;
    /** Point the install at a credential the workspace already holds. */
    apiTokenId?: string;
    /** Name for a credential stored from values pasted here. */
    credentialName?: string;
  };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  // Every string value as sent, trimmed, empty ones included: on an edit an
  // empty value means the admin emptied that field, which clears it.
  const sent = trimmedStringValues(body.credentials);
  // A new credential has nothing stored to clear, so its empty values go.
  const raw = withoutEmptyValues(sent);
  const pickedCredentialId = typeof body.apiTokenId === 'string' ? body.apiTokenId.trim() : '';
  if (pickedCredentialId === '' && Object.keys(raw).length === 0) {
    return Response.json(
      { error: 'Pick a stored credential, or supply at least one credential value' },
      { status: 400 },
    );
  }

  const source = await getSourceById(orgId, sourceId);
  if (!source) {
    return Response.json({ error: 'Source not found' }, { status: 404 });
  }
  const connectorSlug = (source.config?._connector as string | undefined) ?? source.slug;
  const platform = platformForConnectorSlug(connectorSlug);

  // A named credential plus values is an edit. The row id has to survive,
  // because every install pointing at it resolves through that id — replacing
  // the row instead would leave them all on the old key. The dialog sends only
  // the fields that changed: the service keeps every field not sent, and
  // clears a field sent empty.
  if (pickedCredentialId !== '' && Object.keys(sent).length > 0) {
    if (!platform) {
      // A connector with no credential platform has no fields, so there is
      // nothing an edit could name. Refused before anything is read.
      return Response.json(
        { error: 'This connector does not use a stored credential, so there is nothing to edit.' },
        { status: 400 },
      );
    }
    // Asked before anything is written. Rotating first and linking afterwards
    // would replace the value of a credential another connector depends on,
    // and only then refuse to hand it over — leaving that connector on a key
    // nobody chose for it.
    //
    // A shareable credential is exempt: several sources holding one Slack bot
    // token is the arrangement, and rotating it is meant to move all of them
    // onto the new value at once.
    const shareableCredential = platform.credentialsShareable === true;
    const heldBy = shareableCredential
      ? null
      : await connectorHoldingCredential(orgId, pickedCredentialId, sourceId);
    if (heldBy !== null) {
      return Response.json({ error: credentialInUseMessage(heldBy) }, { status: 400 });
    }
    try {
      // The edit and the link land together or not at all: a link that fails
      // rolls the edit back, so the refusal below never sits on top of values
      // that were in fact saved. Linking is needed because an edit says
      // nothing about which credential this connector uses, and one still
      // being connected for the first time names none yet.
      const rotated = await editCredentialAndLinkSource({
        orgId,
        sourceId,
        connectorSlug,
        apiTokenId: pickedCredentialId,
        values: sent,
        // A crafted request naming another platform's row is refused before
        // that row is decrypted or written.
        expectedPlatform: platform.id,
      });
      if (rotated.status !== 'ok') {
        return Response.json(
          { error: rotated.status === 'revoked'
            ? 'That credential was revoked. Store a new one instead.'
            : 'That credential no longer exists.' },
          { status: 400 },
        );
      }
      // Logged once the edit and the link have committed, with the field
      // names and never the values: the same line as the API credentials
      // screen's edit, so one search finds every edit.
      console.warn('[rpc/sources/credentials] credential edited', {
        orgId,
        userId,
        tokenId: pickedCredentialId,
        sourceId,
        ...editedFieldNames(sent),
      });
      return Response.json({ ok: true, apiTokenId: pickedCredentialId, keyHint: rotated.keyHint });
    } catch (err) {
      // The same sentences the API credentials screen's edit and this
      // route's own link show, since an edit here is both.
      const isSafeToShow = err instanceof CredentialValidationError
        || err instanceof VaultDecryptionError
        || err instanceof ConnectorCredentialError
        || err instanceof CredentialInUseError;
      console.error('[rpc/sources/credentials] could not rotate stored credential', {
        connectorSlug,
        message: err instanceof Error ? err.message : String(err),
      });
      return Response.json(
        { error: isSafeToShow ? err.message : 'Could not save the credential.' },
        { status: 400 },
      );
    }
  }

  // Picking a stored credential: nothing is pasted, nothing is duplicated, and
  // this connector simply starts naming the row it should have named all along.
  if (pickedCredentialId !== '') {
    try {
      await linkSourceToStoredCredential({
        orgId,
        sourceId,
        connectorSlug,
        apiTokenId: pickedCredentialId,
      });
      return Response.json({ ok: true, apiTokenId: pickedCredentialId });
    } catch (err) {
      const isSafeToShow = err instanceof ConnectorCredentialError || err instanceof CredentialInUseError;
      console.error('[rpc/sources/credentials] could not link stored credential', {
        connectorSlug,
        message: err instanceof Error ? err.message : String(err),
      });
      return Response.json(
        { error: isSafeToShow ? err.message : 'Could not use that credential.' },
        { status: 400 },
      );
    }
  }

  // Values pasted for an API-key connector become a workspace credential, not
  // a copy hidden inside this install. That is what puts them in the
  // credentials list and lets the next connector reuse them.
  if (platform) {
    try {
      const stored = await storePlatformKey({
        orgId,
        name: body.credentialName?.trim() || `${platform.label} — ${source.slug}`,
        platform: platform.id,
        values: raw,
        createdBy: userId ?? undefined,
        // A supplied key's lifetime belongs to the platform that issued it, so
        // Vocion adds no expiry of its own. Revoking is how one ends.
        expiresAt: null,
      });
      await linkSourceToStoredCredential({
        orgId,
        sourceId,
        connectorSlug,
        apiTokenId: stored.id,
      });
      return Response.json({ ok: true, apiTokenId: stored.id, keyHint: stored.keyHint });
    } catch (err) {
      // Only the registry's own validation messages are safe to show: each is
      // written for the person filling the form and names no secret. Anything
      // else came from the database or the vault and can carry a constraint
      // detail or a KMS error, so it is logged and replaced.
      const isSafeToShow = err instanceof CredentialValidationError || err instanceof CredentialInUseError;
      console.error('[rpc/sources/credentials] could not store platform credential', {
        connectorSlug,
        platform: platform.id,
        message: err instanceof Error ? err.message : String(err),
      });
      return Response.json(
        { error: isSafeToShow ? err.message : 'Could not save the credential.' },
        { status: 400 },
      );
    }
  }

  try {
    const { credentialId } = await storeCredentialForSource({
      orgId,
      sourceSlug: connectorSlug,
      raw,
      displayName: body.displayName,
      userId,
      projectId: orgId,
    });
    return Response.json({ ok: true, credentialId });
  } catch (err) {
    // Same gate as the GET catch and the rotate and link branches. A raw
    // message here can carry the vault's missing-key refusal — env-var names
    // and a KMS ARN, operator remediation handed to whoever clicked Save.
    const isSafeToShow = err instanceof VaultDecryptionError || err instanceof CredentialValidationError;
    const message = err instanceof Error ? err.message : String(err);
    console.error('[rpc/sources/credentials] could not store install credential', {
      connectorSlug,
      message,
      cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
    });
    return Response.json(
      { error: isSafeToShow ? message : 'Could not save the credential.' },
      { status: 500 },
    );
  }
}
