/**
 * Iteration membership reconstruction (R8.2–R8.7, R8.11, R8.12) — `membership.ts`.
 *
 * Rebuilds each Work_Item's half-open membership intervals for one Iteration
 * from its `iteration_change` Flow_Events (the events emitted by `normalizer.ts`,
 * which carry sorted `added` / `removed` Iteration-ID arrays), then classifies
 * the item as an Iteration_Member and determines whether it was added or removed
 * mid-Iteration as of the As_Of_Time.
 *
 * An Iteration_Member is a Work_Item that was in the selected Iteration at any
 * instant between Iteration start and the As_Of_Time, including items completed
 * during the Iteration and items removed before the As_Of_Time (R8 glossary).
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * Flow_Events arrive already ordered non-decreasing in time (R13.7), so this
 * module relies on that ordering and never reads a clock.
 *
 * All instants are UTC epoch milliseconds. Flow_Event and creation timestamps
 * come from `Instant.utcMs`; Iteration start and the As_Of_Time are supplied as
 * UTC ms by the caller (the As_Of_Reconstructor / Snapshot_Service).
 *
 * Example (synthetic data only):
 *   const res = reconstructMembership({
 *     item,                 // currentIterationIds includes 'IT-1'
 *     events,               // iteration_change Flow_Events for `item`
 *     iterationId: 'IT-1',
 *     iterationStart: 1_000,
 *     asOf: 5_000,
 *     historyState: 'full',
 *     iterationHistorySupported: true,
 *   });
 *   res.isMember.value;     // true
 *   res.intervals.value;    // [{ start, end }]
 *   res.addedAfterStart;    // { known:true, value:null } or a start instant
 *   res.removedBeforeAsOf;  // { known:true, value:null } or a removal instant
 */
import type { FlowEvent, HistoryState, Tri, WorkItem } from './types';
import { known, unknown } from './types';

// ---------------------------------------------------------------------------
// Interval shape
// ---------------------------------------------------------------------------

/**
 * A half-open membership interval `[start, end)` in UTC ms. `end === null`
 * means the interval is still open (no removal followed) — R8.2.
 */
export interface MembershipInterval {
  /** Inclusive start, UTC ms: an addition timestamp, or the creation instant. */
  start: number;
  /** Exclusive end, UTC ms: the next removal timestamp, or null when still open. */
  end: number | null;
}

// ---------------------------------------------------------------------------
// Input and output shapes
// ---------------------------------------------------------------------------

/** Input for one Work_Item against one Iteration. */
export interface MembershipInput {
  /** The Work_Item being classified. */
  item: WorkItem;
  /**
   * The Work_Item's Flow_Events. Only `iteration_change` events referencing the
   * Iteration are used; the array may contain other events and is assumed to be
   * ordered non-decreasing in time (R13.7).
   */
  events: FlowEvent[];
  /** The Iteration ID being reconstructed. */
  iterationId: string;
  /** Iteration start instant, UTC ms (R8.4, R8.11). */
  iterationStart: number;
  /** As_Of_Time, UTC ms (R8.4, R8.5, R8.6). */
  asOf: number;
  /** Whether the Work_Item has Full_History; anything but `'full'` → unknown (R8.7). */
  historyState: HistoryState;
  /**
   * Whether the connector reports ITERATION_HISTORY as fully supported. When
   * `false` (unsupported or partial), membership is unknown (R8.7).
   */
  iterationHistorySupported: boolean;
}

/**
 * Result of classifying one Work_Item.
 *
 * `intervals`, `isMember`, `addedAfterStart` and `removedBeforeAsOf` are all
 * tri-state: they resolve to `unknown('ITERATION_HISTORY')` together whenever
 * history is insufficient (R8.7), so the caller never substitutes 0 or empty.
 */
export interface MembershipResult {
  /** Reconstructed half-open intervals, ordered by start (R8.2, R8.3). */
  intervals: Tri<MembershipInterval[]>;
  /** True iff the item is an Iteration_Member (R8.4, R8.11). */
  isMember: Tri<boolean>;
  /**
   * When the item is a member first added after Iteration start and at or
   * before the As_Of_Time: that addition instant (UTC ms); otherwise `null`
   * (R8.5). `null` for non-members.
   */
  addedAfterStart: Tri<number | null>;
  /**
   * When the item is a member with no interval open at the As_Of_Time: the end
   * instant of its last interval ending at or before the As_Of_Time (UTC ms);
   * otherwise `null` (R8.6). `null` for non-members.
   */
  removedBeforeAsOf: Tri<number | null>;
}

// ---------------------------------------------------------------------------
// Interval reconstruction (R8.2, R8.3)
// ---------------------------------------------------------------------------

/**
 * Builds the half-open membership intervals for `iterationId` from the item's
 * `iteration_change` Flow_Events.
 *
 * - Each addition opens an interval at the event instant; the next removal
 *   closes it; a trailing open addition stays open (`end = null`) — R8.2.
 * - When no relevant event exists, the item has a single interval from its
 *   creation instant (still open) iff it currently carries the Iteration,
 *   otherwise no interval at all — R8.3 / design.
 * - When the first relevant event is a removal, the item was a member from its
 *   creation instant, so the first interval opens at creation — design.
 *
 * Returns `unknown('ITERATION_HISTORY')` when history is insufficient (R8.7).
 */
function buildIntervals(input: MembershipInput): Tri<MembershipInterval[]> {
  const { item, events, iterationId, historyState, iterationHistorySupported } = input;

  // R8.7: membership is undeterminable without Full_History and full support.
  if (historyState !== 'full' || !iterationHistorySupported) {
    return unknown('ITERATION_HISTORY');
  }

  const createdAt = item.createdAt.utcMs;

  // Relevant events: iteration_change touching this Iteration, in input order
  // (already non-decreasing in time per R13.7).
  const relevant = events.filter(
    (e) =>
      e.type === 'iteration_change' &&
      ((e.added?.includes(iterationId) ?? false) ||
        (e.removed?.includes(iterationId) ?? false)),
  );

  if (relevant.length === 0) {
    // No history of change: membership follows the current list (R8.3 analogue).
    return known(
      item.currentIterationIds.includes(iterationId)
        ? [{ start: createdAt, end: null }]
        : [],
    );
  }

  const intervals: MembershipInterval[] = [];
  let open: number | null = null;

  // If the first relevant event is a removal, the item was a member from
  // creation, so open the first interval at the creation instant.
  if (relevant[0]?.removed?.includes(iterationId)) open = createdAt;

  for (const e of relevant) {
    const isAdd = e.added?.includes(iterationId) ?? false;
    const isRemove = e.removed?.includes(iterationId) ?? false;
    if (isAdd && open === null) {
      open = e.at.utcMs;
    } else if (isRemove && open !== null) {
      intervals.push({ start: open, end: e.at.utcMs });
      open = null;
    }
  }
  if (open !== null) intervals.push({ start: open, end: null });

  return known(intervals);
}

// ---------------------------------------------------------------------------
// Classification helpers (R8.4, R8.5, R8.6, R8.11)
// ---------------------------------------------------------------------------

/** True when `iv` is open at `asOf`: `start <= asOf && (end === null || end > asOf)`. */
function isOpenAt(iv: MembershipInterval, asOf: number): boolean {
  return iv.start <= asOf && (iv.end === null || iv.end > asOf);
}

/**
 * Iteration_Member test (R8.4, R8.11): at least one interval starts at or before
 * the As_Of_Time and either ends after Iteration start or is still open. Items
 * whose intervals all end at or before Iteration start, or all start after the
 * As_Of_Time, are not members and are excluded upstream.
 */
function classifyMember(
  intervals: MembershipInterval[],
  iterationStart: number,
  asOf: number,
): boolean {
  return intervals.some(
    (iv) => iv.start <= asOf && (iv.end === null || iv.end > iterationStart),
  );
}

/**
 * `added_after_start` value (R8.5): the start of the first interval that
 * overlaps the Iteration and starts strictly after Iteration start and at or
 * before the As_Of_Time; `null` when the member was present from the start.
 */
function addedAfterStartValue(
  intervals: MembershipInterval[],
  iterationStart: number,
  asOf: number,
): number | null {
  const overlapping = intervals.find(
    (iv) => iv.start <= asOf && (iv.end === null || iv.end > iterationStart),
  );
  if (!overlapping) return null;
  return overlapping.start > iterationStart && overlapping.start <= asOf
    ? overlapping.start
    : null;
}

/**
 * `removed_before_as_of` value (R8.6): when no interval is open at the
 * As_Of_Time, the greatest end instant among intervals ending at or before the
 * As_Of_Time; `null` when an interval is still open at the As_Of_Time.
 */
function removedBeforeAsOfValue(
  intervals: MembershipInterval[],
  asOf: number,
): number | null {
  if (intervals.some((iv) => isOpenAt(iv, asOf))) return null;
  let last: number | null = null;
  for (const iv of intervals) {
    if (iv.end !== null && iv.end <= asOf && (last === null || iv.end > last)) {
      last = iv.end;
    }
  }
  return last;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Reconstructs Iteration membership for one Work_Item.
 *
 * Derivation:
 * - intervals: half-open `[start, end)` runs from `iteration_change` events
 *   (addition opens, next removal closes, trailing addition stays open); a
 *   leading removal opens at creation; no events → one open interval from
 *   creation iff currently carrying the Iteration (R8.2, R8.3);
 * - `isMember`: an interval starts at or before As_Of_Time and ends after
 *   Iteration start or is still open (R8.4, R8.11);
 * - `addedAfterStart`: first overlapping interval whose start is in
 *   `(iterationStart, asOf]` (R8.5), else `null`;
 * - `removedBeforeAsOf`: greatest end at or before As_Of_Time when no interval
 *   is open at As_Of_Time (R8.6), else `null`;
 * - all four values become `unknown('ITERATION_HISTORY')` together when history
 *   is insufficient (R8.7).
 *
 * Non-members (R8.11) resolve `isMember` to `false` and both mid-Iteration
 * markers to `null`. Boundary timestamps equal to Iteration start or the
 * As_Of_Time follow the half-open comparisons above (R8.12).
 */
export function reconstructMembership(input: MembershipInput): MembershipResult {
  const intervals = buildIntervals(input);

  if (!intervals.known) {
    // R8.7: propagate the unknown uniformly across every derived value.
    return {
      intervals,
      isMember: unknown('ITERATION_HISTORY'),
      addedAfterStart: unknown('ITERATION_HISTORY'),
      removedBeforeAsOf: unknown('ITERATION_HISTORY'),
    };
  }

  const { iterationStart, asOf } = input;
  const ivs = intervals.value;
  const member = classifyMember(ivs, iterationStart, asOf);

  return {
    intervals,
    isMember: known(member),
    // Mid-Iteration markers only apply to members (R8.5, R8.6).
    addedAfterStart: known(member ? addedAfterStartValue(ivs, iterationStart, asOf) : null),
    removedBeforeAsOf: known(member ? removedBeforeAsOfValue(ivs, asOf) : null),
  };
}
