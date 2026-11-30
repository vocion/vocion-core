/**
 * A record a chat turn filed or changed, as the turn's typed `turn_records`
 * event carries it — the chat's microcard reads this, never the reply's words.
 */
export type TurnRecord = {
  id: number;
  /** What a person reads it by — FE-294 (`libs/codes.ts`). */
  code?: string;
  title: string;
  href: string;
  /** True when the turn made it; false when it changed an existing one. */
  filed: boolean;
  /** What the change wrote, from the version it made: which fields, the new version, the history ref (`record_history:<id>@<v>`). */
  change: { fields: string[]; version: number; historyRef: string } | null;
  /**
   * The record's own lifecycle, when its type moves the row (`libs/objects/rowLifecycle`): its type
   * slug and where it is, so the microcard can offer Done with Undo. Absent for a type with its own status.
   */
  lifecycle?: { objectType: string; status: string };
};
