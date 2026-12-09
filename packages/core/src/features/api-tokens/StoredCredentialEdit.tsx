'use client';

/**
 * Editing a stored connector credential in place, in one shape on both
 * surfaces that offer it: the API credentials table and a source's credential
 * dialog.
 *
 * The form opens with the stored values filled in, loaded through the same
 * admin-only, logged reveal that Show uses (`apiTokens.revealPlatformKey`), so
 * opening Edit is one reveal in the log. Secrets stay masked until the admin
 * asks to see one. Only the fields whose value changed are sent: a field left
 * alone keeps its stored value, and a field emptied is sent as an empty string,
 * which clears it (the server refuses that for a required field). Sending only
 * the changes is also what lets two admins edit different fields of one
 * credential at once without either undoing the other.
 *
 * The server side is `rotatePlatformCredential` in `services/ApiTokenService.ts`.
 * Loading the values and working out what changed is in
 * `storedCredentialValues.ts`; this file holds what both surfaces show: the
 * inputs, the line above them, and the loading and refusal lines.
 */

import type { Ref } from 'react';
import type { StoredValuesLoad } from './storedCredentialValues';
import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** One field of a credential, as the edit form needs it. */
export type EditableCredentialField = {
  name: string;
  label: string;
  /** Masked until the admin asks to see it. */
  secret: boolean;
  /** Whether the credential is complete without this value, so it may be emptied. */
  optional?: boolean;
  /** A sentence under the label, when the platform gives one. */
  help?: string;
};

/**
 * One input of a credential being edited, showing the admin's edit when they
 * touched the field and the stored value otherwise. A secret field is a
 * password box with its own Show toggle.
 * @param props - Component props.
 * @param props.inputId - The input's id, unique on the page.
 * @param props.field - The field.
 * @param props.value - The text to show.
 * @param props.onChange - Called with the field name and its new text.
 * @param props.inputRef - Attached to the input, when the form wants to focus it.
 * @param props.hintId - The id of the form's line about the stored values, on
 * the input that takes focus, so a screen reader reads it there.
 */
function StoredCredentialEditInput({ inputId, field, value, onChange, inputRef, hintId }: {
  inputId: string;
  field: EditableCredentialField;
  value: string;
  onChange: (fieldName: string, value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
  hintId?: string;
}) {
  const [shown, setShown] = useState(false);
  const masked = field.secret && !shown;
  const describedBy = [field.help ? `${inputId}-help` : null, hintId ?? null].filter(id => id !== null).join(' ');
  return (
    <div className="space-y-2">
      <Label htmlFor={inputId}>
        {field.label}
        {field.optional
          ? <span className="font-normal text-muted-foreground"> (optional)</span>
          : null}
      </Label>
      {field.help
        ? <p id={`${inputId}-help`} className="text-xs text-muted-foreground">{field.help}</p>
        : null}
      <div className="flex items-center gap-2">
        <Input
          id={inputId}
          ref={inputRef}
          type={masked ? 'password' : 'text'}
          value={value}
          onChange={event => onChange(field.name, event.target.value)}
          aria-describedby={describedBy === '' ? undefined : describedBy}
          // A vendor's key is not this site's login. Browsers ignore "off" on a
          // password field and offer to save it as one (MDN, "Turning off form
          // autocompletion"), so a secret says it is a new password, as
          // FieldsForm's secret inputs do, and the data-*ignore attributes
          // keep password managers from filling a saved password into it.
          autoComplete={field.secret ? 'new-password' : 'off'}
          spellCheck={false}
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore="true"
          className="font-mono"
        />
        {field.secret
          ? (
              <button
                type="button"
                aria-label={`${masked ? 'Show' : 'Hide'} ${field.label}`}
                onClick={() => setShown(!shown)}
                className="rounded-md border p-2 hover:bg-muted"
              >
                {masked ? <Eye className="size-4" aria-hidden="true" /> : <EyeOff className="size-4" aria-hidden="true" />}
              </button>
            )
          : null}
      </div>
    </div>
  );
}

/**
 * What the edit says above its inputs. Emptying a field to clear it is only
 * mentioned when some field may be emptied.
 * @param fields - The platform's fields.
 */
function storedValuesHint(fields: EditableCredentialField[]): string {
  if (fields.some(field => field.optional)) {
    return 'These are the stored values. Change what you need, and empty an optional field to clear it.';
  }
  return 'These are the stored values. Change what you need.';
}

/**
 * The attribute that marks the control holding focus while the stored values
 * load: the row's Edit button on API credentials, Cancel edit in the source
 * dialog. Put it on that control as `data-stored-edit-focus-holder=""`.
 */
const STORED_EDIT_FOCUS_HOLDER = 'data-stored-edit-focus-holder';

/**
 * Whether the first field should take focus when the stored values arrive:
 * only when focus is still where opening the edit left it (on the marked
 * control, or nowhere). Someone who tabbed on while the values loaded keeps
 * their place, rather than having it pulled back by a late answer.
 * @param active - The element focused when the fields appear.
 */
export function focusIsWaitingForFields(active: Element | null): boolean {
  return active === null || active === document.body || active.hasAttribute(STORED_EDIT_FOCUS_HOLDER);
}

/**
 * The inputs of a credential being edited, filled in with what it stores, and
 * the line above them.
 *
 * The first input takes focus when the inputs appear, which is once the stored
 * values have loaded, but only if focus is still where opening the edit left
 * it ({@link focusIsWaitingForFields}).
 *
 * Nothing is required in the browser: emptying a required field is refused by
 * the server with a sentence naming the field, which says more than the
 * browser's own bubble.
 * @param props - Component props.
 * @param props.idPrefix - Makes the input ids unique on the page.
 * @param props.fields - The platform's fields, in the order it asks for them.
 * @param props.loaded - The stored values the form opened with.
 * @param props.edits - The fields the admin touched, with their current text.
 * @param props.onChange - Called with a field name and its new text.
 */
export function StoredCredentialEditFields({ idPrefix, fields, loaded, edits, onChange }: {
  idPrefix: string;
  fields: EditableCredentialField[];
  loaded: Record<string, string>;
  edits: Record<string, string>;
  onChange: (fieldName: string, value: string) => void;
}) {
  const firstInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusIsWaitingForFields(document.activeElement)) {
      firstInputRef.current?.focus();
    }
  }, []);
  return (
    <div className="space-y-4">
      <p id={`${idPrefix}-hint`} className="text-xs text-muted-foreground">{storedValuesHint(fields)}</p>
      {fields.map((field, index) => (
        <StoredCredentialEditInput
          key={field.name}
          inputId={`${idPrefix}-${field.name}`}
          field={field}
          value={edits[field.name] ?? loaded[field.name] ?? ''}
          onChange={onChange}
          inputRef={index === 0 ? firstInputRef : undefined}
          // Focus lands on the first input and skips the line above it, which
          // says how to clear a field: read it with that input.
          hintId={index === 0 ? `${idPrefix}-hint` : undefined}
        />
      ))}
    </div>
  );
}

/**
 * Where loading the stored values has got to, while the inputs are not shown:
 * a line while they load, and the reason when they could not be read, with a
 * retry step only when the reason has no step of its own. Nothing once they
 * are ready.
 * @param props - Component props.
 * @param props.load - The load, from `useStoredCredentialValues`.
 */
export function StoredValuesStatus({ load }: { load: StoredValuesLoad }) {
  if (load.status === 'loading') {
    return <p className="text-sm text-muted-foreground" role="status">Loading the stored values…</p>;
  }
  if (load.status === 'refused') {
    return (
      <div role="alert" className="space-y-1 text-sm text-destructive">
        <p>{load.message}</p>
        {load.retryable ? <p>Cancel the edit, then open it again to retry.</p> : null}
      </div>
    );
  }
  return null;
}
