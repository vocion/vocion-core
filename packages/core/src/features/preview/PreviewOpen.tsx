'use client';

import type { RecordRef } from '@/services/chat/pageContext';
import { useOpenPreviewRef, usePreviewOpener } from '@/features/preview/previewState';
import { previewKey } from '@/libs/preview/types';
import { cn } from '@/utils/Helpers';

/**
 * OPEN THE REST, IN THE PANE. A trigger that opens one record in the one
 * preview pane (`features/preview`) — a side panel at a desk, a bottom sheet
 * on a phone, `?preview=` in the URL so it is linkable and Back closes it.
 * This is only the trigger; there is no second drawer.
 */

const LOOK = {
  link: 'text-[13px] text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground hover:decoration-foreground',
  row: 'block w-full min-w-0 rounded-md text-left hover:bg-surface-hover',
} as const;

/**
 * A button that opens one preview.
 * @param props
 * @param props.recordRef - What to open.
 * @param props.look - How the trigger is drawn.
 * @param props.className - Extra classes.
 * @param props.children - The label.
 * @param props.testId - Its test id.
 */
export function PreviewOpen(props: { recordRef: Pick<RecordRef, 'type' | 'id'>; look?: keyof typeof LOOK; className?: string; children: React.ReactNode; testId?: string }) {
  const open = usePreviewOpener(props.recordRef);
  const active = useOpenPreviewRef();
  const isOpen = active !== null && previewKey(active) === previewKey(props.recordRef);
  return (
    <button
      type="button"
      onClick={open}
      aria-expanded={isOpen}
      data-testid={props.testId}
      data-preview-key={previewKey(props.recordRef)}
      className={cn(LOOK[props.look ?? 'link'], isOpen && 'text-foreground', props.className)}
    >
      {props.children}
    </button>
  );
}
