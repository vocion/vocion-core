/**
 * An end user's tap, as a workspace person reads it in the dashboard.
 *
 * A calling app's end user taps buttons as well as typing, and each tap that
 * made or ran a run is saved as a `tap` row (`services/chat/tapMessage.ts`).
 * It is drawn on the person's side as one small muted line ("Tapped
 * “Create ticket”"), never as a bubble of words, because they typed nothing.
 * What the tap did shows on the card itself and in Review.
 * @param props - The line.
 * @param props.line - The words, already translated (`Chat.tapped`).
 */
export function TapLine({ line }: { line: string }) {
  return (
    <div className="flex justify-end" data-testid="tap-line">
      <p className="max-w-2xl text-[12.5px] leading-snug break-words text-muted-foreground">{line}</p>
    </div>
  );
}
