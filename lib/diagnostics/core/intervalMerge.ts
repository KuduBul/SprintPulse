/**
 * Blocking interval merge (R18). Pure: no I/O, no clock.
 *
 * Intervals are half-open `[start, end)` in UTC epoch milliseconds. Durations
 * stay in milliseconds; Working_Day durations are computed by the caller via
 * `workingDays`.
 */
import type { EvidenceInterval } from './types';

export type BlockingSource = 'blocked_status' | 'flagged';

export interface BlockingInterval {
  /** Inclusive start, UTC ms. */
  start: number;
  /** Exclusive end, UTC ms. Open intervals are closed at As_Of_Time by the caller. */
  end: number;
  source: BlockingSource;
  /** True when the interval was still open at As_Of_Time (R18.3). */
  ongoing?: boolean;
}

export interface BlockingIncident {
  /** Earliest clipped constituent start. */
  start: number;
  /** Latest clipped constituent end. */
  end: number;
  durationMs: number;
  /** Contributing sources, sorted ascending. */
  sources: BlockingSource[];
  ongoing: boolean;
  /** Earliest unclipped constituent start (R18.9). */
  unclippedStart: number;
  startedBeforeWindow: boolean;
}

const SOURCE_RANK: Record<BlockingSource, number> = { blocked_status: 0, flagged: 1 };

/**
 * Clip to the evidence window, drop empty intervals, then merge intervals that
 * overlap or whose gap is <= `toleranceMs` (R18.2, R18.4–R18.7, R18.9, R18.10).
 * The output is sorted by start and does not depend on input order.
 */
export function mergeBlockingIntervals(
  intervals: readonly BlockingInterval[],
  window: EvidenceInterval,
  toleranceMs: number,
): BlockingIncident[] {
  if (!Number.isFinite(toleranceMs) || toleranceMs < 0) {
    throw new RangeError('toleranceMs must be a finite number >= 0');
  }

  const clipped = intervals
    .map((i) => ({
      start: Math.max(i.start, window.start),
      end: Math.min(i.end, window.end),
      source: i.source,
      ongoing: i.ongoing === true,
      unclippedStart: i.start,
    }))
    .filter((i) => i.end > i.start)
    .sort(
      (a, b) =>
        a.start - b.start ||
        a.end - b.end ||
        SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
        Number(a.ongoing) - Number(b.ongoing) ||
        a.unclippedStart - b.unclippedStart,
    );

  const merged: {
    start: number;
    end: number;
    sources: Set<BlockingSource>;
    ongoing: boolean;
    unclippedStart: number;
  }[] = [];

  for (const i of clipped) {
    const last = merged[merged.length - 1];
    if (last && i.start - last.end <= toleranceMs) {
      last.end = Math.max(last.end, i.end);
      last.sources.add(i.source);
      last.ongoing = last.ongoing || i.ongoing;
      last.unclippedStart = Math.min(last.unclippedStart, i.unclippedStart);
    } else {
      merged.push({
        start: i.start,
        end: i.end,
        sources: new Set([i.source]),
        ongoing: i.ongoing,
        unclippedStart: i.unclippedStart,
      });
    }
  }

  return merged.map((m) => ({
    start: m.start,
    end: m.end,
    durationMs: m.end - m.start,
    sources: [...m.sources].sort((a, b) => SOURCE_RANK[a] - SOURCE_RANK[b]),
    ongoing: m.ongoing,
    unclippedStart: m.unclippedStart,
    startedBeforeWindow: m.unclippedStart < window.start,
  }));
}
