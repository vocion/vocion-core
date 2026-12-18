'use client';

import type { AgentOption, ChatMessage, ConversationAutonomy } from './types';
import type { FollowExclude } from '@/libs/chat/turnFollowups';
import { Quote } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { AgentMessage } from './AgentMessage';
import { ChatAgentsProvider } from './ChatAgents';
import { DecisionAnswerLine } from './decisions/DecisionAnswerLine';
import { SelectionToolbar } from './SelectionToolbar';
import { speakersOf } from './speakers';
import { TapLine } from './TapLine';
import { UserMessage } from './UserMessage';
import { useSelectionReply } from './useSelectionReply';
import { useThreadRecords } from './useThreadRecords';

/**
 * Message list (Phase C).
 *
 * Pure renderer over an array of `ChatMessage` values. Renders each
 * via `<UserMessage />` or `<AgentMessage />`. Slide-up animation
 * handled by parent via Tailwind utilities (the message components
 * themselves are unstyled at the wrapper level).
 *
 * Scrolling is STICK-TO-BOTTOM: while the user is at (or near) the
 * bottom, streaming updates keep the newest content in view with an
 * instant scroll — no per-token smooth animations fighting each other.
 * The moment the user touches the list or wheels up, auto-scroll
 * disengages and the stream stops moving the page; lifting the finger at the
 * bottom, or sending a new message, re-pins.
 */

export type MessageListProps = {
  messages: ChatMessage[];
  /** Speaker label rendered above each agent message. Passed through to AgentMessage. */
  agentName: string;
  /**
   * The surface's own agent — the workspace lead on the full-page chat, the
   * conversation's agent beside a document. A turn this agent spoke carries no
   * "via"; any other agent's turn is attributed to it (backlog 009).
   */
  ownAgentSlug?: string;
  /** The record the page beside the conversation is about: it refreshes itself, so a turn's follow chips leave it out. */
  pageRecord?: FollowExclude | null;
  /** The asks docked in this conversation: their card stands for them, so no turn draws a follow chip for one. */
  docked?: readonly FollowExclude[];
  /** Provided when streaming so the latest message scrolls into view. */
  streaming?: boolean;
  /** Live status line while streaming — rendered in the last agent message's work timeline. */
  activity?: string | null;
  /** Opens the Sources drawer when a message's "Sources · N" pill is clicked. */
  onShowSources?: (messageId?: number) => void;
  /** Re-asks a turn's question one effort level up (Dig deeper), by the turn's index. */
  onDigDeeper?: (index: number, level: 'quick' | 'standard' | 'deep') => void;
  /** Opens the Sources drawer focused on citation `[n]` when an inline marker is tapped. */
  onCitationClick?: (n: number, messageId?: number) => void;
  /**
   * Non-message content that lives in the transcript at a position (058):
   * the dock's guided review cards. `afterIndex` is the message the block
   * follows; -1 puts it before the first message. Blocks scroll with the
   * conversation and re-pin the view when they move, like a new message.
   */
  blocks?: Array<{ key: string; afterIndex: number; node: React.ReactNode }>;
  /** Persists a thumb + note on an assistant turn (0094). */
  onFeedback?: (messageId: number, rating: 'up' | 'down' | null, note?: string | null) => void | Promise<void>;
  /** How recommended actions in this thread behave (0094). */
  autonomy?: ConversationAutonomy;
  /** Opens an artifact a turn produced in the pane beside the conversation (0101). */
  onOpenArtifact?: (id: number) => void;
  /** Build it on a card a turn drew. */
  onBuildCard?: (card: import('./types').ChatMessageArtifact) => void;
  /** Sends a follow-up pill under the latest answer as the next message. */
  onSuggestion?: (s: import('@/libs/chat/suggestions').Suggestion) => void;
  /** The thread — stamped into a failed step's Copy details block. */
  conversationId?: number | null;
  /** The workspace's agents, so an attributed turn draws the specialist's `AgentDot`. */
  agents?: readonly AgentOption[];
};

/** How close to the bottom (px) still counts as "pinned". */
const PIN_THRESHOLD = 48;

/** No roster: the transcript draws no teammate avatars. */
const NO_AGENTS: readonly AgentOption[] = [];

export function MessageList({ messages, agentName, ownAgentSlug, streaming = false, activity, onShowSources, onDigDeeper, onCitationClick, blocks = [], onFeedback, autonomy, onOpenArtifact, onBuildCard, onSuggestion, conversationId, pageRecord, docked, agents }: MessageListProps) {
  const speakers = useMemo(() => speakersOf(messages, { slug: ownAgentSlug, name: agentName }, agents), [messages, ownAgentSlug, agentName, agents]);
  const t = useTranslations('Chat');
  // Message times read in the page's language (`/fr/...` draws "28 nov., 9:04").
  const locale = useLocale();
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Whether the view should follow the stream. A ref (not state): scroll
  // position changes must never themselves cause a re-render.
  const pinnedRef = useRef(true);
  // Highlight a passage → "Reply" quotes it on the next turn (`useSelectionReply`).
  const selection = useSelectionReply(containerRef);

  // A finger on the list. While it is down the stream never moves the page.
  const touchingRef = useRef(false);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || touchingRef.current) {
      return;
    }
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_THRESHOLD;
  }, []);

  // INTENT, not position, unpins. Waiting for a scroll event to say the person
  // moved lost the race on a phone: every streamed token re-pinned before the
  // drag had travelled 48px, so a person at the bottom trying to read could not
  // move at all (Chris, 2026-09-25: "it kept shifting back down"). A touch or
  // an upward wheel lets go at once; lifting the finger at the bottom re-pins.
  const onTouchStart = useCallback(() => {
    touchingRef.current = true;
    pinnedRef.current = false;
  }, []);
  const onTouchEnd = useCallback(() => {
    touchingRef.current = false;
    handleScroll();
  }, [handleScroll]);
  const onWheel = useCallback((e: React.WheelEvent) => {
    if (e.deltaY < 0) {
      pinnedRef.current = false;
    }
  }, []);

  // A new message was added (the user just sent), or a block moved — re-pin
  // and jump down.
  const blocksKey = blocks.map(b => `${b.key}@${b.afterIndex}`).join('|');
  useEffect(() => {
    pinnedRef.current = true;
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, blocksKey]);

  // Streaming content grew — follow it only while pinned. Instant, not
  // `smooth`: overlapping smooth animations are what made streaming look
  // choppy, and an instant scroll on already-visible growth is invisible.
  useEffect(() => {
    if (!pinnedRef.current || touchingRef.current) {
      return;
    }
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming, activity]);

  // Growth that is not a new message still moves the bottom: a card that
  // loads its status after it mounts, an image, a group that opens itself.
  // While pinned, the view follows ANY change in the column's height — on
  // 2026-09-25 a card landed and stayed half under the composer because only
  // `messages` changing could scroll.
  const columnRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const column = columnRef.current;
    const el = containerRef.current;
    if (!column || !el || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current && !touchingRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  const lastIdx = messages.length - 1;
  // WHAT THIS THREAD IS ABOUT, under the latest turn whatever it was about:
  // read from the records, so it survives a reload (Chris, 2026-09-30, #269).
  const threadRecords = useThreadRecords(conversationId, `${messages.length}:${streaming ? 1 : 0}`);
  const blocksAfter = (i: number) => blocks.filter(b => b.afterIndex === i).map(b => <div key={b.key}>{b.node}</div>);
  // What comes after the last message (the Decision waiting on them) sits on
  // the composer: a short thread leaves its space above the card, not below.
  const trailing = messages.length > 0 ? blocks.filter(b => b.afterIndex > lastIdx) : [];
  // The rhythm is the exchange: an answer sits close under the question it
  // answers, and the next question starts a little further down — one even
  // 32px between every message read as a list of equals, not a conversation.
  const gapAfter = (i: number) => (i === lastIdx ? '' : messages[i + 1]?.role === 'assistant' ? 'mb-6' : 'mb-10');
  return (
    <div ref={containerRef} onScroll={handleScroll} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd} onWheel={onWheel} className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-8 overflow-x-clip overflow-y-auto overscroll-y-contain px-4 pt-16 pb-6 sm:px-6">
      {selection.hit && (
        <SelectionToolbar
          x={selection.hit.x}
          y={selection.hit.y}
          width={selection.hit.width}
          actions={[{ label: 'Reply', icon: Quote, onClick: selection.reply }]}
          testId="transcript"
        />
      )}
      {/*
        One column edge. This container, the agent's prose and the composer
        used to cap at three different widths (4xl / 2xl / 3xl), so a reply
        stopped 224px short of the input box below it inside a container wider
        than both — which read as a ragged left gutter rather than a column.
        They are all 3xl now. The cap itself stays: a centred, measured reading
        column is the point, and the width freed up goes to the sources rail,
        which is the panel that actually needed it.
      */}
      {/* `min-w-0`: `max-w-3xl` is the reading MEASURE, i.e. a ceiling. Without
          it the column's min-content is that same 768px, and a grid or flex
          parent sized off min-content hands the transcript 768px on a 390px
          phone. */}
      <ChatAgentsProvider value={agents ?? NO_AGENTS}>
        <div ref={columnRef} className="mx-auto flex w-full max-w-3xl min-w-0 flex-1 flex-col">
          <div className="space-y-8">
            {blocksAfter(-1)}
            {messages.map((msg, i) => (
              // A turn arrives by fading in and rising 4px (`.turn-enter`).
              <div key={i} className={`turn-enter space-y-8 ${gapAfter(i)}`}>
                {msg.role === 'user'
                  ? (
                // A card's answer has no words: it is drawn as the receipt
                // it is. Typed words that answered keep their bubble.
                      <>
                        {/* An answered Decision IS the person's turn: one bubble,
                          the question small and their answer under it — the
                          typed words too, when they answered in the composer. */}
                        {msg.tap
                          ? <TapLine line={t('tapped', { label: msg.tap.label })} />
                          : msg.decisionAnswer
                            ? <DecisionAnswerLine answer={msg.decisionAnswer} typed={msg.decisionAnswer.via === 'composer' ? msg.content : null} />
                            : <UserMessage content={msg.content} attachments={msg.attachments} timestamp={msg.createdAt} locale={locale} />}
                      </>
                    )
                  : (
                      <HandedTo line={msg.routing?.decidedBy === 'handoff' && msg.agentName ? t('handed_to', { name: msg.agentName }) : null} reason={msg.routing?.reason}>
                        <AgentMessage
                          message={msg}
                          timestamp={msg.createdAt}
                          locale={locale}
                          agentName={agentName}
                          // A routed turn (`@agent`, `/search`, a delegation) is
                          // attributed, never re-identified: "via <specialist>" (§9.10)
                          // — from the turn's stamped agent, not a guess (backlog 009).
                          // The turn opens with its speaker's avatar and name only
                          // when the speaker changes to a teammate; the same
                          // speaker's next turns keep the quiet mark (`speakers.ts`).
                          via={speakers[i]?.opener ? t('via', { name: speakers[i]!.opener!.name }) : undefined}
                          opener={speakers[i]?.opener ?? undefined}
                          writer={speakers[i]?.speaker ?? undefined}
                          viaReason={msg.routing?.reason}
                          streaming={streaming && i === lastIdx}
                          activity={i === lastIdx ? activity : undefined}
                          onShowSources={onShowSources}
                          onDigDeeper={onDigDeeper && !streaming ? level => onDigDeeper(i, level) : undefined}
                          onCitationClick={onCitationClick}
                          onFeedback={onFeedback}
                          autonomy={autonomy}
                          onOpenArtifact={onOpenArtifact}
                          onBuildCard={onBuildCard}
                          conversationId={conversationId}
                          pageRecord={pageRecord}
                          docked={docked}
                          latest={i === lastIdx}
                          onSuggestion={onSuggestion}
                          threadRecords={i === lastIdx ? threadRecords : undefined}
                        />
                      </HandedTo>
                    )}
                {blocksAfter(i)}
              </div>
            ))}
            {messages.length === 0 && blocks.filter(b => b.afterIndex > -1).map(b => <div key={b.key}>{b.node}</div>)}
          </div>
          {trailing.length > 0 && (
            <div className="mt-auto space-y-8 pt-8" data-testid="thread-trailing">
              {trailing.map(b => <div key={b.key}>{b.node}</div>)}
            </div>
          )}
        </div>
      </ChatAgentsProvider>
    </div>
  );
}

/**
 * A thread handed to another team's agent says so once, in one quiet line
 * right above that agent's answer (`routeFollowUp`, `decidedBy: 'handoff'`):
 * "Handing this to SEO strategist". The reason is on hover. Anything else is
 * the answer alone.
 * @param props - The line and the answer.
 * @param props.line - The words, or null when the thread was not handed over.
 * @param props.reason - Why it was handed over.
 * @param props.children - The answer.
 */
function HandedTo({ line, reason, children }: { line: string | null; reason?: string; children: React.ReactNode }) {
  if (!line) {
    return children;
  }
  return (
    <div className="space-y-2">
      <p className="text-[12.5px] text-muted-foreground" data-testid="handoff-line" title={reason}>{line}</p>
      {children}
    </div>
  );
}
