'use client';

/**
 * Showing a stored credential's values to an admin, in one shape wherever a
 * credential is listed: the API credentials table and a source's credential
 * dialog both reveal through `apiTokens.revealPlatformKey`, which is
 * admin-only, session-only and logs who looked (never the value).
 *
 * Moved here from `ApiTokensPanel.tsx` when the source credential dialog gained
 * its own Show (AG-3688), so the two places cannot drift into two ways of
 * showing a secret. The request and its error wording are in
 * `revealCredential.ts`.
 */

import { Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useCallback, useState } from 'react';
import { Button } from '@/components/ui/button';
import { revealStoredCredentialValues } from './revealCredential';

/** A credential field as a reveal needs it: its name, and the label to print. */
export type RevealField = { name: string; label: string };

/**
 * Copy one value to the clipboard, and say so for a moment afterwards.
 *
 * A revealed key is long, wrapped across several lines and made of characters
 * that are easy to mis-select by hand, so copying it is the normal way to move
 * it somewhere — reading it off the screen is the exception.
 * @param props - Component props.
 * @param props.value - The text to put on the clipboard.
 * @param props.label - What is being copied, for the button's accessible name.
 */
export function CopyValueButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      // Denied clipboard permission, or an insecure origin. Nothing was
      // copied, so the button must not claim otherwise.
      console.error('[CredentialReveal] could not copy to clipboard', err);
    }
  }, [value]);

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 min-w-6 shrink-0 px-1"
      onClick={copy}
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
    >
      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
    </Button>
  );
}

/**
 * The decrypted credential, once an admin has asked to see it.
 *
 * A single-secret platform prints its one value bare. A platform made of
 * several fields — AWS, with an access key id beside its secret — labels each
 * one, because an unlabelled pair of opaque strings is not something anyone can
 * paste into the right box. Either way every value carries its own copy button,
 * so a multi-field credential does not have to be picked apart by hand.
 * @param props - Component props.
 * @param props.fields - The platform's fields, in the order the form asks for them.
 * @param props.values - The decrypted values, keyed by field name.
 */
export function RevealedCredentialValues({
  fields,
  values,
}: {
  fields: RevealField[];
  values: Record<string, string>;
}) {
  if (fields.length <= 1) {
    const soleValue = Object.values(values)[0] ?? '';
    return (
      <div className="flex items-start gap-1">
        <span className="min-w-0 flex-1 break-all whitespace-normal text-foreground">{soleValue}</span>
        <CopyValueButton value={soleValue} label="key" />
      </div>
    );
  }
  return (
    <>
      {fields.map(field => (
        <div key={field.name} className="flex items-start gap-1">
          <span className="min-w-0 flex-1 break-all whitespace-normal text-foreground">
            <span className="text-muted-foreground">{`${field.label}: `}</span>
            {values[field.name] ?? ''}
          </span>
          <CopyValueButton value={values[field.name] ?? ''} label={field.label} />
        </div>
      ))}
    </>
  );
}

/**
 * The Show button's words: what it does, or that the values are coming. The
 * words stay the same once the values are on screen, because the button's
 * `aria-expanded` already says that: "Hide values, expanded" contradicted
 * itself to a screen reader.
 * @param busy - The values are being fetched.
 */
function showLabelFor(busy: boolean): string {
  return busy ? 'Showing values…' : 'Show values';
}

/**
 * Show and Hide for one stored credential, outside the API credentials table:
 * the source credential dialog uses it for the credential it has picked.
 *
 * The values live in this component's state only, so closing the dialog puts
 * them away. Render it with `key={tokenId}`, so picking another credential
 * starts hidden rather than showing the first one's values under the second
 * one's name. Admins only: the route refuses anyone else, and the caller does
 * not render it for them.
 * @param props - Component props.
 * @param props.tokenId - The credential to show.
 * @param props.fields - The platform's fields, for labelling each value.
 */
export function StoredCredentialShow({ tokenId, fields }: { tokenId: string; fields: RevealField[] }) {
  const [values, setValues] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Declared in the component because it reads and sets this component's
  // state, which has no module-level form; the request itself is the
  // module-level `revealStoredCredentialValues`.
  const toggle = async () => {
    if (busy) {
      return;
    }
    if (values) {
      setValues(null);
      return;
    }
    setBusy(true);
    setError(null);
    const outcome = await revealStoredCredentialValues(tokenId);
    if (outcome.status === 'ok') {
      setValues(outcome.values);
    } else {
      setError(outcome.message);
    }
    setBusy(false);
  };

  return (
    <div className="space-y-1 font-mono text-xs text-muted-foreground" data-testid="stored-credential-show">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-6 px-1 font-sans aria-disabled:opacity-50"
        // Not `disabled`: a disabled button drops the keyboard user's focus to
        // the page while the values load. `toggle` ignores clicks instead,
        // and the label says the values are on their way.
        aria-disabled={busy}
        aria-expanded={values !== null}
        onClick={toggle}
      >
        {values ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        {showLabelFor(busy)}
      </Button>
      {values ? <RevealedCredentialValues fields={fields} values={values} /> : null}
      {error ? <p role="alert" className="font-sans text-destructive">{error}</p> : null}
    </div>
  );
}
