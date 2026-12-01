'use client';

import type { FailedAttempt } from './LastAttemptLine';
import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { HowItsAuthored } from '@/components/ui/how-its-authored';
import { connectStartHref } from '@/libs/connect/returnTo';
import { client, noStoreClient } from '@/libs/Orpc';
import { accessForDisplay, afterLoginText, howToConnectFor, platformForConnectorSlug } from '@/libs/platforms/registry';
import { labelInSentence } from '@/libs/sources/configFields';
import { useConnectScope } from './connectors/connectScope';
import { ProviderLoginButton } from './ProviderLoginButton';

/**
 * What the Connectors page knows about one connector's login, worked out on
 * the server and sent as plain data (#1080). The way to connect is NOT in
 * here: the form reads that from the connector's own declaration.
 */
export type StoredCredentialInfo = {
  kind: 'login' | 'paste';
  /** The account a login is for; null for a pasted key. */
  account: string | null;
  /** The masked tail, e.g. `…abcd`. */
  hint: string;
  /** False for a login that holds no token string (a GitHub App installation), so there is nothing to Show. */
  revealable: boolean;
};

export type ConnectInfo = {
  /**
   * The login provider's name for a button, e.g. "GitHub". Null when the
   * connector has no login, or this server has no app for it (no client ID
   * set), so the form offers paste alone.
   */
  providerLabel: string | null;
  /** The account a live login in this workspace is for. Null when nobody has logged in. */
  loggedInAs: string | null;
  /**
   * The stored login or pasted key the add form can keep instead of asking
   * for one. Only the account and the masked tail are here: the value stays on
   * the server until an admin presses Show.
   */
  stored: StoredCredentialInfo | null;
  /** The newest attempt, when it failed. */
  lastAttempt: FailedAttempt | null;
  /**
   * The vendor has a login this server has no app for yet: its name and what
   * an admin sets up. The form still leads with the sign-in button, disabled,
   * with this note, and keeps the key behind Advanced (Chris, 2026-10-25:
   * "click to auth. Always."). Absent from an older server.
   */
  loginSetup?: { label: string; note: string } | null;
};

/**
 * The connector's declared login, when this page can offer it. The server
 * names the login's provider only when it is set up for it; without that the
 * page has no provider to send the person to, so it offers paste alone. A
 * connector that declares no login never gets a login button.
 * @param connector - Connector slug.
 * @param info - What the server said about this connector.
 */
function offeredLogin(connector: string, info: ConnectInfo | undefined) {
  return info?.providerLabel ? howToConnectFor(connector)?.login : undefined;
}

/**
 * One input of the credential: its key in the saved document, what to call it,
 * whether it is secret, and the shape the server will hold it to, so the form
 * says a value is wrong before Connect sends it.
 */
export type CredentialInput = {
  name: string;
  label: string;
  secret: boolean;
  optional: boolean;
  help: string | null;
  /** A PEM key: a text area, never a password box a password manager fills. */
  multiline: boolean;
  pattern: RegExp | null;
  shapeHint: string;
};

/**
 * What the person has done with the credential in the add form. Two shapes of
 * one thing: keeping the stored login or key (`keepStored`, nothing typed), or
 * typing values. While a stored value is being shown, `snapshot` holds what the
 * server revealed, so Hide can tell an untouched value (drop it, go back to the
 * masked line) from one the person edited (keep it as typed, masked).
 */
export type CredentialDraft = {
  keepStored: boolean;
  values: Record<string, string>;
  snapshot: Record<string, string> | null;
  /** Secret inputs show their text instead of dots. */
  shown: boolean;
  /** A reveal is in flight. */
  revealing: boolean;
  /** Why a reveal did not show a value: a plain sentence, or null. */
  revealNote: string | null;
};

/**
 * The inputs the connector's credential is made of, from the platform's own
 * declaration. A platform with a single input is labelled with what to paste
 * ("Personal access token"); several keep their own labels ("Email", "API token").
 * @param connector - Connector slug.
 */
export function credentialInputsFor(connector: string): CredentialInput[] {
  const platform = platformForConnectorSlug(connector);
  const credential = howToConnectFor(connector)?.paste?.credential;
  if (!platform || !credential) {
    return [];
  }
  const single = platform.fields.length === 1;
  return platform.fields.map(field => ({
    name: field.name,
    label: single ? credential : field.label,
    secret: field.secret,
    optional: field.optional === true,
    help: field.help ?? null,
    multiline: field.multiline === true,
    pattern: field.pattern,
    shapeHint: field.shapeHint,
  }));
}

/**
 * The draft the form opens with: the stored login or key is kept when the
 * workspace holds one, otherwise empty inputs.
 * @param info - What the server said about this connector.
 */
export function initialCredentialDraft(info: ConnectInfo | undefined): CredentialDraft {
  return { keepStored: Boolean(info?.stored), values: {}, snapshot: null, shown: false, revealing: false, revealNote: null };
}

/**
 * The names of the credential inputs still empty, for the "still needed" line.
 * Keeping the stored credential needs nothing more.
 * @param inputs - The credential's inputs.
 * @param draft - The form's state.
 */
export function missingCredentialLabels(inputs: CredentialInput[], draft: CredentialDraft): string[] {
  if (draft.keepStored) {
    return [];
  }
  return inputs.filter(input => !input.optional && (draft.values[input.name] ?? '').trim() === '').map(input => input.label);
}

/**
 * Whether a typed value has the shape the server holds it to. An empty value
 * is not wrong here; it is missing, and says so on its own line.
 * @param input - The credential input.
 * @param value - What the person typed or pasted.
 */
export function credentialValueFits(input: CredentialInput, value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '' || !input.pattern || input.pattern.test(trimmed);
}

/**
 * The names of the credential inputs whose value has the wrong shape: a
 * password manager's email in a key ID, a saved password in a private key.
 * Connect waits for them, so a wrong value is never sent to the server.
 * @param inputs - The credential's inputs.
 * @param draft - The form's state.
 */
export function invalidCredentialLabels(inputs: CredentialInput[], draft: CredentialDraft): string[] {
  if (draft.keepStored) {
    return [];
  }
  return inputs.filter(input => !credentialValueFits(input, draft.values[input.name] ?? '')).map(input => input.label);
}

/**
 * Whether the revealed values were left as the server sent them.
 * @param draft - The form's state.
 */
function untouched(draft: CredentialDraft): boolean {
  const snapshot = draft.snapshot;
  return snapshot !== null && Object.keys({ ...snapshot, ...draft.values }).every(name => (snapshot[name] ?? '') === (draft.values[name] ?? ''));
}

/**
 * What to send as the credential: the stored one, or the typed values. A value
 * revealed and left as it was still means the stored one, shown or not:
 * sending it back as typed values would save a frozen copy, so a login would
 * lose its refresh and a one-key platform would revoke the login it came from.
 * @param draft - The form's state.
 */
export function credentialChoiceOf(draft: CredentialDraft): { keepStored: true } | { values: Record<string, string> } {
  return draft.keepStored || untouched(draft) ? { keepStored: true } : { values: draft.values };
}

/**
 * The masked tail as a person reads it: the server's `…abcd` becomes `••••abcd`.
 * @param hint - The stored masked tail.
 */
function maskedTail(hint: string): string {
  return `••••${hint.replace(/^…/, '').replace(/^login$/, '')}`;
}

/**
 * Save the connector and its credential in one request. A refusal throws with
 * the sentence the server wrote, for the form to show as it is.
 * @param connector - Connector slug.
 * @param config - What the person filled in.
 * @param draft - The credential choice.
 * @param projectId - The Project the connection is for, or null for the whole workspace.
 */
export async function addConnectorWithCredential(connector: string, config: Record<string, unknown>, draft: CredentialDraft, projectId: number | null = null): Promise<{ sourceId: number | null; firstSync: string | null }> {
  const saved = await client.connect.addConnector({ connector, config, credential: credentialChoiceOf(draft), ...(projectId === null ? {} : { projectId }) });
  return { sourceId: saved.sourceId, firstSync: saved.firstSync };
}

/**
 * Press Show on the stored credential: ask the server (admin-only, audited) for
 * the value and open it as editable inputs. The value lives in this draft only.
 * @param connector - Connector slug.
 * @param setDraft - Updates the form's credential state.
 */
async function showStored(connector: string, setDraft: (update: (current: CredentialDraft) => CredentialDraft) => void): Promise<void> {
  setDraft(current => ({ ...current, revealing: true, revealNote: null }));
  try {
    const revealed = await noStoreClient.connect.revealStoredCredential({ connector });
    if (revealed.status === 'ok') {
      setDraft(current => ({ ...current, keepStored: false, values: revealed.values, snapshot: revealed.values, shown: true, revealing: false }));
      return;
    }
    const note = revealed.status === 'no-token' ? 'There is no token to show for this login.' : 'There is no saved credential to show any more.';
    setDraft(current => ({ ...current, revealing: false, revealNote: note }));
  } catch (error) {
    // The server words its refusals ("Could not read the stored credential."); a network failure has its own message.
    setDraft(current => ({ ...current, revealing: false, revealNote: error instanceof Error ? error.message : 'Could not reach the server. Try again.' }));
  }
}

/**
 * Replace: clear the credential to empty, editable inputs.
 * @param setDraft - Updates the form's credential state.
 */
function replaceStored(setDraft: (update: (current: CredentialDraft) => CredentialDraft) => void): void {
  setDraft(() => ({ keepStored: false, values: {}, snapshot: null, shown: false, revealing: false, revealNote: null }));
}

/**
 * Hide on a revealed value: untouched, it is dropped from the page and the
 * masked line returns; edited, the person's own text stays, masked. On a typed
 * value it only masks.
 * @param setDraft - Updates the form's credential state.
 */
function hideValue(setDraft: (update: (current: CredentialDraft) => CredentialDraft) => void): void {
  setDraft(current => (untouched(current)
    ? { keepStored: true, values: {}, snapshot: null, shown: false, revealing: false, revealNote: null }
    : { ...current, snapshot: null, shown: false }));
}

/**
 * The stored credential as one masked line, with Show (when there is a token
 * to show) and Replace. A login that holds no token says why there is nothing
 * to show instead.
 * @param props - The stored credential and what the buttons do.
 * @param props.stored - Account and masked tail.
 * @param props.providerLabel - The login provider's name.
 * @param props.revealing - A reveal is in flight.
 * @param props.note - Why the last Show showed nothing.
 * @param props.onShow - Show was pressed.
 * @param props.onReplace - Replace was pressed.
 */
function StoredCredentialLine({ stored, providerLabel, revealing, note, onShow, onReplace }: {
  stored: StoredCredentialInfo;
  providerLabel: string | null;
  revealing: boolean;
  note: string | null;
  onShow: () => void;
  onReplace: () => void;
}) {
  const text = stored.revealable
    ? `${stored.kind === 'login' ? `Logged in as ${stored.account ?? 'your account'}` : 'Saved key'} · ${maskedTail(stored.hint)}`
    : `${providerLabel ?? 'App'} App installation · ${stored.account ?? 'your account'}`;
  return (
    <div className="space-y-1.5" data-testid="connect-logged-in">
      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-pass-soft px-3 py-2 text-sm">
        <span className="flex-1 font-mono text-xs sm:text-sm" data-testid="connect-stored-text">{text}</span>
        {stored.revealable
          ? (
              <button type="button" onClick={onShow} disabled={revealing} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-60">
                <Eye className="size-3.5" aria-hidden="true" />
                Show
              </button>
            )
          : null}
        <button type="button" onClick={onReplace} className="rounded-md border px-2 py-1 text-xs hover:bg-muted">Replace</button>
      </div>
      {stored.revealable
        ? null
        : <p className="text-xs text-muted-foreground">This login is an app installation, so Vocion asks for a short-lived token each time it reads. There is no token to show; Replace to paste one of your own.</p>}
      {note ? <p role="status" data-testid="connect-reveal-note" className="text-xs text-destructive">{note}</p> : null}
    </div>
  );
}

/**
 * One credential input: secret ones masked, with a show/hide toggle.
 * @param props - The input and the form's state.
 * @param props.input - The input's name, label and whether it is secret.
 * @param props.draft - The form's state.
 * @param props.setDraft - Updates the form's credential state.
 * @param props.focusWhenShown - Put the cursor in this box when it appears.
 */
function CredentialBox({ input, draft, setDraft, focusWhenShown }: {
  input: CredentialInput;
  draft: CredentialDraft;
  setDraft: (update: (current: CredentialDraft) => CredentialDraft) => void;
  focusWhenShown: boolean;
}) {
  const box = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusWhenShown) {
      box.current?.focus();
    }
  }, [focusWhenShown]);
  // Said once the person leaves the box, not on every keystroke of a value still being typed.
  const [left, setLeft] = useState(false);
  const masked = input.secret && !draft.shown;
  const helpId = useId();
  const problemId = useId();
  const value = draft.values[input.name] ?? '';
  const wrong = left && !credentialValueFits(input, value);
  const described = [wrong ? problemId : null, input.help ? helpId : null].filter(Boolean).join(' ') || undefined;
  const shared = {
    'autoComplete': 'off',
    // A vendor's key is not this site's login: keep password managers from
    // filling an email into a key ID or a saved password into a key. LastPass
    // ignores these on a password box, so a PEM key gets a text area instead.
    'data-1p-ignore': '',
    'data-lpignore': 'true',
    'data-bwignore': 'true',
    'data-form-type': 'other',
    'aria-describedby': described,
    'aria-invalid': wrong || undefined,
    value,
    'onChange': (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const next = event.target.value;
      setDraft(current => ({ ...current, values: { ...current.values, [input.name]: next } }));
    },
    'onBlur': () => setLeft(true),
    // Not a row of dots: an empty masked box would read as a key already typed, next to "Still needed".
    'placeholder': input.secret ? 'Paste the value' : '',
  };
  const boxClass = `w-full rounded-md border bg-background px-3 py-2 font-mono text-sm ${wrong ? 'border-destructive' : 'border-input'}`;
  return (
    <div>
      <label className="block">
        <span className="text-sm font-medium text-foreground/80">
          {input.label}
          {input.optional ? <span className="ml-1 font-normal text-muted-foreground">(optional)</span> : null}
        </span>
        <span className="mt-1 flex items-start gap-2">
          {input.multiline
            ? (
                <textarea
                  {...shared}
                  ref={box}
                  rows={4}
                  spellCheck={false}
                  // Masked by the browser's text security where it has it; never a password box.
                  className={`${boxClass} resize-y break-all ${masked ? '[-webkit-text-security:disc]' : ''}`}
                />
              )
            : <input {...shared} ref={box} type={masked ? 'password' : 'text'} className={boxClass} />}
          {input.secret
            ? (
                <button
                  type="button"
                  aria-label={`${draft.shown ? 'Hide' : 'Show'} ${input.label}`}
                  onClick={() => (draft.shown ? hideValue(setDraft) : setDraft(current => ({ ...current, shown: true })))}
                  className="rounded-md border p-2 hover:bg-muted"
                >
                  {draft.shown ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                </button>
              )
            : null}
        </span>
      </label>
      {/* Outside the label, so the input's name stays its label and the hint is its description. */}
      {wrong ? <p id={problemId} className="mt-1 text-xs text-destructive">{`That does not look like a valid ${input.label}: it ${input.shapeHint}.`}</p> : null}
      {input.help ? <p id={helpId} className="mt-1 text-xs text-muted-foreground">{input.help}</p> : null}
    </div>
  );
}

/**
 * How to get the key, before the boxes it goes in: where to make one, the
 * access it needs, then the vendor's steps, numbered and open, because a
 * person follows them in order and fills each box as a step reaches it. The
 * access comes first, as the steps refer to it ("the scopes listed above").
 * Every line comes from the declaration.
 * @param props - The declared paste instructions.
 * @param props.paste - `howToConnect.paste`.
 * @param props.paste.credential - What the vendor calls it.
 * @param props.paste.access - The permissions it needs.
 * @param props.paste.getItAt - Where to make one.
 * @param props.paste.getItAt.url - The vendor's page.
 * @param props.paste.getItAt.steps - The vendor's steps.
 */
function PasteGuide({ paste }: { paste: { credential: string; access: readonly string[]; getItAt?: { url: string; steps: readonly string[] } } }) {
  const access = paste.access;
  const steps = paste.getItAt?.steps ?? [];
  if (!paste.getItAt && access.length === 0) {
    return null;
  }
  // Scopes read best on one line; sentences (a role, or a narrower one) each on their own.
  const inline = access.join(', ').length <= 160;
  return (
    <div className="space-y-1.5 rounded-lg bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground" data-testid="connect-paste-guide">
      {paste.getItAt && (
        <p>
          {`Make your ${labelInSentence(paste.credential)} at `}
          <a href={paste.getItAt.url} target="_blank" rel="noreferrer" className="font-medium text-brand-amber-deep hover:underline">{hostOf(paste.getItAt.url)}</a>
          .
        </p>
      )}
      {access.length > 0 && inline && <p>{`Needs access to: ${access.join(', ')}`}</p>}
      {access.length > 0 && !inline && (
        <div>
          <p>Needs access to:</p>
          <ul className="list-disc space-y-0.5 pl-4">
            {access.map(line => <li key={line}>{line}</li>)}
          </ul>
        </div>
      )}
      {steps.length > 0 && (
        <ol className="list-decimal space-y-1 pl-4 text-foreground/80" data-testid="connect-paste-steps">
          {steps.map(step => <li key={step}>{step}</li>)}
        </ol>
      )}
    </div>
  );
}

/**
 * What a login asks for, folded behind Details: technical, and only for the
 * person who wants to check it before pressing the button.
 * @param props - The login's declared access.
 * @param props.access - What the login asks for.
 */
function LoginDetails({ access }: { access: readonly string[] }) {
  if (access.length === 0) {
    return null;
  }
  return (
    <div className="text-xs text-muted-foreground" data-testid="connect-login-details">
      <HowItsAuthored label="Details">
        <p data-testid="connect-details">{`Logging in asks for: ${accessForDisplay(access)}`}</p>
      </HowItsAuthored>
    </div>
  );
}

/**
 * A vendor URL's host, as a link's words: `github.com`, not the whole path.
 * @param url - The vendor's page.
 */
function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * The credential part of a connector's add form: log in with the vendor and/or
 * real input boxes to paste into, as the connector declares. A stored login or
 * key fills the field, masked, with Show and Replace. The login is a plain link
 * because the start route is an API redirect, not a page.
 * @param props - The connector and the state of the credential.
 * @param props.connector - Connector slug.
 * @param props.info - What the server said about this connector.
 * @param props.draft - The form's credential state.
 * @param props.setDraft - Updates the form's credential state.
 * @param props.focusFirst - Focus the first input (`?paste=1`).
 */
export function ConnectCredential({ connector, info, draft, setDraft, focusFirst }: {
  connector: string;
  info: ConnectInfo | undefined;
  draft: CredentialDraft;
  setDraft: (update: (current: CredentialDraft) => CredentialDraft) => void;
  focusFirst: boolean;
}) {
  const { projectId } = useConnectScope();
  const how = howToConnectFor(connector);
  if (!how) {
    return null;
  }
  const login = offeredLogin(connector, info);
  if (draft.keepStored && info?.stored) {
    return (
      <StoredCredentialLine
        stored={info.stored}
        providerLabel={info.providerLabel}
        revealing={draft.revealing}
        note={draft.revealNote}
        onShow={() => void showStored(connector, setDraft)}
        onReplace={() => replaceStored(setDraft)}
      />
    );
  }
  // A connect for a Project carries it through the vendor's login, so the source the login makes is the project's.
  const href = login ? connectStartHref({ provider: login.provider, connector, returnTo: `/dashboard/connectors?add=${connector}${projectId === null ? '' : `&project=${projectId}`}`, projectId }) : null;
  const inputs = credentialInputsFor(connector);
  return (
    <ConnectCredentialChoice
      login={login && href ? { href, provider: login.provider, label: `Log in with ${info?.providerLabel}`, afterLogin: afterLoginText(login.settingsAfterLogin), access: login.access } : null}
      loginSetup={!login && how.login && info?.loginSetup ? { provider: how.login.provider, label: `Log in with ${info.loginSetup.label}`, note: info.loginSetup.note } : null}
      paste={how.paste}
      // Paste opens on its own when there is no login, when the page asked for
      // it (`?paste=1`), or after Replace on a stored credential.
      pasteFirst={focusFirst || Boolean(info?.stored)}
    >
      {inputs.map((input, index) => (
        <CredentialBox key={input.name} input={input} draft={draft} setDraft={setDraft} focusWhenShown={focusFirst && index === 0} />
      ))}
    </ConnectCredentialChoice>
  );
}

/**
 * One way in at a time: the vendor's login when there is one, with a key behind
 * "Advanced"; the login button and what an admin sets up when the vendor has a
 * login this server lacks; the paste form alone only when the vendor has none.
 * @param props - The login, the paste declaration, and the inputs.
 * @param props.login - The login button's target and words, or null.
 * @param props.login.href - The start route.
 * @param props.login.provider - The provider, for the button's dress.
 * @param props.login.label - "Log in with GitHub".
 * @param props.login.afterLogin - What is still asked after the login.
 * @param props.login.access - What the login asks for, for Details.
 * @param props.loginSetup - The vendor's login this server has no app for: the button's dress and words, and the admin note.
 * @param props.loginSetup.provider - The provider, for the button's dress.
 * @param props.loginSetup.label - "Log in with LinkedIn".
 * @param props.loginSetup.note - What an admin sets up.
 * @param props.paste - `howToConnect.paste`, when the connector takes a key.
 * @param props.paste.credential
 * @param props.paste.access
 * @param props.paste.getItAt
 * @param props.paste.getItAt.url
 * @param props.paste.getItAt.steps
 * @param props.pasteFirst - Open with the paste form showing.
 * @param props.children - The credential inputs.
 */
function ConnectCredentialChoice(props: {
  login: { href: string; provider: Parameters<typeof ProviderLoginButton>[0]['provider']; label: string; afterLogin: string; access: readonly string[] } | null;
  loginSetup?: { provider: Parameters<typeof ProviderLoginButton>[0]['provider']; label: string; note: string } | null;
  paste?: { credential: string; access: readonly string[]; getItAt?: { url: string; steps: readonly string[] } };
  pasteFirst: boolean;
  children: React.ReactNode;
}) {
  // The key opens on its own only when the vendor has no login at all, or the
  // page asked for it: a login not set up on this server still comes first.
  const [pasting, setPasting] = useState(props.pasteFirst || (!props.login && !props.loginSetup));
  const showPaste = Boolean(props.paste) && pasting;
  const advanced = props.paste && !pasting && (
    <button type="button" onClick={() => setPasting(true)} data-testid="connect-use-key" className="text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
      Advanced: use an API key instead
    </button>
  );
  return (
    <div className="space-y-3" data-testid="connect-credential">
      {props.login && (
        <div className="space-y-2">
          <ProviderLoginButton provider={props.login.provider} href={props.login.href}>
            {props.login.label}
          </ProviderLoginButton>
          <p className="text-xs text-muted-foreground" data-testid="connect-after-login">{props.login.afterLogin}</p>
          {advanced}
        </div>
      )}
      {!props.login && props.loginSetup && (
        <div className="space-y-2" data-testid="connect-login-setup">
          <ProviderLoginButton provider={props.loginSetup.provider} href={undefined} waitingTitle={props.loginSetup.note}>
            {props.loginSetup.label}
          </ProviderLoginButton>
          <p className="text-xs text-muted-foreground">{props.loginSetup.note}</p>
          {advanced}
        </div>
      )}
      {props.login && <LoginDetails access={props.login.access} />}
      {showPaste && props.paste && <PasteGuide paste={props.paste} />}
      {showPaste && <div className="space-y-3">{props.children}</div>}
    </div>
  );
}

/**
 * The failed attempts the connector list shows under each connector, by slug.
 * @param connectInfo - What the server said, per connector.
 */
export function failedAttempts(connectInfo: Record<string, ConnectInfo>): Record<string, FailedAttempt> {
  const failed: Record<string, FailedAttempt> = {};
  for (const [slug, info] of Object.entries(connectInfo)) {
    if (info.lastAttempt) {
      failed[slug] = info.lastAttempt;
    }
  }
  return failed;
}
