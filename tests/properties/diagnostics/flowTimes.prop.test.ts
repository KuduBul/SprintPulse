/**
 * Flow-times property test for `core/calculator/flowTimes.ts`.
 *
 *  - Property FX-P6: time ordering (flow-experiment-support R6.6)
 *
 * Statement: for every Done_Item 0 ≤ cycle time ≤ lead time, and for every
 * distribution first quartile ≤ median ≤ third quartile ≤ 85th percentile. The
 * Started_Instant is checked against an independent reference (the first status
 * outside the Backlog_Status_Set, never before creation), and the item-age sample
 * against the definition "started, not terminal, not back in the Backlog".
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { computeItemFlowTimes, computeFlowTimeMeasures } from '@/lib/diagnostics/core/calculator/flowTimes';
import { computeItemOutcome } from '@/lib/diagnostics/core/calculator/outcomes';
import { MEASURE_IDS_V2, measureInvariantViolations } from '@/lib/diagnostics/core/measures';
import { acceptedWorkingCalendarArb } from './arbitraries';
import { flowScenarioArb } from './flowArbitraries';
import { ALL_DAYS_UTC, BACKLOG, SETS, makeFlowItem, type FlowItemSpec } from './flowFixtures';

const THRESHOLDS = { minSampleSize: 1, minCompleteness: 0 };
const EPS = 1e-9;

/** Reference Started_Instant: first (created, initial) or later change outside the Backlog. */
function referenceStarted(spec: FlowItemSpec, asOf: number): number | null {
  const timeline = [
    { at: spec.createdAt, status: spec.initialStatus },
    ...[...(spec.changes ?? [])]
      .sort((a, b) => a.at - b.at)
      .filter((c) => c.at <= asOf)
      .map((c) => ({ at: Math.max(c.at, spec.createdAt), status: c.to })),
  ];
  return timeline.find((p) => !BACKLOG.includes(p.status))?.at ?? null;
}

describe('Property FX-P6: time ordering', () => {
  it('cycle time lies between 0 and lead time, and distributions are ordered', () => {
    fc.assert(
      fc.property(
        flowScenarioArb({ maxItems: 14 }),
        acceptedWorkingCalendarArb,
        ({ specs, iterationStart, asOf }, calendar) => {
          const window = { iterationStart, asOf };
          const rows = specs.map((spec) => {
            const flow = makeFlowItem(spec, window);
            const outcome = computeItemOutcome({ ...flow, sets: SETS, iterationStart, asOf });
            const times = computeItemFlowTimes({
              ...flow,
              sets: SETS,
              backlogStatusIds: BACKLOG,
              calendar,
              asOf,
              outcome,
            });
            return { spec, outcome, times };
          });

          for (const { spec, outcome, times } of rows) {
            if (spec.historyState === 'partial') {
              expect(times.startedAt.known).toBe(false);
              continue;
            }
            expect(times.startedAt).toEqual({ known: true, value: referenceStarted(spec, asOf) });

            const done = outcome.done.known && outcome.done.value;
            expect(times.cycleTime === null).toBe(!done);
            expect(times.leadTime === null).toBe(!done);
            if (times.cycleTime?.known && times.leadTime?.known) {
              expect(times.cycleTime.value).toBeGreaterThanOrEqual(0);
              expect(times.cycleTime.value).toBeLessThanOrEqual(times.leadTime.value + EPS);
            }
            // A Done_Item is terminal at the As_Of_Time, so it never has an age.
            if (done) expect(times.age).toBeNull();
          }

          const measures = computeFlowTimeMeasures(
            rows.map((r) => ({ sourceId: r.spec.id, times: r.times })),
            { backlogConfigured: true, thresholds: THRESHOLDS },
          );
          expect(measures.map((m) => m.id)).toEqual([
            MEASURE_IDS_V2.itemAge,
            MEASURE_IDS_V2.cycleTime,
            MEASURE_IDS_V2.leadTime,
          ]);
          for (const m of measures) {
            expect(measureInvariantViolations(m)).toEqual([]);
            expect(m.percentiles).toBeDefined();
            if (m.value.known && typeof m.value.value === 'object') {
              const q = m.value.value;
              const p85 = m.percentiles?.p85;
              expect(q.q1).toBeLessThanOrEqual(q.median + EPS);
              expect(q.median).toBeLessThanOrEqual(q.q3 + EPS);
              expect(p85).not.toBeNull();
              expect(q.q3).toBeLessThanOrEqual((p85 ?? Infinity) + EPS);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('puts an item in the age sample exactly when it is started, not terminal and not in the Backlog', () => {
    fc.assert(
      fc.property(flowScenarioArb({ maxItems: 14 }), ({ specs, iterationStart, asOf }) => {
        for (const spec of specs) {
          if (spec.historyState === 'partial') continue;
          const flow = makeFlowItem(spec, { iterationStart, asOf });
          const outcome = computeItemOutcome({ ...flow, sets: SETS, iterationStart, asOf });
          const times = computeItemFlowTimes({
            ...flow,
            sets: SETS,
            backlogStatusIds: BACKLOG,
            calendar: ALL_DAYS_UTC,
            asOf,
            outcome,
          });
          const upTo = [spec.initialStatus, ...[...(spec.changes ?? [])]
            .sort((a, b) => a.at - b.at)
            .filter((c) => c.at <= asOf)
            .map((c) => c.to)];
          const status = upTo[upTo.length - 1] ?? spec.initialStatus;
          const terminal = SETS.terminal.includes(status) || SETS.cancelled.includes(status);
          const started = referenceStarted(spec, asOf) !== null;
          const expected = started && !BACKLOG.includes(status) && !terminal;
          expect(times.age !== null).toBe(expected);
        }
      }),
      { numRuns: 200 },
    );
  });
});
