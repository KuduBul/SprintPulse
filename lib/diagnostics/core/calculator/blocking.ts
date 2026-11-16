/**
 * Blocking incident calculation (R18) — `core/calculator/blocking.ts`.
 *
 * Derives a single Work_Item's blocking incidents from two raw sources and
 * merges them through {@link mergeBlockingIntervals} (R18.1, R18.9):
 *
 *  - blocked-status intervals: each `status_change` Flow_Event that enters a
 *    status in the configured blocked set opens an interval that closes at the
 *    next `status_change` that leaves the blocked set (R18.1a);
 *  - Flagged intervals: each `blocking_change` Flow_Event that sets the Flagged
 *    field opens an interval that closes at the next `blocking_change` that
 *    clears it (R18.1b).
 *
 * Each interval includes its start instant and excludes its end instant. An
 * interval still open at the As_Of_Time is closed there and marked `ongoing`
 * (R18.3). Intervals of zero duration are discarded. All intervals are clipped
 * to the evidence window `[iterationStart, asOf]` and merged with the configured
 * tolerance; the merge itself lives in `intervalMerge.ts` and is reused here
 * rather than reimplemented (R18.9).
 *
 * Tri-state (R18.8, R18.11):
 *  - Full_History and BLOCKING_HISTORY supported → known incidents, known count
 *    and known `currentlyBlocked`;
 *  - BLOCKING_HISTORY partial → incidents from the available source only, with
 *    `confidence: 'low'` and the missing source named for a Quality_Issue;
 *  - not Full_History, or BLOCKING_HISTORY unsupported → count, durations and
 *    `currentlyBlocked` are `unknown` with `confidence: 'unknown'`, never 0 or
 *    `false`.
 *
 * Purity (R13.10, design D1): no clock reads, no randomness, no I/O. The
 * As_Of_Time and Iteration start are passed in as UTC epoch milliseconds.
 *
 * Example (synthetic data only):
 *   const result = computeBlockingIncidents({
 *     item,                       // currentBlocked true
 *     events,                     // status_change + blocking_change Flow_Events
 *     window: { start: 1_000, end: 9_000 },
 *     historyState: 'full',
 *     blockingSupport: 'supported',
 *     blockedStatusIds: ['BLK'],
 *     toleranceMs: 60 * 60_000,
 *   });
 *   result.incidents.known && result.incidents.value.length;   // incident count
 *   result.currentlyBlocked.known && result.currentlyBlocked.value;
 */
import {
  type BlockingIncident,
  type BlockingInterval,
  type BlockingSource,
  mergeBlockingIntervals,
} from '../intervalMerge';
import type {
  Confidence,
  EvidenceInterval,
  FlowEvent,
  HistoryState,
  SupportLevel,
  Tri,
  WorkItem,
} from '../types';
import { known, unknown } from '../types';

// ---------------------------------------------------------------------------
// Input and output shapes
// ---------------------------------------------------------------------------

/** Input to {@link computeBlockingIncidents}. Instants are UTC epoch milliseconds. */
export interface BlockingInput {
  /** The Work_Item being evaluated. `currentBlocked` is not used for derivation. */
  item: WorkItem;
  /**
   * This Work_Item's Flow_Events, ordered non-decreasing in time (R13.7). May
   * contain events of every type; only `status_change` and `blocking_change`
   * events are read here.
   */
  events: FlowEvent[];
  /** Evidence window: Iteration start (inclusive) to As_Of_Time (exclusive end) (R18.9). */
  window: EvidenceInterval;
  /** Whether the Work_Item has Full_History; anything but `'full'` → unknown (R18.11). */
  historyState: HistoryState;
  /** BLOCKING_HISTORY support level from the Capability_Report (R18.8, R18.11). */
  blockingSupport: SupportLevel;
  /** Configured blocked status ID set; membership opens a blocked-status interval (R18.1a). */
  blockedStatusIds: readonly string[];
  /** Configured merge tolerance in milliseconds (0..1440 minutes) (R18.2). */
  toleranceMs: number;
}

/** A raw source that may be absent when BLOCKING_HISTORY is partial (R18.8). */
export type MissingBlockingSource = BlockingSource;

/**
 * Result for one Work_Item. Every numeric attribute is tri-state so a
 * `partial`-history or unsupported item never reports 0 or `false` (R18.11).
 */
export interface BlockingResult {
  /** Merged incidents clipped to the evidence window, or `unknown` (R18.9, R18.11). */
  incidents: Tri<BlockingIncident[]>;
  /** Count of merged incidents, or `unknown` (R18.11). */
  incidentCount: Tri<number>;
  /** Total blocked time in milliseconds across incidents, or `unknown` (R18.11). */
  totalDurationMs: Tri<number>;
  /** Currently blocked at the As_Of_Time, for CURRENTLY_BLOCKED, or `unknown` (R18.3, R18.11). */
  currentlyBlocked: Tri<boolean>;
  /** Measure-level Confidence: `unknown` > `low` (partial) > `normal` (R18.8, R18.11). */
  confidence: Confidence;
  /**
   * Source missing when BLOCKING_HISTORY is partial, to name in a Quality_Issue
   * (R18.8). `null` when both sources are present or the result is `unknown`.
   */
  missingSource: MissingBlockingSource | null;
}

// ---------------------------------------------------------------------------
// Raw interval derivation (R18.1, R18.3)
// ---------------------------------------------------------------------------

/**
 * Derives raw blocked-status intervals: an interval opens when a `status_change`
 * enters the blocked set and closes at the next `status_change` leaving it, or
 * at the As_Of_Time when still open (R18.1a, R18.3). Zero-duration intervals are
 * discarded (R18.1).
 */
function deriveBlockedStatusIntervals(
  events: readonly FlowEvent[],
  blockedSet: ReadonlySet<string>,
  asOf: number,
): BlockingInterval[] {
  const intervals: BlockingInterval[] = [];
  let openStart: number | null = null;

  for (const e of events) {
    if (e.type !== 'status_change' || e.to === null) continue;
    const nowBlocked = blockedSet.has(e.to);
    if (nowBlocked && openStart === null) {
      openStart = e.at.utcMs;
    } else if (!nowBlocked && openStart !== null) {
      if (e.at.utcMs > openStart) {
        intervals.push({ start: openStart, end: e.at.utcMs, source: 'blocked_status' });
      }
      openStart = null;
    }
  }

  if (openStart !== null && asOf > openStart) {
    intervals.push({ start: openStart, end: asOf, source: 'blocked_status', ongoing: true });
  }
  return intervals;
}

/**
 * Derives raw Flagged intervals: an interval opens when a `blocking_change` sets
 * the Flagged field and closes at the next `blocking_change` that clears it, or
 * at the As_Of_Time when still open (R18.1b, R18.3). Zero-duration intervals are
 * discarded (R18.1).
 */
function deriveFlaggedIntervals(
  events: readonly FlowEvent[],
  asOf: number,
): BlockingInterval[] {
  const intervals: BlockingInterval[] = [];
  let openStart: number | null = null;

  for (const e of events) {
    if (e.type !== 'blocking_change' || e.blocked === undefined) continue;
    if (e.blocked && openStart === null) {
      openStart = e.at.utcMs;
    } else if (!e.blocked && openStart !== null) {
      if (e.at.utcMs > openStart) {
        intervals.push({ start: openStart, end: e.at.utcMs, source: 'flagged' });
      }
      openStart = null;
    }
  }

  if (openStart !== null && asOf > openStart) {
    intervals.push({ start: openStart, end: asOf, source: 'flagged', ongoing: true });
  }
  return intervals;
}

// ---------------------------------------------------------------------------
// Entry point (R18.1, R18.3, R18.8, R18.9, R18.11)
// ---------------------------------------------------------------------------

/**
 * Computes the blocking incidents of one Iteration_Member (R18).
 *
 * Steps:
 * - not Full_History or BLOCKING_HISTORY unsupported → every value `unknown`
 *   with Confidence `unknown`; never 0 or `false` (R18.11);
 * - otherwise derive raw blocked-status and Flagged intervals (R18.1), closing
 *   open intervals at the As_Of_Time and marking them `ongoing` (R18.3);
 * - when BLOCKING_HISTORY is `partial`, keep only the available source,
 *   downgrade Confidence to `low` and name the missing source for a
 *   Quality_Issue (R18.8);
 * - clip to the evidence window and merge through `mergeBlockingIntervals`,
 *   reusing the shared merge rather than reimplementing it (R18.9);
 * - derive `currentlyBlocked` from whether a merged incident is still open at
 *   the As_Of_Time (R18.3).
 *
 * The As_Of_Time is `window.end`.
 */
export function computeBlockingIncidents(input: BlockingInput): BlockingResult {
  const { item, events, window, historyState, blockingSupport, toleranceMs } = input;
  void item;

  // R18.11: partial history or an unsupported Capability yields unknown for
  // every attribute, with no substitution of 0, false or the current value.
  if (historyState !== 'full' || blockingSupport === 'unsupported') {
    const reason = blockingSupport === 'unsupported' ? 'CAPABILITY_UNSUPPORTED' : 'PARTIAL_HISTORY';
    return {
      incidents: unknown(reason),
      incidentCount: unknown(reason),
      totalDurationMs: unknown(reason),
      currentlyBlocked: unknown(reason),
      confidence: 'unknown',
      missingSource: null,
    };
  }

  const asOf = window.end;
  const blockedSet = new Set(input.blockedStatusIds);

  // R18.8: when BLOCKING_HISTORY is partial, exactly one source is available.
  // The Flagged field is the one dropped when it cannot be resolved (design
  // capability table, R7.7), so partial means `flagged` is missing and only
  // blocked-status intervals are derived.
  const isPartial = blockingSupport === 'partial';
  const missingSource: MissingBlockingSource | null = isPartial ? 'flagged' : null;

  const raw: BlockingInterval[] = [
    ...deriveBlockedStatusIntervals(events, blockedSet, asOf),
    ...(isPartial ? [] : deriveFlaggedIntervals(events, asOf)),
  ];

  // Clip to the evidence window and merge; the merge discards intervals that do
  // not overlap the window and produces deterministic, disjoint incidents
  // (R18.9, delegated to intervalMerge.ts).
  const incidents = mergeBlockingIntervals(raw, window, toleranceMs);

  const totalDurationMs = incidents.reduce((sum, i) => sum + i.durationMs, 0);
  // R18.3: currently blocked iff a merged incident is still open at As_Of_Time.
  const currentlyBlocked = incidents.some((i) => i.ongoing);

  return {
    incidents: known(incidents),
    incidentCount: known(incidents.length),
    totalDurationMs: known(totalDurationMs),
    currentlyBlocked: known(currentlyBlocked),
    confidence: isPartial ? 'low' : 'normal',
    missingSource,
  };
}
