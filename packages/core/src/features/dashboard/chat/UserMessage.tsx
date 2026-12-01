'use client';

import type { ChatAttachment } from './types';
import { FileText, Image as ImageIcon } from 'lucide-react';
import { useState } from 'react';
import { ImageLightbox } from './ImageLightbox';
import { formatMessageTime } from './messageTime';

/**
 * User message bubble (Phase C).
 *
 * Right-aligned soft bubble — a ground, no border — with preserved whitespace,
 * set at the answer's 15px so the two sides read as one conversation. No avatar,
 * no "You" label — right alignment IS the identity ("insert quarter,
 * shoot aliens": the transcript needs no decoration to be read).
 *
 * Long content — a message that carried pasted material — clamps to a
 * readable height with its own expand, so the instruction stays the thing
 * the transcript shows (032 §2.1 rule 5).
 */

export type UserMessageProps = {
  content: string;
  /** Files the person attached — an image thumbnail or a named document, above the text. */
  attachments?: ChatAttachment[];
  /** When it was sent (epoch ms), shown quietly under the bubble (`messageTime.ts`); nothing when unknown. */
  timestamp?: number;
  /** The app's language (`useLocale()`, e.g. `fr`), so the time reads in the language of the page around it. Defaults to the browser's. */
  locale?: string;
};

/** Messages longer than this clamp behind a Show more control. */
const CLAMP_THRESHOLD = 600;

export function UserMessage({ content, attachments = [], timestamp, locale }: UserMessageProps) {
  const [expanded, setExpanded] = useState(false);
  const { quote, body } = splitQuote(content);
  const long = body.length > CLAMP_THRESHOLD;
  return (
    <div className="flex flex-col items-end gap-1" data-testid="user-message">
      {/* `break-words`: a message carries whatever was pasted into it, and a
          200-character URL with no space in it is a single unbreakable word.
          `whitespace-pre-wrap` alone keeps the person's line breaks but will
          not break that word, so the bubble grew past the transcript. */}
      <div className="max-w-2xl rounded-[18px] rounded-br-md bg-muted/60 px-4 py-2.5 text-left text-[15px] leading-[1.55] break-words whitespace-pre-wrap">
        {/* What was attached is part of what was said: an image shows itself,
            a document shows its name. An image opens over the conversation; a document opens the artifact (authenticated). */}
        {attachments.length > 0 && (
          <div data-testid="message-attachments" className="mb-2 flex flex-wrap gap-2">
            {attachments.map(a => (a.kind === 'image'
              ? (
                  <ImageLightbox key={a.id} url={a.url} title={a.title} />
                )
              : (
                  <a key={a.id} href={a.url} target="_blank" rel="noreferrer" className="inline-flex max-w-72 items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground/85 no-underline transition hover:bg-surface-hover">
                    {a.contentType.startsWith('image/') ? <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                    <span className="truncate">{a.title}</span>
                    <span className="shrink-0 text-muted-foreground">{formatBytes(a.bytes)}</span>
                  </a>
                )))}
          </div>
        )}
        {quote && (
          <blockquote data-testid="message-quote" className="mb-1.5 border-l-2 border-foreground/30 pl-2.5 text-muted-foreground italic">
            {quote}
          </blockquote>
        )}
        {long && !expanded ? `${body.slice(0, CLAMP_THRESHOLD)}…` : body}
        {long && (
          <button
            type="button"
            onClick={() => setExpanded(v => !v)}
            className="mt-1 block text-xs font-medium text-muted-foreground underline underline-offset-2 transition hover:text-foreground"
          >
            {expanded ? 'Show less' : 'Show more'}
          </button>
        )}
      </div>
      {timestamp !== undefined && (
        <span data-testid="message-time" className="px-1 text-xs text-muted-foreground tabular-nums">{formatMessageTime(timestamp, { locale })}</span>
      )}
    </div>
  );
}

/**
 * "12 KB", "3.4 MB" — a size a person reads, never a byte count.
 * @param n - Bytes.
 */
export function formatBytes(n: number): string {
  if (n < 1024) {
    return `${n} B`;
  }
  if (n < 1024 * 1024) {
    return `${Math.round(n / 1024)} KB`;
  }
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A message that opens with a highlighted passage (`> …` lines,
 * `quoteThenAsk`) shows it as a quote above what was asked.
 * @param content - The message.
 */
export function splitQuote(content: string): { quote: string | null; body: string } {
  const lines = content.split('\n');
  let n = 0;
  while (n < lines.length && lines[n]!.startsWith('> ')) {
    n++;
  }
  if (n === 0) {
    return { quote: null, body: content };
  }
  return { quote: lines.slice(0, n).map(l => l.slice(2)).join('\n'), body: lines.slice(n).join('\n').trim() };
}
