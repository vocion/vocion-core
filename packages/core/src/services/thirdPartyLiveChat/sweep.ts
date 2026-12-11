/**
 * The third-party live chat sweep (`live-chat.sweep`, every two minutes): end chats past
 * their timeouts, fail starts that never finished, fail messages a crash left
 * pending, and close on the provider every conversation still owed a close.
 *
 * Built for volume (AG-3688, decided with Drew on 8 Dec 2026):
 *
 * - IT NEVER ASKS A PROVIDER ABOUT AN OPEN CHAT. Rep replies and the rep
 *   closing a chat arrive by webhook (`webhook.ts`), and both timeouts are
 *   measured from our own rows, so a run with nothing to close makes no call
 *   at all, however many chats are open.
 * - THE DATABASE WORK IS A FEW STATEMENTS, NOT A LOOP. Each timeout is one
 *   `UPDATE ... RETURNING` over every chat it applies to, using the minutes
 *   each chat copied from its source when it started. There is no cap on how
 *   many chats a run looks at.
 * - THE ONLY OUTBOUND CALL IS THE CLOSE, once per ended chat, through the
 *   chat's own provider, after a note to the rep on its first try when the
 *   chat ended on Vocion's side (the person, idle, no rep; `close.ts`). A provider with a bulk close gets batches;
 *   otherwise closes run in parallel, at most `thirdPartyLiveChat.concurrency` at once
 *   per source (the provider's default, 5 for Zendesk) and
 *   {@link MAX_CLOSES_AT_ONCE} across all sources.
 * - IT IS BOUNDED. One sweep at a time (an advisory lock; a run that finds it
 *   held does nothing). New closes start only within {@link SWEEP_BUDGET_MS},
 *   and the rest wait for the next run. A source that does not answer, refuses
 *   its key or rate limits the account (`source_failing`) gets no more calls
 *   this run; a limit on one conversation (`try_again`) holds up only its chat.
 * - IT REPORTS WHAT TUNES IT. Each run that did anything logs one line with its
 *   counts, the close calls' count, median and longest time, and how many were
 *   answered 429, so both caps can be set from real numbers.
 *
 * Every state change is a conditional update on the state it expects, so a
 * chat a request or a webhook changes mid-sweep is never changed twice.
 */
import type { ThirdPartyLiveChatDeps } from './chats';
import type { ChatToClose, CloseTry } from './close';
import type { ConnectedThirdPartyLiveChatSource } from './sources';
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { withAdvisoryLock } from '@/libs/advisoryLock';
import { db } from '@/libs/DB';
import { logger } from '@/libs/Logger';
import { listThirdPartyLiveChatProviders } from '@/libs/thirdPartyLiveChat/registry';
import { MAX_THIRD_PARTY_LIVE_CHAT_CONCURRENCY, MIN_THIRD_PARTY_LIVE_CHAT_MINUTES } from '@/libs/thirdPartyLiveChat/settings';
import { thirdPartyLiveChatMessageSchema, thirdPartyLiveChatSchema } from '@/models/Schema';
import { CLOSED_STATES, nowOf, thirdPartyLiveChatLogDetail } from './chats';
import { closeManyOnProvider, closeOnProvider } from './close';
import { connectThirdPartyLiveChatSource, thirdPartyLiveChatSourceOfChat } from './sources';
import { ABANDONED_START_SENTENCE, MAY_HAVE_SENT_SENTENCE } from './thirdPartyLiveChat';

/**
 * The most close calls in flight at once, across every source. One number with
 * the most a source's YAML may ask for: a source may use the whole run's cap,
 * never more.
 */
const MAX_CLOSES_AT_ONCE = MAX_THIRD_PARTY_LIVE_CHAT_CONCURRENCY;
/**
 * How long a sweep may keep starting close calls. The schedule runs every two
 * minutes; stopping at 90 seconds keeps runs from piling up when a provider is
 * slow. Calls already started finish.
 */
const SWEEP_BUDGET_MS = 90_000;
/** Held while a sweep runs, so two never run at once (`libs/advisoryLock.ts`). */
const SWEEP_LOCK = 'live-chat-sweep';
/**
 * How often a failing close is tried again. Each failure is logged, and a key
 * that is wrong or a source that is gone will not fix itself between two runs.
 */
const CLOSE_RETRY_MS = 10 * 60_000;
/**
 * A close still failing this long after the chat ended is given up
 * (`gave_up`): the source or its key is gone, or the provider keeps failing.
 */
const CLOSE_GIVE_UP_MS = 7 * 24 * 60 * 60_000;
/**
 * A chat not yet opened for reps this long after it was made was cut off
 * mid-start (a crash, a deploy), at the least. A provider whose start can take
 * longer under the most patient retry policy the YAML allows sets a longer
 * window (`longestStartMs`), so a start still running is never failed.
 */
const ABANDONED_START_MS = 5 * 60_000;
/**
 * A user message still `pending` this long after it was stored was cut off
 * mid-send: the sweep marks it failed, so the poll cursor, which waits on
 * pending messages, moves on. This is the floor: a provider whose send (or
 * start, which posts the first message) can take longer under the most
 * patient retry policy the YAML allows sets a longer window
 * ({@link stuckPendingMs}), so a send still running is never failed.
 */
const STUCK_PENDING_MS = 5 * 60_000;
/** The most chat ids one log line lists. */
const MAX_LOGGED_CHAT_IDS = 50;

export type ThirdPartyLiveChatSweepResult = {
  /** True when another sweep held the lock, so this one did nothing. */
  skipped: boolean;
  /** Connected chats ended after `idle_minutes` without a message. */
  endedIdle: number;
  /** Waiting chats ended after `waiting_minutes` without a rep reply. */
  endedNoRep: number;
  /** Starts that never finished opening, failed. */
  failedStarts: number;
  /** User messages cut off mid-send and marked failed. */
  stuckMessagesFailed: number;
  /** Closes stamped `gave_up`: still failing seven days after their chat ended. */
  closesGivenUp: number;
  /** Closes owed this run: chats ended this run plus failed ones due a retry. */
  closesOwed: number;
  closed: number;
  alreadyGone: number;
  /** Closes the provider refused in a way it would repeat; a rep may still hold the conversation. */
  closesRefused: number;
  /** Closes that failed and will be tried again. */
  closeErrors: number;
  /** Owed closes not tried this run: the budget ran out or their source was failing. */
  closesDeferred: number;
  /** Close calls made (a bulk close is one call). */
  closeCalls: number;
  closeMedianMs: number | null;
  closeLongestMs: number | null;
  /** 429 answers to this run's close calls, the ones a retry inside a call got past included. */
  rateLimited: number;
};

/**
 * Run the sweep, unless another holds the lock, and log what it did.
 * @param deps - Injected for tests.
 */
export async function runThirdPartyLiveChatSweep(deps: ThirdPartyLiveChatDeps = {}): Promise<ThirdPartyLiveChatSweepResult> {
  const locked = await withAdvisoryLock(SWEEP_LOCK, () => sweepUnderLock(deps));
  if (!locked.ran) {
    return { ...emptySweepResult(), skipped: true };
  }
  logSweep(locked.value);
  return locked.value;
}

/** A sweep result with nothing counted yet. */
function emptySweepResult(): ThirdPartyLiveChatSweepResult {
  return {
    skipped: false,
    endedIdle: 0,
    endedNoRep: 0,
    failedStarts: 0,
    stuckMessagesFailed: 0,
    closesGivenUp: 0,
    closesOwed: 0,
    closed: 0,
    alreadyGone: 0,
    closesRefused: 0,
    closeErrors: 0,
    closesDeferred: 0,
    closeCalls: 0,
    closeMedianMs: null,
    closeLongestMs: null,
    rateLimited: 0,
  };
}

/**
 * One line when the run did or owed anything: a warning when a close failed,
 * was refused or was given up, otherwise info. A run with nothing to do logs nothing.
 * @param result - The run's counts.
 */
function logSweep(result: ThirdPartyLiveChatSweepResult): void {
  if (result.closeErrors + result.closesRefused + result.closesGivenUp > 0) {
    logger.warn('third-party live chat sweep finished with close failures', { ...result });
    return;
  }
  if (result.endedIdle + result.endedNoRep + result.failedStarts + result.stuckMessagesFailed + result.closesOwed > 0) {
    logger.info('third-party live chat sweep', { ...result });
  }
}

/**
 * The sweep's work, run while it holds the lock.
 * @param deps - Injected for tests.
 */
async function sweepUnderLock(deps: ThirdPartyLiveChatDeps): Promise<ThirdPartyLiveChatSweepResult> {
  const now = nowOf(deps);
  const result = emptySweepResult();
  result.closesGivenUp = await giveUpOldCloses(now);
  result.endedIdle = await endIdleChats(now);
  result.endedNoRep = await endUnansweredChats(now);
  result.failedStarts = await failAbandonedStarts(now);
  result.stuckMessagesFailed = await failStuckMessages(now);
  await closeOwedConversations(now, result, deps);
  return result;
}

/**
 * Stamp `gave_up` on every close still owed seven days after its chat ended,
 * and log which.
 * @param now - The sweep's time.
 */
async function giveUpOldCloses(now: Date): Promise<number> {
  const givenUp = await db.update(thirdPartyLiveChatSchema)
    .set({ providerClosedAt: now, providerCloseOutcome: 'gave_up', updatedAt: now })
    .where(and(
      inArray(thirdPartyLiveChatSchema.state, [...CLOSED_STATES]),
      isNull(thirdPartyLiveChatSchema.providerClosedAt),
      isNotNull(thirdPartyLiveChatSchema.providerConversationId),
      lt(thirdPartyLiveChatSchema.endedAt, new Date(now.getTime() - CLOSE_GIVE_UP_MS)),
    ))
    .returning({ id: thirdPartyLiveChatSchema.id });
  if (givenUp.length > 0) {
    logger.warn('third-party live chat closes on the provider given up after seven days of failures; a rep may still hold these conversations', {
      count: givenUp.length,
      chatIds: givenUp.slice(0, MAX_LOGGED_CHAT_IDS).map(idOf),
    });
  }
  return givenUp.length;
}

/**
 * End every connected chat with no message either way for its own
 * `idle_minutes`. The constant five-minute bound gives the partial index on
 * `last_activity_at` a range to scan (no chat's window is shorter, since only
 * validated settings write `idle_minutes`, so it never leaves out a chat that
 * is due); each chat's own `idle_minutes` is then
 * checked row by row.
 * @param now - The sweep's time.
 */
async function endIdleChats(now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const ended = await db.update(thirdPartyLiveChatSchema)
    .set({ state: 'ended', endedReason: 'idle', endedAt: now, updatedAt: now })
    .where(and(
      eq(thirdPartyLiveChatSchema.state, 'connected'),
      lt(thirdPartyLiveChatSchema.lastActivityAt, new Date(now.getTime() - MIN_THIRD_PARTY_LIVE_CHAT_MINUTES * 60_000)),
      sql`${thirdPartyLiveChatSchema.lastActivityAt} < ${nowIso}::timestamp - ${thirdPartyLiveChatSchema.idleMinutes} * interval '1 minute'`,
    ))
    .returning({ id: thirdPartyLiveChatSchema.id });
  return ended.length;
}

/**
 * End every waiting chat no rep answered within its own `waiting_minutes` of
 * being made, whatever the end user wrote meanwhile (reason `no_rep`, so
 * reports can count unanswered chats). A chat still opening is left to
 * {@link failAbandonedStarts}.
 * @param now - The sweep's time.
 */
async function endUnansweredChats(now: Date): Promise<number> {
  const nowIso = now.toISOString();
  const ended = await db.update(thirdPartyLiveChatSchema)
    .set({ state: 'ended', endedReason: 'no_rep', endedAt: now, updatedAt: now })
    .where(and(
      eq(thirdPartyLiveChatSchema.state, 'waiting'),
      isNotNull(thirdPartyLiveChatSchema.providerOpenedAt),
      lt(thirdPartyLiveChatSchema.createdAt, new Date(now.getTime() - MIN_THIRD_PARTY_LIVE_CHAT_MINUTES * 60_000)),
      sql`${thirdPartyLiveChatSchema.createdAt} < ${nowIso}::timestamp - ${thirdPartyLiveChatSchema.waitingMinutes} * interval '1 minute'`,
    ))
    .returning({ id: thirdPartyLiveChatSchema.id });
  return ended.length;
}

/**
 * Fail every chat that never finished opening on its provider, once the
 * longest start any provider can take has passed. A conversation the start
 * did make is closed with the other owed closes.
 * @param now - The sweep's time.
 */
async function failAbandonedStarts(now: Date): Promise<number> {
  const failed = await db.update(thirdPartyLiveChatSchema)
    .set({ state: 'failed', lastError: ABANDONED_START_SENTENCE, endedAt: now, updatedAt: now })
    .where(and(
      eq(thirdPartyLiveChatSchema.state, 'waiting'),
      isNull(thirdPartyLiveChatSchema.providerOpenedAt),
      lt(thirdPartyLiveChatSchema.createdAt, new Date(now.getTime() - abandonedStartMs())),
    ))
    .returning({ id: thirdPartyLiveChatSchema.id });
  return failed.length;
}

/** How old an unopened chat must be before it counts as abandoned: the longest any registered provider's start can take, and never under five minutes. */
export function abandonedStartMs(): number {
  let longest = ABANDONED_START_MS;
  for (const provider of listThirdPartyLiveChatProviders()) {
    longest = Math.max(longest, provider.longestStartMs);
  }
  return longest;
}

/**
 * How old a `pending` user message must be before it counts as cut off: the
 * longest any registered provider's send, or start (which posts the first
 * message), can take, and never under five minutes.
 */
export function stuckPendingMs(): number {
  let longest = STUCK_PENDING_MS;
  for (const provider of listThirdPartyLiveChatProviders()) {
    longest = Math.max(longest, provider.longestSendMs, provider.longestStartMs);
  }
  return longest;
}

/**
 * Mark failed every user message a crash left `pending`, saying it may have arrived.
 * @param now - The sweep's time.
 */
async function failStuckMessages(now: Date): Promise<number> {
  const stuck = await db.update(thirdPartyLiveChatMessageSchema)
    .set({ status: 'failed', lastError: MAY_HAVE_SENT_SENTENCE })
    .where(and(eq(thirdPartyLiveChatMessageSchema.status, 'pending'), lt(thirdPartyLiveChatMessageSchema.createdAt, new Date(now.getTime() - stuckPendingMs()))))
    .returning({ id: thirdPartyLiveChatMessageSchema.id });
  return stuck.length;
}

/** One chat owed a close, with its conversation. */
type OwedClose = { chat: ChatToClose; conversationId: string };

/** One source's owed closes, split into calls, worked through by its own workers. */
type SourceQueue = {
  /** Null when the source could not be read or has no usable credential; its closes are counted as deferred and left. */
  source: ConnectedThirdPartyLiveChatSource | null;
  /** Each entry is one call: a single close, or one bulk close. */
  calls: OwedClose[][];
  /** The next call to start. */
  next: number;
  /** Set when a close answered `source_failing`: no more calls to this source this run. */
  failing: boolean;
};

/** What every worker of one run shares. */
type CloseRun = {
  deps: ThirdPartyLiveChatDeps;
  wallClock: () => number;
  deadline: number;
  slots: CloseSlots;
  result: ThirdPartyLiveChatSweepResult;
  /** Each close call's time, in ms. */
  timings: number[];
};

/**
 * A count of free slots for close calls across all sources, so no more than
 * {@link MAX_CLOSES_AT_ONCE} are in flight at once. `mapWithConcurrency`
 * (`libs/concurrency.ts`) caps one list; the sweep needs two caps at once, one
 * per source and one across them, so it holds a slot from here for each call.
 */
class CloseSlots {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(count: number) {
    this.free = count;
  }

  /** Wait for a free slot and take it. */
  acquire(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    // A Promise's executor has no module-level form: it is how a waiter gets its resolve.
    return new Promise(resolve => this.waiting.push(resolve));
  }

  /** Give a slot back, to the longest waiter when there is one. */
  release(): void {
    const next = this.waiting.shift();
    if (next) {
      next();
      return;
    }
    this.free += 1;
  }
}

/**
 * Close every conversation still owed a close: chats whose close was never
 * tried (`updated_at` still equals `ended_at`, since every try stamps a later
 * time: chats ended this run, and ones an earlier run's budget or a failing
 * source left untried) and failed closes whose retry spacing has passed, oldest
 * first. Grouped by source, so each source's credential is read once and its
 * own concurrency applies.
 * @param now - The sweep's time.
 * @param result - Counters, updated in place.
 * @param deps - Injected for tests.
 */
async function closeOwedConversations(now: Date, result: ThirdPartyLiveChatSweepResult, deps: ThirdPartyLiveChatDeps): Promise<void> {
  const owed = await db
    .select({
      id: thirdPartyLiveChatSchema.id,
      orgId: thirdPartyLiveChatSchema.orgId,
      sourceSlug: thirdPartyLiveChatSchema.sourceSlug,
      provider: thirdPartyLiveChatSchema.provider,
      providerConversationId: thirdPartyLiveChatSchema.providerConversationId,
      endedReason: thirdPartyLiveChatSchema.endedReason,
      state: thirdPartyLiveChatSchema.state,
      updatedAt: thirdPartyLiveChatSchema.updatedAt,
      endedAt: thirdPartyLiveChatSchema.endedAt,
    })
    .from(thirdPartyLiveChatSchema)
    .where(and(
      inArray(thirdPartyLiveChatSchema.state, [...CLOSED_STATES]),
      isNull(thirdPartyLiveChatSchema.providerClosedAt),
      isNotNull(thirdPartyLiveChatSchema.providerConversationId),
      or(lt(thirdPartyLiveChatSchema.updatedAt, new Date(now.getTime() - CLOSE_RETRY_MS)), lte(thirdPartyLiveChatSchema.updatedAt, thirdPartyLiveChatSchema.endedAt)),
    ))
    .orderBy(asc(thirdPartyLiveChatSchema.updatedAt), asc(thirdPartyLiveChatSchema.id));
  result.closesOwed = owed.length;
  if (owed.length === 0) {
    return;
  }

  const queues: SourceQueue[] = [];
  for (const group of groupBySource(owed).values()) {
    queues.push(await queueFor(group, deps));
  }
  const wallClock = deps.wallClock ?? Date.now;
  const run: CloseRun = { deps, wallClock, deadline: wallClock() + SWEEP_BUDGET_MS, slots: new CloseSlots(MAX_CLOSES_AT_ONCE), result, timings: [] };
  const workers: Array<Promise<void>> = [];
  for (const queue of queues) {
    const workerCount = queue.source ? Math.min(queue.source.settings.concurrency, queue.calls.length) : 0;
    for (let worker = 0; worker < workerCount; worker += 1) {
      workers.push(closeWorker(run, queue));
    }
  }
  await Promise.all(workers);

  for (const queue of queues) {
    for (const call of queue.calls.slice(queue.next)) {
      result.closesDeferred += call.length;
    }
  }
  result.closeCalls = run.timings.length;
  result.closeMedianMs = medianOf(run.timings);
  result.closeLongestMs = longestOf(run.timings);
  result.rateLimited = rateLimitedAnswersOf(queues);
}

/**
 * The 429 answers every source's connection had this run.
 * @param queues - The run's source queues.
 */
function rateLimitedAnswersOf(queues: SourceQueue[]): number {
  let answered = 0;
  for (const queue of queues) {
    answered += queue.source?.connection?.rateLimitedAnswers() ?? 0;
  }
  return answered;
}

/**
 * The largest of some numbers, or null when there are none.
 * @param values - The numbers.
 */
function longestOf(values: number[]): number | null {
  let longest: number | null = null;
  for (const value of values) {
    longest = longest === null ? value : Math.max(longest, value);
  }
  return longest;
}

/**
 * The owed closes by source (workspace, slug and provider), in their order.
 * @param owed - The chats.
 */
function groupBySource(owed: ChatToClose[]): Map<string, OwedClose[]> {
  const groups = new Map<string, OwedClose[]>();
  for (const chat of owed) {
    if (!chat.providerConversationId) {
      continue;
    }
    const key = `${chat.orgId}\n${chat.sourceSlug}\n${chat.provider}`;
    const group = groups.get(key) ?? [];
    group.push({ chat, conversationId: chat.providerConversationId });
    groups.set(key, group);
  }
  return groups;
}

/**
 * One source's queue: its connection, made once, and its closes split into
 * calls (batches of the provider's bulk size when it has a bulk close, else
 * one each). A source that cannot be read leaves its closes for a later run.
 * @param group - The source's owed closes; all share one source.
 * @param deps - Injected for tests.
 */
async function queueFor(group: OwedClose[], deps: ThirdPartyLiveChatDeps): Promise<SourceQueue> {
  const first = group[0]!.chat;
  let source: ConnectedThirdPartyLiveChatSource | null = null;
  try {
    const found = await thirdPartyLiveChatSourceOfChat(first);
    if (found) {
      source = await connectThirdPartyLiveChatSource(found, deps);
    } else {
      logger.warn('third-party live chat closes skipped: the chats\' provider is not registered; a later run will retry', { orgId: first.orgId, sourceSlug: first.sourceSlug, provider: first.provider, count: group.length });
    }
  } catch (err) {
    logger.warn('third-party live chat closes skipped: the source could not be read; a later run will retry', { orgId: first.orgId, sourceSlug: first.sourceSlug, count: group.length, error: thirdPartyLiveChatLogDetail(err) });
  }
  if (source && !source.connection) {
    // One line for the source, not one per chat: every close would fail the same way.
    logger.warn('third-party live chat closes skipped: the source has no usable credential; a later run will retry', { orgId: first.orgId, sourceSlug: first.sourceSlug, count: group.length, problem: source.problem });
    source = null;
  }
  const batchSize = source?.connection?.closeMany ? Math.max(1, source.provider.maxPerBulkClose) : 1;
  const calls: OwedClose[][] = [];
  for (let start = 0; start < group.length; start += batchSize) {
    calls.push(group.slice(start, start + batchSize));
  }
  return { source, calls, next: 0, failing: false };
}

/**
 * One worker on one source: take the source's next call while the run has
 * time and the source is not failing, holding one of the run's slots for each.
 * A source gets as many workers as its concurrency, so that is how many of its
 * calls are in flight at once.
 * @param run - The run.
 * @param queue - The source's queue.
 */
async function closeWorker(run: CloseRun, queue: SourceQueue): Promise<void> {
  for (;;) {
    await run.slots.acquire();
    try {
      const call = queue.calls[queue.next];
      if (!call || !queue.source || queue.failing || run.wallClock() > run.deadline) {
        return;
      }
      queue.next += 1;
      await closeCall(run, queue, queue.source, call);
    } finally {
      run.slots.release();
    }
  }
}

/**
 * Make one close call (one chat, or one bulk batch), time it, and count how
 * each chat in it went.
 * @param run - The run.
 * @param queue - The source's queue, marked failing when the provider says so.
 * @param source - The source, connected.
 * @param call - The chats in this call.
 */
async function closeCall(run: CloseRun, queue: SourceQueue, source: ConnectedThirdPartyLiveChatSource, call: OwedClose[]): Promise<void> {
  const started = run.wallClock();
  let tries: CloseTry[];
  try {
    tries = call.length === 1 && !source.connection?.closeMany
      ? [await closeOnProvider(call[0]!.chat, call[0]!.conversationId, source, run.deps)]
      : await closeManyOnProvider(call, source, run.deps);
  } catch (err) {
    // The database failed while settling; the closes are owed still.
    run.result.closeErrors += call.length;
    logger.warn('third-party live chat close could not be recorded; a later run will retry', { orgId: call[0]!.chat.orgId, sourceSlug: call[0]!.chat.sourceSlug, error: thirdPartyLiveChatLogDetail(err) });
    return;
  } finally {
    run.timings.push(run.wallClock() - started);
  }
  for (const attempt of tries) {
    countTry(run.result, attempt);
    if (attempt.outcome === 'source_failing') {
      queue.failing = true;
    }
  }
}

/**
 * Add one close's outcome to the run's counts.
 * @param result - Counters, updated in place.
 * @param attempt - How the close went.
 */
function countTry(result: ThirdPartyLiveChatSweepResult, attempt: CloseTry): void {
  if (attempt.outcome === 'closed') {
    result.closed += 1;
  } else if (attempt.outcome === 'already_gone') {
    result.alreadyGone += 1;
  } else if (attempt.outcome === 'refused') {
    result.closesRefused += 1;
  } else {
    result.closeErrors += 1;
  }
}

/**
 * The median of some numbers, or null when there are none.
 * @param values - The numbers.
 */
function medianOf(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort(ascending);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * Sort order for numbers, smallest first.
 * @param a - One number.
 * @param b - Another.
 */
function ascending(a: number, b: number): number {
  return a - b;
}

/**
 * A returned row's id.
 * @param row - The row.
 * @param row.id - Its id.
 */
function idOf(row: { id: number }): number {
  return row.id;
}
