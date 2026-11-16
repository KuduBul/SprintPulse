import { describe, it, expect } from 'vitest';
import { mergeBlockingIntervals, type BlockingInterval } from '@/lib/diagnostics/core/intervalMerge';

const MIN = 60_000;
const W = { start: 0, end: 1000 * MIN };

describe('mergeBlockingIntervals', () => {
  it('merges overlaps and gaps within tolerance, keeping both sources', () => {
    const ivs: BlockingInterval[] = [
      { start: 10 * MIN, end: 20 * MIN, source: 'blocked_status' },
      { start: 15 * MIN, end: 30 * MIN, source: 'flagged' },
      { start: 90 * MIN, end: 100 * MIN, source: 'flagged' }, // gap 60 = tolerance
      { start: 161 * MIN, end: 170 * MIN, source: 'flagged' }, // gap 61 > tolerance
    ];
    const out = mergeBlockingIntervals(ivs, W, 60 * MIN);
    expect(out.map((i) => [i.start / MIN, i.end / MIN, i.sources])).toEqual([
      [10, 100, ['blocked_status', 'flagged']],
      [161, 170, ['flagged']],
    ]);
    expect(out[0].durationMs).toBe(90 * MIN);
  });

  it('clips to the window, drops empty intervals and flags pre-window starts', () => {
    const out = mergeBlockingIntervals(
      [
        { start: -50 * MIN, end: 5 * MIN, source: 'flagged' },
        { start: 20 * MIN, end: 20 * MIN, source: 'flagged' },
        { start: -10 * MIN, end: -1 * MIN, source: 'flagged' },
        { start: 990 * MIN, end: 1000 * MIN, source: 'blocked_status', ongoing: true },
      ],
      W,
      0,
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ start: 0, end: 5 * MIN, startedBeforeWindow: true, ongoing: false });
    expect(out[1]).toMatchObject({ startedBeforeWindow: false, ongoing: true });
  });

  it('is independent of input order', () => {
    const ivs: BlockingInterval[] = [
      { start: 1, end: 5, source: 'flagged' },
      { start: 3, end: 9, source: 'blocked_status', ongoing: true },
      { start: 50, end: 60, source: 'flagged' },
    ];
    expect(mergeBlockingIntervals([...ivs].reverse(), W, 10)).toEqual(mergeBlockingIntervals(ivs, W, 10));
  });

  it('rejects a negative tolerance', () => {
    expect(() => mergeBlockingIntervals([], W, -1)).toThrow(RangeError);
  });
});
