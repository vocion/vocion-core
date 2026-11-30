'use client';

import type { TurnRecord } from '@/libs/chat/turnRecord';
import { ChevronRight } from 'lucide-react';
import { StatusDot } from '@/components/patterns';
import { RecordLifecycle } from '@/features/dashboard/objects/RecordLifecycle';
import { PreviewOpen } from '@/features/preview/PreviewOpen';

/**
 * "acceptance", "acceptance and summary", "3 fields".
 * @param fields - The field keys the version changed.
 */
function fieldsLine(fields: readonly string[]): string {
  const words = fields.map(f => f.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase());
  if (words.length === 0) {
    return 'fields';
  }
  if (words.length <= 2) {
    return words.join(' and ');
  }
  return `${words.length} fields`;
}

/**
 * THE MICROCARD — one line per record a turn filed or changed: its number
 * and title, then what the change wrote. The line opens the record in the
 * preview pane; the change opens the version it made.
 * @param props
 * @param props.record - The record, as the turn's event carries it.
 */
export function RecordMicrocard({ record }: { record: TurnRecord }) {
  const changed = !record.filed && record.change;
  return (
    <div className="group/microcard flex min-w-0 items-center gap-1.5 text-[13px]" data-testid="record-microcard" data-record-id={record.id}>
      <PreviewOpen recordRef={{ type: 'object', id: String(record.id) }} look="row" className="min-w-0 flex-1" testId="record-microcard-open">
        <span className="flex min-w-0 items-center gap-1.5 px-2 py-1">
          <StatusDot tone="neutral" label={<span className="text-foreground/70 tabular-nums">{record.code ?? `#${record.id}`}</span>} />
          <span className="min-w-0 truncate font-medium text-foreground">{record.title}</span>
          {!changed && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
        </span>
      </PreviewOpen>
      {/* Done from the list, without opening it: the record's own lifecycle, with Undo. */}
      {record.lifecycle && !changed && <RecordLifecycle record={{ type: 'object', id: String(record.id), label: record.title }} objectType={record.lifecycle.objectType} status={record.lifecycle.status} look="inline" />}
      {changed && (
        <PreviewOpen recordRef={{ type: 'record_history', id: record.change!.historyRef }} className="shrink-0 text-muted-foreground" testId="record-microcard-change">
          {`Changed ${fieldsLine(record.change!.fields)} · v${record.change!.version} ›`}
        </PreviewOpen>
      )}
    </div>
  );
}
