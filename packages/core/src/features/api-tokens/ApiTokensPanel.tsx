'use client';

/**
 * Admin surface for an org's API credentials, in both directions.
 *
 * **Vocion tokens.** Issuing a credential no longer needs shell access: an
 * admin names a token, picks how long it should live, and pastes it into
 * whatever outside tool needs to call Vocion. The token is shown in full right
 * after creation, and can be shown again later from its row — the same way a
 * platform key can. An org may hold as many of these as it has integrations.
 *
 * A token issued before Vocion started storing minted tokens encrypted is the
 * one exception: only its hash exists, so its row says so instead of offering a
 * show button that could never produce anything.
 *
 * **Platform keys.** The org's own OpenAI or Anthropic key, pasted here so
 * their model runs bill their account. Exactly one live key per platform for
 * these: the database enforces it, and this panel says so before you save and
 * again when you are about to replace one, because the replacement takes
 * effect instantly and silently otherwise.
 *
 * **Connector credentials.** A Jira, Strapi, Zendesk or Granola key, which a
 * connector install points at instead of keeping its own copy. Most connector
 * platforms hold one live credential, some hold several. On one that holds
 * several, told apart by name ("Strapi — staging" and "Strapi — prod" both
 * live at once), saving one here adds to the list rather than replacing
 * anything, and the panel says that instead. On one that holds one, such as
 * Zendesk, adding another replaces it and leaves the sources naming the old
 * row on a revoked credential. Either way, a saved one is changed with Edit on
 * its row, which keeps its id, so the sources naming it carry on.
 *
 * Every credential of either kind is masked in the table and only shown when an
 * admin clicks to see it, so the page can sit open without a secret on
 * display.
 *
 * **Revoked rows are hidden by default.** Replacing a one-live key revokes the
 * old row instead of deleting it, so the list would otherwise grow a dead
 * entry on every rotation until the page read as a key changelog. "Show
 * revoked" brings the history back for the audit case.
 */

import type { EditableCredentialField } from './StoredCredentialEdit';
import type { TokenSummary } from '@/services/ApiTokenService';
import { AlertTriangle, Check, Copy, Eye, EyeOff, KeyRound, Pencil, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { IntegrationLogo } from '@/components/patterns';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { client } from '@/libs/Orpc';
import { withArticle } from '@/utils/withArticle';
import { CopyValueButton, RevealedCredentialValues } from './CredentialReveal';
import { messageTheRouteVouchedFor, revealStoredCredentialValues } from './revealCredential';
import { focusIsWaitingForFields, StoredCredentialEditFields, StoredValuesStatus } from './StoredCredentialEdit';
import { changedCredentialFields, useStoredCredentialValues } from './storedCredentialValues';

/**
 * The expiry choices offered in the create form. A numeric value is a day
 * count from today; `never` issues a token with no expiry, and `custom`
 * reveals a date field.
 */
const EXPIRY_CHOICES: Array<{ value: string; label: string }> = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'never', label: 'Never' },
  { value: 'custom', label: 'Custom date…' },
];

type FreshToken = { id: string; token: string; name: string };

/** A platform option exactly as `apiTokens.listPlatforms` returns it. */
type PlatformOption = {
  id: string;
  label: string;
  /** The vendor's brand (`libs/brands/catalog.ts`), for the tile. Null when it is not one vendor; absent from an older server. */
  brand?: string | null;
  keySource: 'minted' | 'supplied';
  /**
   * `one-live` — saving a second credential replaces the first, which the form
   * has to warn about; most connector platforms (Zendesk, Sentry) work this
   * way. `many` — a workspace holds as many as it wants, told apart by name;
   * some connector platforms (Strapi, Jira) work this way, and so does `vocion`.
   */
  credentialsPerOrg: 'one-live' | 'many';
  keyShapeHint: string;
  helpText: string;
  /** For a login app: the callback to register at the vendor. Null otherwise; absent from an older server. */
  redirectUrl?: string | null;
  /** A vendor login app (client ID and secret), whose replace or revoke ends the logins made with it. Absent from an older server. */
  loginApp?: boolean;
  /** A connector credential, edited in place so the sources naming it keep working. Absent from an older server. */
  editsInPlace?: boolean;
  fields: PlatformField[];
};

/** One input a platform's credential is made of, as the server describes it. */
type PlatformField = {
  name: string;
  label: string;
  shapeHint: string;
  /** A non-secret field (an AWS access key id) is shown back in full. */
  secret: boolean;
  /** A credential is complete without it, like Zendesk's third-party live chat key: the form must not demand it. */
  optional?: boolean;
  /** One line saying what the field is for, when the registry has one. */
  help?: string | null;
};

/** The platform selected by default, and the only one Vocion mints itself. */
const VOCION_PLATFORM_ID = 'vocion';

/** Bounds for the custom date field, matching what the router will accept. */
const CUSTOM_EXPIRY_MAX_YEARS = 10;

/** What a token row is doing right now, in the order the checks matter. */
type TokenState = 'revoked' | 'expired' | 'active';

/**
 * Classify a token for display. Revoked wins over expired: a revoked token was
 * deliberately killed, and that is the more useful thing to show.
 * @param token - The token row as the router returned it.
 */
function tokenState(token: TokenSummary): TokenState {
  if (token.revokedAt) {
    return 'revoked';
  }
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) {
    return 'expired';
  }
  return 'active';
}

/**
 * The live credential a platform currently holds, or undefined when it holds
 * none. "Live" means neither revoked nor expired — the same test the server
 * applies when it goes looking for the org's key, so what this panel says is
 * on file is what a model run will actually use.
 * @param tokens - Every credential row for the org.
 * @param platformId - The platform being asked about.
 */
function liveKeyFor(tokens: TokenSummary[], platformId: string): TokenSummary | undefined {
  return tokens.find(token => token.platform === platformId && tokenState(token) === 'active');
}

/**
 * The field values worth sending: a field left blank, or typed in and then
 * cleared, is left out, so an optional field the person did not fill reads as
 * not given rather than as an empty value the server refuses.
 * @param values - What the form holds, by field name.
 */
function filledValuesOf(values: Record<string, string>): Record<string, string> {
  const filled: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value.trim() !== '') {
      filled[name] = value;
    }
  }
  return filled;
}

/**
 * The ids of the lines that describe a field's input (its help, when it has
 * one, then its expected shape), so a screen reader reads them with it.
 * @param field - The field.
 */
function fieldDescriptionIdsOf(field: PlatformField): string {
  const ids = field.help ? [`platform-field-${field.name}-help`] : [];
  ids.push(`platform-field-${field.name}-shape`);
  return ids.join(' ');
}

/**
 * The display name for a platform id. Falls back to the raw id so a row stored
 * by an older build still renders something recognisable rather than blank.
 * @param platforms - The options the server offered.
 * @param platformId - The id stored on the credential row.
 */
function platformLabel(platforms: PlatformOption[], platformId: string): string {
  return platforms.find(platform => platform.id === platformId)?.label ?? platformId;
}

/**
 * Turn a day count into the ISO datetime the router expects.
 * @param days - How many days from today the token should last.
 */
function isoDaysFromNow(days: number): string {
  const when = new Date();
  when.setDate(when.getDate() + days);
  return when.toISOString();
}

/**
 * Resolve the create form's expiry selection into the router's `expiresAt`
 * input: an ISO datetime, or null for a token that never expires.
 * @param choice - The selected value from {@link EXPIRY_CHOICES}.
 * @param customDate - The `yyyy-mm-dd` value of the custom date field.
 */
function selectedExpiry(choice: string, customDate: string): string | null {
  if (choice === 'never') {
    return null;
  }
  if (choice === 'custom') {
    if (!customDate) {
      throw new Error('Pick a date for the custom expiry.');
    }
    // End of the chosen day, so a token dated today still works today.
    const expiresAt = new Date(`${customDate}T23:59:59`);
    // The field's `min` stops the picker at today, but a typed date can still
    // land in the past — refuse it here rather than round-tripping to the
    // router for the same answer.
    if (expiresAt.getTime() <= Date.now()) {
      throw new Error('Pick a date in the future.');
    }
    return expiresAt.toISOString();
  }
  return isoDaysFromNow(Number.parseInt(choice, 10));
}

/**
 * A `yyyy-mm-dd` string for the date picker's bounds, built from local time so
 * the field agrees with the calendar the person is looking at rather than UTC.
 * @param yearsFromNow - Whole years to add; 0 gives today.
 */
function dateFieldValue(yearsFromNow: number): string {
  const day = new Date();
  day.setFullYear(day.getFullYear() + yearsFromNow);
  const month = `${day.getMonth() + 1}`.padStart(2, '0');
  const dayOfMonth = `${day.getDate()}`.padStart(2, '0');
  return `${day.getFullYear()}-${month}-${dayOfMonth}`;
}

const EARLIEST_EXPIRY_DATE = dateFieldValue(0);
const LATEST_EXPIRY_DATE = dateFieldValue(CUSTOM_EXPIRY_MAX_YEARS);

/**
 * The submit button's text. It says what is about to happen, because "Save" on
 * a platform that already holds a key would hide the fact that saving throws
 * the old key away.
 * @param isMinted - Whether Vocion generates this credential.
 * @param replacing - Whether a live key for this platform is about to be replaced.
 * @param busy - Whether the request is in flight.
 */
function submitLabel(isMinted: boolean, replacing: boolean, busy: boolean): string {
  if (isMinted) {
    return busy ? 'Creating…' : 'Create token';
  }
  if (replacing) {
    return busy ? 'Replacing…' : 'Replace key';
  }
  return busy ? 'Saving…' : 'Save key';
}

/**
 * What revoking a credential does, for the confirm. A login app's revoke
 * also ends every login made with it, which an admin has to redo, so it
 * says so rather than the key wording.
 * @param platformId - The credential's platform.
 * @param loginApp - Whether that platform is a vendor login app.
 */
function revokeConsequence(platformId: string, loginApp: boolean): string {
  if (platformId === VOCION_PLATFORM_ID) {
    return 'Anything using it stops working immediately.';
  }
  if (loginApp) {
    return 'New logins go back to the server\'s app, if it has one, and logins made with this app will need to log in again.';
  }
  return 'This workspace goes back to running on the Vocion server key immediately.';
}

/**
 * The hint under the Name field: what to name it after, so the list says
 * which one is which.
 * @param isMinted - Whether Vocion generates this credential.
 * @param loginApp - Whether it is a vendor login app, which has no bill of its own.
 */
function nameHelp(isMinted: boolean, loginApp: boolean): string {
  if (isMinted) {
    return 'Name it after whatever will use it, so you know what breaks when you revoke it.';
  }
  if (loginApp) {
    return 'Name it after the app at the vendor, so you can tell which app is saved.';
  }
  return 'Name it after the account the key belongs to, so you know whose bill it lands on.';
}

/**
 * The rest of the sentence warning that a Save replaces the platform's one
 * live key, after "this one already has <hint>".
 *
 * A connector platform (Zendesk) gets the way out as well: its sources name
 * the old row by id, so replacing it here leaves them on a revoked credential,
 * and Edit on the row changes the fields in place instead. The way out is
 * named only when the row has Edit: a login's row does not.
 * @param platform - The platform picked in the add form.
 * @param existing - The live row Save would replace.
 */
function replacementWarning(platform: PlatformOption | undefined, existing: TokenSummary): string {
  if (platform?.loginApp) {
    return ' on file. Saving replaces it, and logins made with the old app will need to log in again.';
  }
  if (platform?.editsInPlace) {
    const stopsWorking = ' on file. Saving replaces it, and sources using the old one stop working until they are connected again.';
    return isEditableCredential(existing, platform) ? `${stopsWorking} To change or add a field, use Edit on its row instead.` : stopsWorking;
  }
  return ' on file. Saving replaces it — the old key stops being used immediately.';
}

/**
 * Human-readable label for a token's state.
 * @param state - The classified state from {@link tokenState}.
 */
function stateLabel(state: TokenState): string {
  if (state === 'active') {
    return 'Active';
  }
  if (state === 'expired') {
    return 'Expired';
  }
  return 'Revoked';
}

function formatDate(value: Date | string | null): string {
  if (!value) {
    return 'Never';
  }
  return new Date(value).toLocaleDateString();
}

/**
 * The one-time secret display. Dismissing it is the only way to close it.
 * @param props - Component props.
 * @param props.fresh - The token just created, including its plaintext secret.
 * @param props.onDismiss - Called once the admin says they have saved it.
 */
function FreshTokenNotice({ fresh, onDismiss }: { fresh: FreshToken; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(async () => {
    await navigator.clipboard.writeText(fresh.token);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [fresh.token]);

  return (
    <div className="space-y-3 rounded-md border border-primary/40 bg-primary/5 p-4">
      <p className="text-sm font-medium">
        {`Token “${fresh.name}” created`}
      </p>
      <p className="text-sm text-muted-foreground">
        Copy it into the tool that needs it. You can also show it again later
        from its row in the table below.
      </p>
      <div className="flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded bg-muted px-3 py-2 font-mono text-xs">
          {fresh.token}
        </code>
        <Button variant="outline" size="sm" onClick={copy}>
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        I have saved it
      </Button>
    </div>
  );
}

/**
 * The masked stand-in for a key that is currently hidden. A fixed run of dots
 * rather than one per character: the length of a credential is itself a hint
 * about which vendor issued it, and it is not information this cell owes
 * anyone.
 */
const MASK = '••••••••';

/**
 * The `Key` column for one credential row.
 *
 * Every key is hidden by default and only a deliberate click shows it, so a
 * dashboard left open on a shared screen is not also leaving an OpenAI key on
 * it. Alongside the dots the masked state keeps the last four characters,
 * which is what this column showed before revealing existed and is how an
 * admin tells two keys for the same vendor apart without opening either.
 *
 * A revoked or expired key still opens. Revoking stops Vocion using a key; the
 * key itself still exists at the vendor, and whoever has to go and delete it
 * there needs to be able to read it.
 *
 * A Vocion-issued token opens here like any other credential. The exception is
 * one issued before minted tokens were stored encrypted: only its SHA-256
 * exists, so the cell says as much instead of offering a button that could
 * never produce anything.
 * @param props - Component props.
 * @param props.token - The credential row being rendered.
 * @param props.fields - The platform's fields, for labelling a multi-value
 * credential such as an AWS key pair. Empty for an unknown platform.
 * @param props.revealed - The decrypted values, or undefined while hidden.
 * @param props.busy - True while this row's reveal request is in flight.
 * @param props.error - What went wrong on the last reveal attempt, if anything.
 * @param props.onReveal - Ask the server for this row's plaintext.
 * @param props.onHide - Drop the plaintext from the page again.
 */
function CredentialKeyCell({
  token,
  fields,
  revealed,
  busy,
  error,
  onReveal,
  onHide,
}: {
  token: TokenSummary;
  fields: PlatformField[];
  revealed: Record<string, string> | undefined;
  busy: boolean;
  error: string | null;
  onReveal: () => void;
  onHide: () => void;
}) {
  // A login holds tokens the provider issued, and Vocion never shows those. The
  // row names the account instead, and offers no button for the server to refuse.
  if (token.obtainedVia === 'login') {
    return (
      <TableCell className="max-w-72 font-mono text-xs text-muted-foreground">
        <span className="break-all">{`Login · ${token.account ?? 'unknown account'}`}</span>
      </TableCell>
    );
  }

  if (!token.revealable) {
    return (
      <TableCell className="max-w-72 font-mono text-xs text-muted-foreground">
        <p>Shown once at creation</p>
        {/* The way out has to be readable, not parked in a tooltip: a title
            attribute never reaches somebody navigating by keyboard, and this
            row is otherwise a dead end. */}
        <p className="font-sans">
          Revoke it and create a new one to get a token you can show again.
        </p>
      </TableCell>
    );
  }

  return (
    <TableCell className="max-w-72 font-mono text-xs text-muted-foreground">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          {revealed
            ? <RevealedCredentialValues fields={fields} values={revealed} />
            : (
                <span className="break-all">
                  {MASK}
                  {token.keyHint ? ` ${token.keyHint}` : ''}
                </span>
              )}
          {error && <p role="alert" className="font-sans text-destructive">{error}</p>}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 px-1"
          disabled={busy}
          onClick={revealed ? onHide : onReveal}
          aria-label={revealed ? 'Hide key' : 'Show key'}
        >
          {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </Button>
      </div>
    </TableCell>
  );
}

/**
 * Whether a row offers Edit: a pasted connector credential that is not revoked.
 *
 * Sources name a connector credential by row id, so it has to change in place,
 * whether its platform holds one (Zendesk) or several (Strapi). A model key's
 * Save already replaces it, a login's tokens are the provider's and renew by
 * logging in again, and a revoked row stays revoked.
 * @param token - The credential row.
 * @param platform - Its platform as the server described it; undefined for an
 * unknown platform.
 */
function isEditableCredential(token: TokenSummary, platform: PlatformOption | undefined): boolean {
  return platform?.editsInPlace === true && token.obtainedVia !== 'login' && tokenState(token) !== 'revoked';
}

/**
 * A platform's fields as the shared edit inputs take them.
 * @param fields - The fields the server described.
 */
function editableFieldsOf(fields: PlatformField[]): EditableCredentialField[] {
  return fields.map(field => ({
    name: field.name,
    label: field.label,
    secret: field.secret,
    optional: field.optional === true,
    help: field.help ?? undefined,
  }));
}

/**
 * Bring a freshly opened edit form into view, below a table that may be long.
 * Optional-called because jsdom has no `scrollIntoView`.
 * @param form - The form, once rendered.
 */
function scrollFormIntoView(form: HTMLFormElement | null): void {
  form?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
}

/**
 * Put focus back on a row's Edit button once its edit form closes. The form
 * held focus and is going away, and without this a keyboard user would start
 * again from the top of the page. The row stays in the table while the form is
 * open, so its button is there to take focus.
 * @param tokenId - The credential whose form closed, or null when none was open.
 */
function focusRowEditButton(tokenId: string | null): void {
  if (tokenId === null) {
    return;
  }
  document.querySelector<HTMLButtonElement>(`[data-edit-credential="${CSS.escape(tokenId)}"]`)?.focus();
}

/**
 * The edit form for one connector credential, opened with the stored values
 * filled in (see `StoredCredentialEdit.tsx`).
 *
 * Opening it reads the values through the logged reveal, so it counts as one
 * reveal in the log. When the reveal fails the form shows why and offers no
 * fields, since a form that does not know the stored values cannot tell a
 * change from a clear. Save sends only the fields that changed and stays off
 * until one has.
 * @param props - Component props.
 * @param props.token - The credential being edited.
 * @param props.platform - Its platform, for the fields to offer.
 * @param props.onSaved - Called after the server took the edit.
 * @param props.onCancel - Called when the admin closes the form unsaved.
 */
function EditCredentialForm({ token, platform, onSaved, onCancel }: {
  token: TokenSummary;
  platform: PlatformOption;
  onSaved: () => Promise<void>;
  onCancel: () => void;
}) {
  const load = useStoredCredentialValues(token.id);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const loaded = load.status === 'ready' ? load.values : {};
  const changed = changedCredentialFields(loaded, edits);
  const nothingChanged = Object.keys(changed).length === 0;

  useEffect(() => {
    scrollFormIntoView(formRef.current);
  }, []);
  useEffect(() => {
    // A refused save leaves the form open with the reason. Save was disabled
    // while it ran, which dropped focus to the page: put it back on Save, so
    // a keyboard user carries on from where they were.
    if (!saving && error !== null) {
      saveRef.current?.focus();
    }
  }, [saving, error]);
  useEffect(() => {
    // A refused load offers no fields, and Cancel is the way out. Focus is
    // still on the row's Edit, above the table's later rows: take it to
    // Cancel, unless the admin has moved on while it loaded.
    if (load.status === 'refused' && focusIsWaitingForFields(document.activeElement)) {
      cancelRef.current?.focus();
    }
  }, [load.status]);

  // Declared in the component because it reads and sets this form's state,
  // which has no module-level form.
  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await client.apiTokens.updatePlatformKey({ tokenId: token.id, values: changed });
      toast.success('Credential updated');
      await onSaved();
    } catch (err) {
      // Only the route's own bad-request sentences reach the form (a field
      // that does not fit, a cleared required field, a revoked credential); a
      // 403 or a transport failure carries wording written for a log.
      console.error('[ApiTokensPanel] could not edit credential', err);
      setError(messageTheRouteVouchedFor(err) ?? 'Could not save the credential.');
    }
    setSaving(false);
  };

  return (
    <form ref={formRef} onSubmit={onSubmit} className="space-y-4 rounded-md border p-4" aria-label={`Edit ${token.name}`}>
      <p className="text-sm font-medium">{`Edit “${token.name}”`}</p>
      <StoredValuesStatus load={load} />
      {load.status === 'ready'
        ? (
            <StoredCredentialEditFields
              idPrefix="edit-field"
              fields={editableFieldsOf(platform.fields)}
              loaded={load.values}
              edits={edits}
              onChange={(fieldName, value) => setEdits(current => ({ ...current, [fieldName]: value }))}
            />
          )
        : null}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button ref={saveRef} type="submit" size="sm" disabled={saving || load.status !== 'ready' || nothingChanged}>
          {saving ? 'Saving…' : 'Save changes'}
        </Button>
        <Button ref={cancelRef} type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function ApiTokensPanel() {
  const [tokens, setTokens] = useState<TokenSummary[]>([]);
  const [platforms, setPlatforms] = useState<PlatformOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  /**
   * Whether the table also lists revoked rows. Off by default: a platform
   * capped at one live key revokes the old row on every rotation instead of
   * deleting it, so the history is real but it is not what the page is for.
   */
  const [showRevoked, setShowRevoked] = useState(false);
  const [platformId, setPlatformId] = useState(VOCION_PLATFORM_ID);
  const [name, setName] = useState('');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [expiryChoice, setExpiryChoice] = useState('90');
  const [customDate, setCustomDate] = useState('');
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState<FreshToken | null>(null);
  /** The connector credential whose edit form is open, or null. */
  const [editingId, setEditingId] = useState<string | null>(null);

  /** Decrypted keys the admin has asked to see, keyed by credential id. */
  const [revealedKeys, setRevealedKeys] = useState<Record<string, Record<string, string>>>({});
  /** The credential whose reveal is in flight, so only its button disables. */
  const [revealingId, setRevealingId] = useState<string | null>(null);
  /** Why the last reveal of a given credential failed, keyed by credential id. */
  const [revealErrors, setRevealErrors] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    try {
      const [rows, options] = await Promise.all([
        client.apiTokens.list({ includeRevoked: showRevoked }),
        client.apiTokens.listPlatforms(),
      ]);
      setTokens(rows);
      setPlatforms(options);
      // Anything on screen was decrypted against the rows we are replacing. A
      // key revoked in another tab must not stay legible here.
      setRevealedKeys({});
      setRevealErrors({});
      setError(null);
    } catch (err) {
      console.error('[ApiTokensPanel] could not load credentials', err);
      setError('Could not load API credentials.');
    }
    setLoading(false);
  }, [showRevoked]);

  useEffect(() => {
    // False positive: every setState in refresh() runs after an await. The
    // rule only started firing once `onReveal` lost its try/catch, which had
    // kept the compiler from analysing this component at all.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const selectedPlatform = platforms.find(platform => platform.id === platformId);
  const isMinted = (selectedPlatform?.keySource ?? 'minted') === 'minted';
  // Only meaningful for a supplied platform: a Vocion row is allowed to have
  // as many siblings as the org wants.
  // Only a platform capped at one live credential has a key about to be
  // replaced. On a connector platform a second credential is a second
  // credential, so warning about a replacement would be a false alarm.
  const holdsManyCredentials = selectedPlatform?.credentialsPerOrg === 'many';
  const existingKey = isMinted || holdsManyCredentials ? undefined : liveKeyFor(tokens, platformId);

  /**
   * Reset the create form back to its opening state. Called after a successful
   * save so a stale key never sits in a field, and on cancel for the same
   * reason.
   */
  const resetForm = () => {
    setName('');
    setFieldValues({});
    setCustomDate('');
    setShowCreate(false);
  };

  const onCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (existingKey) {
      // eslint-disable-next-line no-alert
      const proceed = window.confirm(selectedPlatform?.loginApp
        ? `This workspace already has ${withArticle(selectedPlatform.label)} saved (${existingKey.keyHint ?? 'saved'}).\n\n`
        + 'Saving this one replaces it. Logins made with the old app stop refreshing, and an admin will need to log in again on the Connectors page for each of them.'
        : `${selectedPlatform?.label} already has a key on file (${existingKey.keyHint ?? 'saved'}).\n\n`
          + 'Saving this one replaces it. The old key stops being used immediately and cannot be recovered.');
      if (!proceed) {
        return;
      }
    }
    setCreating(true);
    setError(null);
    try {
      if (isMinted) {
        const created = await client.apiTokens.create({
          name,
          expiresAt: selectedExpiry(expiryChoice, customDate),
        });
        setFresh({ id: created.id, token: created.token, name: created.name });
      } else {
        // No expiry: the platform that issued the key owns its lifetime.
        await client.apiTokens.createPlatformKey({ name, platform: platformId, values: filledValuesOf(fieldValues) });
      }
      resetForm();
      await refresh();
    } catch (err) {
      console.error('[ApiTokensPanel] could not save credential', err);
      setError(err instanceof Error && err.message ? err.message : 'Could not save the credential.');
    }
    setCreating(false);
  };

  const onRevoke = async (token: TokenSummary) => {
    const consequence = revokeConsequence(token.platform, platforms.find(platform => platform.id === token.platform)?.loginApp === true);
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Revoke “${token.name}”? ${consequence}`)) {
      return;
    }
    setError(null);
    try {
      await client.apiTokens.revoke({ tokenId: token.id });
      await refresh();
    } catch (err) {
      console.error('[ApiTokensPanel] could not revoke token', err);
      setError('Could not revoke the token.');
    }
  };

  /**
   * Fetch and show one credential's plaintext.
   *
   * The value is held in component state only — never written anywhere that
   * survives the page — so closing the tab is enough to put it away.
   * @param token - The credential row whose key was asked for.
   */
  const onReveal = async (token: TokenSummary) => {
    setRevealingId(token.id);
    setRevealErrors(previous => ({ ...previous, [token.id]: '' }));
    // The route has already decided what this row is allowed to say, and
    // `revealStoredCredentialValues` keeps its sentence only when the route
    // vouched for it (see `messageTheRouteVouchedFor`).
    const outcome = await revealStoredCredentialValues(token.id);
    if (outcome.status === 'ok') {
      setRevealedKeys(previous => ({ ...previous, [token.id]: outcome.values }));
    } else {
      setRevealErrors(previous => ({ ...previous, [token.id]: outcome.message }));
    }
    setRevealingId(null);
  };

  /**
   * Open the edit form for one connector credential, in place of the add form,
   * so only one form is ever open.
   * @param token - The credential to edit.
   */
  const onEdit = (token: TokenSummary) => {
    setShowCreate(false);
    setEditingId(token.id);
  };

  /** Open the add form, closing an edit form, so only one form is ever open. */
  const onAddCredential = () => {
    setEditingId(null);
    setShowCreate(true);
  };

  /**
   * Reload, so the row shows its new masked hint, then close the edit form.
   * In that order: the reload clears every revealed key, so a Show clicked
   * after the form closed must not be wiped by a reload still on its way.
   */
  const onEditSaved = async () => {
    const savedId = editingId;
    await refresh();
    setEditingId(null);
    focusRowEditButton(savedId);
  };

  /** Close the edit form unsaved, handing focus back to the row it came from. */
  const onEditCancelled = () => {
    const cancelledId = editingId;
    setEditingId(null);
    focusRowEditButton(cancelledId);
  };

  const editingToken = editingId === null ? undefined : tokens.find(token => token.id === editingId);
  const editingPlatform = editingToken ? platforms.find(platform => platform.id === editingToken.platform) : undefined;

  /**
   * Put a revealed credential back behind the dots.
   * @param token - The credential row to hide again.
   */
  const onHide = (token: TokenSummary) => {
    setRevealedKeys((previous) => {
      const next = { ...previous };
      delete next[token.id];
      return next;
    });
    setRevealErrors(previous => ({ ...previous, [token.id]: '' }));
  };

  if (loading) {
    return <p className="text-sm text-muted-foreground">Loading API credentials…</p>;
  }

  return (
    <div className="space-y-6">
      {error && <p className="text-sm text-destructive">{error}</p>}

      {fresh && <FreshTokenNotice fresh={fresh} onDismiss={() => setFresh(null)} />}

      {/* The way back to a revoked row. Rotating a key leaves the old one
          behind on purpose, and this is the only affordance for reading that
          history — without it the rows are reachable only in the database. */}
      <div className="flex justify-end">
        <Label htmlFor="show-revoked" className="text-sm font-normal text-muted-foreground">
          <input
            id="show-revoked"
            type="checkbox"
            checked={showRevoked}
            onChange={event => setShowRevoked(event.target.checked)}
            className="size-3.5 accent-primary"
          />
          Show revoked
        </Label>
      </div>

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Platform</TableHead>
            {/* Fixed width so a revealed key wraps inside the column rather
                than stretching the whole table sideways. */}
            <TableHead className="w-72">Key</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Expires</TableHead>
            <TableHead className="whitespace-nowrap">Last used</TableHead>
            <TableHead className="whitespace-nowrap">Created</TableHead>
            {/* The revoke action, right-aligned so it sits at the edge of the
                card rather than floating in the middle of a wide table. */}
            <TableHead className="w-24 text-right" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {tokens.map((token) => {
            const state = tokenState(token);
            return (
              <TableRow key={token.id}>
                <TableCell className="font-medium">{token.name}</TableCell>
                <TableCell>
                  <span className="inline-flex items-center gap-2">
                    <IntegrationLogo brand={platforms.find(platform => platform.id === token.platform)?.brand} name={platformLabel(platforms, token.platform)} size="sm" />
                    {platformLabel(platforms, token.platform)}
                  </span>
                </TableCell>
                <CredentialKeyCell
                  token={token}
                  fields={platforms.find(platform => platform.id === token.platform)?.fields ?? []}
                  revealed={revealedKeys[token.id]}
                  busy={revealingId === token.id}
                  error={revealErrors[token.id] ?? null}
                  onReveal={() => onReveal(token)}
                  onHide={() => onHide(token)}
                />
                <TableCell>
                  <Badge variant={state === 'active' ? 'default' : 'secondary'}>
                    {stateLabel(state)}
                  </Badge>
                </TableCell>
                <TableCell>
                  {token.platform === VOCION_PLATFORM_ID
                    ? formatDate(token.expiresAt)
                    // A supplied key has no expiry of ours, and printing
                    // "Never" would overclaim — the platform that issued it can
                    // still expire it out from under us.
                    : <span className="text-muted-foreground">—</span>}
                </TableCell>
                <TableCell className="whitespace-nowrap">{token.lastUsedAt ? formatDate(token.lastUsedAt) : 'Never used'}</TableCell>
                <TableCell className="whitespace-nowrap">{formatDate(token.createdAt)}</TableCell>
                <TableCell className="text-right whitespace-nowrap">
                  {isEditableCredential(token, platforms.find(platform => platform.id === token.platform)) && (
                    <Button variant="ghost" size="sm" onClick={() => onEdit(token)} aria-label={`Edit ${token.name}`} data-edit-credential={token.id} data-stored-edit-focus-holder="">
                      <Pencil className="size-3.5" />
                      Edit
                    </Button>
                  )}
                  {state !== 'revoked' && (
                    <Button variant="ghost" size="sm" onClick={() => onRevoke(token)}>
                      <Trash2 className="size-3.5" />
                      Revoke
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
          {tokens.length === 0 && (
            <TableRow>
              <TableCell colSpan={8} className="text-sm text-muted-foreground">
                {showRevoked
                  ? 'No API credentials yet.'
                  // Not "none yet": the org may hold revoked rows, and saying
                  // there is nothing when the toggle would show something
                  // would be wrong.
                  : 'No credentials in use. Turn on “Show revoked” to see any that were replaced or revoked.'}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>

      {editingToken && editingPlatform
        ? (
            <EditCredentialForm
              key={editingToken.id}
              token={editingToken}
              platform={editingPlatform}
              onSaved={onEditSaved}
              onCancel={onEditCancelled}
            />
          )
        : null}

      {showCreate
        ? (
            <form onSubmit={onCreate} className="space-y-4 rounded-md border p-4">
              <div className="space-y-2">
                <Label htmlFor="token-platform">Platform</Label>
                {/* A native select cannot draw a logo per option, so the
                    chosen platform's tile sits beside it. */}
                <div className="flex items-center gap-2">
                  {selectedPlatform && <IntegrationLogo brand={selectedPlatform.brand} name={selectedPlatform.label} />}
                  <select
                    id="token-platform"
                    value={platformId}
                    onChange={e => setPlatformId(e.target.value)}
                    className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
                  >
                    {/* A supplied platform with no fields has nothing to paste (QuickBooks logs in on the Connectors page). */}
                    {platforms.filter(platform => platform.keySource === 'minted' || platform.fields.length > 0).map(platform => (
                      <option key={platform.id} value={platform.id}>{platform.label}</option>
                    ))}
                  </select>
                </div>
                <p className="text-xs text-muted-foreground">
                  {selectedPlatform?.helpText}
                </p>
                {selectedPlatform?.loginApp && !selectedPlatform.redirectUrl && (
                  <p className="text-xs text-warn">
                    This server does not know its public address (NEXT_PUBLIC_APP_URL is not set), so it cannot show the redirect URL to register at the vendor. Ask whoever runs the server to set it.
                  </p>
                )}
                {selectedPlatform?.redirectUrl && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>Redirect URL to register at the vendor:</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono break-all text-foreground">{selectedPlatform.redirectUrl}</code>
                    <CopyValueButton value={selectedPlatform.redirectUrl} label="redirect URL" />
                  </div>
                )}
                {!isMinted && !existingKey && (
                  <p className="text-xs text-muted-foreground">
                    {holdsManyCredentials
                      ? `A workspace can hold several ${selectedPlatform?.label} credentials. The name is how you tell them apart, and how a connector picks one.`
                      : `A workspace holds one ${selectedPlatform?.label} key at a time.`}
                  </p>
                )}
                {existingKey && (
                  <p className="flex items-start gap-1.5 text-xs text-warn">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      {`A workspace holds one ${selectedPlatform?.label} key at a time, and this one already has `}
                      <span className="font-mono">{existingKey.keyHint ?? 'a key'}</span>
                      {replacementWarning(selectedPlatform, existingKey)}
                    </span>
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="token-name">Name</Label>
                <Input
                  id="token-name"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder="Larkfield admin panel"
                  maxLength={80}
                  required
                />
                <p className="text-xs text-muted-foreground">
                  {nameHelp(isMinted, selectedPlatform?.loginApp === true)}
                </p>
              </div>

              {(selectedPlatform?.fields ?? []).map(field => (
                <div key={field.name} className="space-y-2">
                  <Label htmlFor={`platform-field-${field.name}`}>
                    {field.label}
                    {field.optional
                      // The space is in the text, not a margin, so a screen reader hears "secret (optional)".
                      ? <span className="font-normal text-muted-foreground"> (optional)</span>
                      : null}
                  </Label>
                  {field.help
                    ? <p id={`platform-field-${field.name}-help`} className="text-xs text-muted-foreground">{field.help}</p>
                    : null}
                  <Input
                    id={`platform-field-${field.name}`}
                    type={field.secret ? 'password' : 'text'}
                    value={fieldValues[field.name] ?? ''}
                    onChange={e => setFieldValues(current => ({ ...current, [field.name]: e.target.value }))}
                    placeholder={field.secret ? 'Paste the value' : field.shapeHint}
                    autoComplete="off"
                    spellCheck={false}
                    required={!field.optional}
                    aria-describedby={fieldDescriptionIdsOf(field)}
                  />
                  <p id={`platform-field-${field.name}-shape`} className="text-xs text-muted-foreground">
                    {field.secret
                      ? `Expected shape: ${field.shapeHint}. Stored encrypted — after saving, only the last four characters are ever shown.`
                      : `Expected shape: ${field.shapeHint}. Not a secret, so this one stays readable.`}
                  </p>
                </div>
              ))}

              {!isMinted && (
                <p className="text-xs text-muted-foreground">
                  {selectedPlatform?.loginApp
                    ? 'No expiry to set. Replace it here to switch apps, or revoke it to stop using it. Either way, logins made with it will need to log in again.'
                    : `No expiry to set — ${selectedPlatform?.label} decides when this key stops working. Revoke it here, or replace it, when you want Vocion to stop using it.`}
                </p>
              )}

              {isMinted && (
                <div className="space-y-2">
                  <Label htmlFor="token-expiry">Expires</Label>
                  <select
                    id="token-expiry"
                    value={expiryChoice}
                    onChange={e => setExpiryChoice(e.target.value)}
                    className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
                  >
                    {EXPIRY_CHOICES.map(choice => (
                      <option key={choice.value} value={choice.value}>{choice.label}</option>
                    ))}
                  </select>
                  {expiryChoice === 'custom' && (
                    <>
                      <Input
                        type="date"
                        aria-label="Custom expiry date"
                        value={customDate}
                        onChange={e => setCustomDate(e.target.value)}
                        // The picker cannot reach a past day, and stops at the
                        // same ten-year ceiling the router enforces. Today is
                        // allowed: a custom date expires at the end of that day.
                        min={EARLIEST_EXPIRY_DATE}
                        max={LATEST_EXPIRY_DATE}
                        required
                      />
                      <p className="text-xs text-muted-foreground">
                        The token expires at the end of the day you pick.
                      </p>
                    </>
                  )}
                  {expiryChoice === 'never' && (
                    <p className="text-xs text-muted-foreground">
                      A token with no expiry works until it is revoked.
                    </p>
                  )}
                </div>
              )}

              <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={creating}>
                  {submitLabel(isMinted, Boolean(existingKey), creating)}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={resetForm}>
                  Cancel
                </Button>
              </div>
            </form>
          )
        : (
            <Button size="sm" onClick={onAddCredential}>
              <KeyRound className="size-3.5" />
              Add credential
            </Button>
          )}
    </div>
  );
}
