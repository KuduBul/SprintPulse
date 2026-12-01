/**
 * Outcome property tests for `core/calculator/outcomes.ts`.
 *
 *  - Property FX-P2: outcome partition and proportion bounds (R3.6)
 *  - Property FX-P3: breakdown sums (R3.5)
 *
 * FX-P2 statement: every Item_Population member is exactly one of Done_Item,
 * Cancelled_Item or neither, so `done_count + cancelled_count + neither` equals
 * the population size, and 0 ≤ numerator ≤ denominator for
 * `commitment_completion_rate`. The reference model classifies each item from the
 * raw spec (a status list and a membership state machine), not from the
 * calculator's timeline helpers.
 *
 * FX-P3 statement: the `done_count` breakdown sums to its value, has at most 30
 * keys, and uses only type names.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  computeItemOutcome,
  computeOutcomeMeasures,
  NO_TYPE_KEY,
  type ItemOutcome,
  type OutcomeMeasureItem,
} from '@/lib/diagnostics/core/calculator/outcomes';
import { MEASURE_IDS_V2, measureInvariantViolations } from '@/lib/diagnostics/core/measures';
import type { Measure } from '@/lib/diagnostics/core/types';
import { known, unknown } from '@/lib/diagnostics/core/types';
import { flowScenarioArb } from './flowArbitraries';
import { SETS, makeFlowItem, memberAtReference, type FlowItemSpec } from './flowFixtures';

const THRESHOLDS = { minSampleSize: 1, minCompleteness: 0 };

/** Reference classification of one full-history item. */
function reference(spec: FlowItemSpec, start: number, asOf: number) {
  const timeline: { at: number; status: string }[] = [
    { at: spec.createdAt, status: spec.initialStatus },
    ...[...(spec.changes ?? [])].sort((a, b) => a.at - b.at).map((c) => ({ at: c.at, status: c.to })),
  ].filter((p) => p.at <= asOf);
  const last = timeline[timeline.length - 1];
  const finalStatus = last?.status ?? spec.initialStatus;
  /** Start of the trailing run of statuses satisfying `inGroup`, or null. */
  const trailingEntry = (inGroup: (s: string) => boolean): number | null => {
    let entry: number | null = null;
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const p = timeline[i];
      if (p === undefined || !inGroup(p.status)) break;
      entry = p.at;
    }
    return entry;
  };
  const isDone = (s: string) => SETS.terminal.includes(s) && !SETS.cancelled.includes(s);
  const isCancelled = (s: string) => SETS.cancelled.includes(s);
  const doneEntry = isDone(finalStatus) ? trailingEntry(isDone) : null;
  const cancelEntry = isCancelled(finalStatus) ? trailingEntry(isCancelled) : null;
  const committed = memberAtReference(spec, start);
  const done = memberAtReference(spec, asOf) && doneEntry !== null && doneEntry > start;
  const cancelled = cancelEntry !== null && cancelEntry > start;
  return { committed, done, cancelled };
}

describe('Property FX-P2: outcome partition and proportion bounds', () => {
  it('matches the reference model and partitions the population', () => {
    fc.assert(
      fc.property(flowScenarioArb(), ({ specs, iterationStart, asOf }) => {
        const window = { iterationStart, asOf };
        const rows: OutcomeMeasureItem[] = [];
        const expected = { committed: 0, done: 0, cancelled: 0, committedAndDone: 0, unknown: 0 };

        for (const spec of specs) {
          const flow = makeFlowItem(spec, window);
          const outcome = computeItemOutcome({ ...flow, sets: SETS, iterationStart, asOf });
          rows.push({ sourceId: spec.id, type: spec.type ?? '', outcome });

          if (spec.historyState === 'partial') {
            // R3.3: no Full_History means unknown, never false.
            expect(outcome.committed.known).toBe(false);
            expect(outcome.done.known).toBe(false);
            expect(outcome.cancelled.known).toBe(false);
            expected.unknown += 1;
            continue;
          }
          const ref = reference(spec, iterationStart, asOf);
          expect(outcome.committed).toEqual(known(ref.committed));
          expect(outcome.done).toEqual(known(ref.done));
          expect(outcome.cancelled).toEqual(known(ref.cancelled));
          expect(ref.done && ref.cancelled).toBe(false);
          if (ref.committed) expected.committed += 1;
          if (ref.done) expected.done += 1;
          if (ref.cancelled) expected.cancelled += 1;
          if (ref.committed && ref.done) expected.committedAndDone += 1;
        }

        const measures = computeOutcomeMeasures(rows, THRESHOLDS);
        const byId = new Map(measures.map((m) => [m.id, m]));
        const value = (m: Measure | undefined): number | undefined =>
          m && m.value.known && typeof m.value.value === 'number' ? m.value.value : undefined;

        const done = byId.get(MEASURE_IDS_V2.doneCount);
        const cancelled = byId.get(MEASURE_IDS_V2.cancelledCount);
        const committed = byId.get(MEASURE_IDS_V2.committedCount);
        const rate = byId.get(MEASURE_IDS_V2.commitmentCompletionRate);
        expect(measures).toHaveLength(4);
        for (const m of measures) expect(measureInvariantViolations(m)).toEqual([]);

        const known_ = specs.length - expected.unknown;
        expect(done?.sampleSize).toBe(known_);
        expect(done?.excludedUnknown).toBe(expected.unknown);
        if (known_ > 0) {
          expect(value(done)).toBe(expected.done);
          expect(value(cancelled)).toBe(expected.cancelled);
          expect(value(committed)).toBe(expected.committed);
          // done + cancelled + neither = population size (R3.6)
          const neither = known_ - expected.done - expected.cancelled;
          expect(neither).toBeGreaterThanOrEqual(0);
        }
        if (rate && rate.value.known) {
          expect(rate.numerator).toEqual(known(expected.committedAndDone));
          expect(rate.denominator).toEqual(known(expected.committed));
          expect(expected.committedAndDone).toBeLessThanOrEqual(expected.committed);
        }
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// FX-P3: breakdown sums
// ---------------------------------------------------------------------------

const TYPE_POOL = Array.from({ length: 45 }, (_, i) => `Type-${i}`);

const outcomeArb: fc.Arbitrary<ItemOutcome> = fc
  .constantFrom<'done' | 'cancelled' | 'neither' | 'unknown'>(
    'done',
    'done',
    'cancelled',
    'neither',
    'unknown',
  )
  .map((kind) =>
    kind === 'unknown'
      ? {
          committed: unknown<boolean>('PARTIAL_HISTORY'),
          done: unknown<boolean>('PARTIAL_HISTORY'),
          cancelled: unknown<boolean>('PARTIAL_HISTORY'),
          doneAt: null,
        }
      : {
          committed: known(true),
          done: known(kind === 'done'),
          cancelled: known(kind === 'cancelled'),
          doneAt: kind === 'done' ? 1 : null,
        },
  );

describe('Property FX-P3: breakdown sums', () => {
  it('done_count breakdown sums to the value, with at most 30 keys, over type names only', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ type: fc.constantFrom('', ...TYPE_POOL), outcome: outcomeArb }), {
          maxLength: 120,
        }),
        (rows) => {
          const items: OutcomeMeasureItem[] = rows.map((r, i) => ({ sourceId: `W-${i}`, ...r }));
          const done = computeOutcomeMeasures(items, THRESHOLDS).find(
            (m) => m.id === MEASURE_IDS_V2.doneCount,
          );
          expect(done).toBeDefined();
          expect(measureInvariantViolations(done as Measure)).toEqual([]);
          if (done?.value.known && typeof done.value.value === 'number') {
            const breakdown = done.breakdown ?? [];
            expect(breakdown.length).toBeLessThanOrEqual(30);
            expect(breakdown.reduce((s, e) => s + e.value, 0)).toBe(done.value.value);
            const allowed = new Set([...TYPE_POOL, NO_TYPE_KEY, '(other)']);
            for (const entry of breakdown) expect(allowed.has(entry.key)).toBe(true);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
