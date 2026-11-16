/**
 * Blocking interval-merge property tests (tasks 3.8–3.12) for
 * `core/intervalMerge.ts`.
 *
 *  - Property 50: Merged incidents are disjoint (R18.2, 18.4)
 *  - Property 51: Merged incidents cover inputs tightly (R18.1, 18.5, 18.10)
 *  - Property 52: Merge is idempotent (R18.6)
 *  - Property 53: Merge is order-independent (R18.7)
 *  - Property 54: Clipping to the evidence window (R18.9)
 *
 * The design statements are authoritative; each `it` encodes one of them.
 *
 * The non-property example-based suite in
 * `tests/unit/diagnostics/intervalMerge.test.ts` is kept as-is; these are the
 * separate fast-check properties.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  mergeBlockingIntervals,
  type BlockingInterval,
  type BlockingIncident,
  type BlockingSource,
} from '@/lib/diagnostics/core/intervalMerge';
import type { EvidenceInterval } from '@/lib/diagnostics/core/types';

const MIN = 60_000;

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

const sourceArb = fc.constantFrom<BlockingSource>('blocked_status', 'flagged');

/**
 * A blocking interval. Starts/ends range well outside a fixed window so that
 * clipping, pre-window starts and non-overlapping intervals are all exercised.
 * `end` may be below `start`; such zero/negative intervals must be discarded.
 */
const intervalArb: fc.Arbitrary<BlockingInterval> = fc
  .record({
    start: fc.integer({ min: -200 * MIN, max: 1200 * MIN }),
    len: fc.integer({ min: -50 * MIN, max: 400 * MIN }),
    source: sourceArb,
    ongoing: fc.boolean(),
  })
  .map(({ start, len, source, ongoing }) => ({ start, end: start + len, source, ongoing }));

const intervalsArb = fc.array(intervalArb, { maxLength: 12 });

/** Evidence window with start < end. */
const windowArb: fc.Arbitrary<EvidenceInterval> = fc
  .tuple(fc.integer({ min: -100 * MIN, max: 300 * MIN }), fc.integer({ min: 1, max: 900 * MIN }))
  .map(([start, span]) => ({ start, end: start + span }));

/** Merge tolerance, 0 to 1,440 minutes (R18.2 allowed range). */
const toleranceArb = fc.integer({ min: 0, max: 1440 }).map((m) => m * MIN);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Clip inputs to the window and drop empties, mirroring the merge pre-pass. */
function clip(
  intervals: readonly BlockingInterval[],
  window: EvidenceInterval,
): { start: number; end: number }[] {
  return intervals
    .map((i) => ({ start: Math.max(i.start, window.start), end: Math.min(i.end, window.end) }))
    .filter((i) => i.end > i.start);
}

/** Total milliseconds covered by a set of (possibly overlapping) half-open spans. */
function coveredMs(spans: ReadonlyArray<{ start: number; end: number }>): number {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let total = 0;
  let curStart = Number.NaN;
  let curEnd = Number.NaN;
  for (const s of sorted) {
    if (Number.isNaN(curStart)) {
      curStart = s.start;
      curEnd = s.end;
      continue;
    }
    if (s.start <= curEnd) {
      curEnd = Math.max(curEnd, s.end);
    } else {
      total += curEnd - curStart;
      curStart = s.start;
      curEnd = s.end;
    }
  }
  if (!Number.isNaN(curStart)) total += curEnd - curStart;
  return total;
}

/** A point is covered by at least one span in the set. */
function pointCovered(point: number, spans: ReadonlyArray<{ start: number; end: number }>): boolean {
  return spans.some((s) => point >= s.start && point < s.end);
}

function toComparable(incidents: BlockingIncident[]): unknown {
  return incidents.map((i) => ({
    start: i.start,
    end: i.end,
    durationMs: i.durationMs,
    sources: i.sources,
    ongoing: i.ongoing,
    unclippedStart: i.unclippedStart,
    startedBeforeWindow: i.startedBeforeWindow,
  }));
}

// ---------------------------------------------------------------------------
// Property 50: Merged incidents are disjoint (R18.2, 18.4)
// ---------------------------------------------------------------------------
//
// "For any set of blocking intervals and merge tolerance in 0 to 1,440 minutes,
//  merged incidents are pairwise disjoint and every gap between consecutive
//  incidents is greater than the tolerance."
describe('Property 50: Merged incidents are disjoint', () => {
  it('incidents are sorted, pairwise disjoint, and gaps exceed the tolerance', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const out = mergeBlockingIntervals(intervals, window, tol);
        for (let i = 1; i < out.length; i += 1) {
          const prev = out[i - 1]!;
          const cur = out[i]!;
          // Sorted by start.
          expect(cur.start).toBeGreaterThanOrEqual(prev.start);
          // Disjoint: the next incident starts strictly after the previous ends.
          expect(cur.start).toBeGreaterThan(prev.end);
          // Gap strictly greater than the tolerance (otherwise they would merge).
          expect(cur.start - prev.end).toBeGreaterThan(tol);
        }
        // Every incident is a valid non-empty span.
        for (const inc of out) {
          expect(inc.end).toBeGreaterThan(inc.start);
          expect(inc.durationMs).toBe(inc.end - inc.start);
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 51: Merged incidents cover inputs tightly (R18.1, 18.5, 18.10)
// ---------------------------------------------------------------------------
//
// "For any set of blocking intervals, the union of merged incidents contains the
//  union of input intervals, the extra coverage consists only of gaps each no
//  larger than the tolerance, and every incident start and end equals some
//  clipped input start or end."
describe('Property 51: Merged incidents cover inputs tightly', () => {
  it('union of incidents contains the union of clipped inputs (R18.5)', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const out = mergeBlockingIntervals(intervals, window, tol);
        const clipped = clip(intervals, window);
        // Every covered point of every clipped input is covered by an incident.
        for (const span of clipped) {
          for (const point of [span.start, (span.start + span.end) / 2, span.end - 1]) {
            if (point < span.start || point >= span.end) continue;
            expect(pointCovered(point, out)).toBe(true);
          }
        }
      }),
    );
  });

  it('extra coverage is only gaps <= tolerance; covered minus union <= sum of small gaps', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const out = mergeBlockingIntervals(intervals, window, tol);
        const clipped = clip(intervals, window);
        const unionInput = coveredMs(clipped);
        const unionOut = coveredMs(out);
        // Incidents never cover less than the inputs (R18.5).
        expect(unionOut).toBeGreaterThanOrEqual(unionInput - 1e-6);
        // Every extra millisecond an incident covers lies in some bridged gap,
        // and each bridged gap is <= tolerance. So the extra coverage, measured
        // as bridged gaps inside incidents, is bounded by (#incidents-spanning
        // gaps) * tolerance. We bound it by the number of input intervals * tol.
        const extra = unionOut - unionInput;
        expect(extra).toBeLessThanOrEqual(clipped.length * tol + 1e-6);
      }),
    );
  });

  it('every incident start and end equals a clipped input start or end (R18.10)', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const out = mergeBlockingIntervals(intervals, window, tol);
        const clipped = clip(intervals, window);
        const starts = new Set(clipped.map((c) => c.start));
        const ends = new Set(clipped.map((c) => c.end));
        for (const inc of out) {
          expect(starts.has(inc.start)).toBe(true);
          expect(ends.has(inc.end)).toBe(true);
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 52: Merge is idempotent (R18.6)
// ---------------------------------------------------------------------------
//
// "For any set of blocking intervals, merging the merged incidents again returns
//  the same incidents."
describe('Property 52: Merge is idempotent', () => {
  it('re-merging incidents (fed back as intervals) returns the same incidents', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const once = mergeBlockingIntervals(intervals, window, tol);
        // Feed each incident back as an interval. An incident has >= 1 source;
        // use its first contributing source and carry its ongoing flag. Because
        // incidents already lie in-window with start/end on clipped bounds, the
        // second merge must reproduce them exactly.
        const asInputs: BlockingInterval[] = once.map((inc) => ({
          start: inc.start,
          end: inc.end,
          source: inc.sources[0]!,
          ongoing: inc.ongoing,
        }));
        const twice = mergeBlockingIntervals(asInputs, window, tol);

        expect(twice.length).toBe(once.length);
        for (let i = 0; i < once.length; i += 1) {
          expect(twice[i]!.start).toBe(once[i]!.start);
          expect(twice[i]!.end).toBe(once[i]!.end);
          expect(twice[i]!.durationMs).toBe(once[i]!.durationMs);
          expect(twice[i]!.ongoing).toBe(once[i]!.ongoing);
          // The re-fed interval carries only its first source, so `sources` is a
          // subset; it must at least contain that source and stay sorted.
          expect(twice[i]!.sources).toContain(once[i]!.sources[0]);
        }
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 53: Merge is order-independent (R18.7)
// ---------------------------------------------------------------------------
//
// "For any set of blocking intervals and any permutation of it, merging produces
//  the same incidents."
describe('Property 53: Merge is order-independent', () => {
  // An array paired with a genuine permutation of it (same elements, reordered).
  const intervalsWithPermArb = intervalsArb.chain((arr) =>
    fc.tuple(
      fc.constant(arr),
      fc.shuffledSubarray(arr, { minLength: arr.length, maxLength: arr.length }),
    ),
  );

  it('any permutation of the inputs yields byte-identical incidents', () => {
    fc.assert(
      fc.property(intervalsWithPermArb, windowArb, toleranceArb, ([intervals, perm], window, tol) => {
        const baseline = mergeBlockingIntervals(intervals, window, tol);
        const permuted = mergeBlockingIntervals(perm, window, tol);
        expect(toComparable(permuted)).toEqual(toComparable(baseline));
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 54: Clipping to the evidence window (R18.9)
// ---------------------------------------------------------------------------
//
// "For any set of blocking intervals and evidence window, every incident lies
//  within [iterationStart, asOf], intervals not overlapping the window
//  contribute nothing, and an incident is marked started-before-Iteration if and
//  only if one of its constituents began before Iteration start."
describe('Property 54: Clipping to the evidence window', () => {
  it('every incident lies within [window.start, window.end]', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const out = mergeBlockingIntervals(intervals, window, tol);
        for (const inc of out) {
          expect(inc.start).toBeGreaterThanOrEqual(window.start);
          expect(inc.end).toBeLessThanOrEqual(window.end);
        }
      }),
    );
  });

  it('intervals that do not overlap the window contribute nothing', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        // Keep only intervals strictly outside the window; the merge must be empty.
        const outside = intervals.filter(
          (i) => i.end <= window.start || i.start >= window.end || i.end <= i.start,
        );
        expect(mergeBlockingIntervals(outside, window, tol)).toEqual([]);
      }),
    );
  });

  it('startedBeforeWindow iff some constituent began before the window start', () => {
    fc.assert(
      fc.property(intervalsArb, windowArb, toleranceArb, (intervals, window, tol) => {
        const out = mergeBlockingIntervals(intervals, window, tol);
        const clipped = intervals
          .map((i) => ({
            unclippedStart: i.start,
            start: Math.max(i.start, window.start),
            end: Math.min(i.end, window.end),
          }))
          .filter((i) => i.end > i.start);

        for (const inc of out) {
          // Constituents of this incident are the clipped intervals whose clipped
          // span lies inside [inc.start, inc.end].
          const constituents = clipped.filter(
            (c) => c.start >= inc.start && c.end <= inc.end,
          );
          const anyBeforeWindow = constituents.some((c) => c.unclippedStart < window.start);
          expect(inc.startedBeforeWindow).toBe(anyBeforeWindow);
          // Consistency with the recorded unclippedStart.
          expect(inc.startedBeforeWindow).toBe(inc.unclippedStart < window.start);
        }
      }),
    );
  });
});
