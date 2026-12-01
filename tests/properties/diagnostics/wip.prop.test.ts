/**
 * WIP property test for `core/calculator/wip.ts`.
 *
 *  - Property FX-P5: series consistency (flow-experiment-support R5.4)
 *
 * Statement: the last point of `wip_series` equals `wip_count`; no point exceeds
 * the number of items in the series' sample; the series has at most 62 points;
 * every point matches an independent per-instant reference; and every point
 * except the last sits on the local end of a Working_Day in the business
 * timezone. A series never invents points for items with unusable history: they
 * are counted in the excluded-unknown count.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { computeWip, wipSeriesInstants } from '@/lib/diagnostics/core/calculator/wip';
import { MEASURE_IDS_V2, measureInvariantViolations } from '@/lib/diagnostics/core/measures';
import {
  isWorkingDay,
  localDateKey,
  localMidnight,
  type WorkingCalendar,
} from '@/lib/diagnostics/core/workingDays';
import { acceptedWorkingCalendarArb } from './arbitraries';
import { flowScenarioArb } from './flowArbitraries';
import { BACKLOG, SETS, makeFlowItem, memberAtReference, type FlowItemSpec } from './flowFixtures';

const THRESHOLDS = { minSampleSize: 1, minCompleteness: 0 };

/** Independent reference: is the item in WIP at `t`? Full-history items only. */
function referenceWip(spec: FlowItemSpec, t: number): boolean {
  const timeline = [
    spec.initialStatus,
    ...[...(spec.changes ?? [])].sort((a, b) => a.at - b.at).filter((c) => c.at <= t).map((c) => c.to),
  ];
  const status = timeline[timeline.length - 1] ?? spec.initialStatus;
  const terminal = SETS.terminal.includes(status) || SETS.cancelled.includes(status);
  return memberAtReference(spec, t) && !BACKLOG.includes(status) && !terminal;
}

function runWip(specs: FlowItemSpec[], iterationStart: number, asOf: number, calendar: WorkingCalendar) {
  const items = specs.map((s) => makeFlowItem(s, { iterationStart, asOf }));
  return computeWip({
    items,
    sets: SETS,
    backlogStatusIds: BACKLOG,
    calendar,
    iterationStart,
    asOf,
    thresholds: THRESHOLDS,
  });
}

describe('Property FX-P5: WIP series consistency', () => {
  it('the last point equals wip_count and every point matches the reference', () => {
    fc.assert(
      fc.property(
        flowScenarioArb({ maxDays: 25 }),
        acceptedWorkingCalendarArb,
        ({ specs, iterationStart, asOf }, calendar) => {
          const { wipCount, wipSeries, issues } = runWip(specs, iterationStart, asOf, calendar);
          for (const m of [wipCount, wipSeries]) expect(measureInvariantViolations(m)).toEqual([]);
          expect(wipCount.id).toBe(MEASURE_IDS_V2.wipCount);
          expect(wipSeries.id).toBe(MEASURE_IDS_V2.wipSeries);
          expect(issues).toEqual([]);

          const fullHistory = specs.filter((s) => s.historyState !== 'partial');
          expect(wipSeries.excludedUnknown).toBe(specs.length - fullHistory.length);
          expect(wipCount.excludedUnknown).toBe(specs.length - fullHistory.length);
          if (fullHistory.length === 0) return;

          const points = wipSeries.series ?? [];
          expect(points.length).toBeGreaterThan(0);
          expect(points.length).toBeLessThanOrEqual(62);
          const last = points[points.length - 1];
          expect(last?.at.utcMs).toBe(asOf);
          expect(wipCount.value).toEqual(wipSeries.value);
          expect(last?.value).toBe(fullHistory.filter((s) => referenceWip(s, asOf)).length);

          let previous = -Infinity;
          points.forEach((point, index) => {
            expect(point.at.utcMs).toBeGreaterThan(previous);
            previous = point.at.utcMs;
            expect(point.value).toBeLessThanOrEqual(fullHistory.length);
            expect(point.value).toBe(fullHistory.filter((s) => referenceWip(s, point.at.utcMs)).length);
            if (index < points.length - 1) {
              // A Working_Day boundary: local midnight that ends a working date.
              const endedDay = localDateKey(point.at.utcMs - 1, calendar.tz);
              expect(isWorkingDay(endedDay, calendar)).toBe(true);
              expect(localMidnight(localDateKey(point.at.utcMs, calendar.tz), calendar.tz)).toBe(
                point.at.utcMs,
              );
            }
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it('breaks the count down by Stage, summing to the value', () => {
    fc.assert(
      fc.property(flowScenarioArb(), ({ specs, iterationStart, asOf }) => {
        const { wipCount } = runWip(specs, iterationStart, asOf, {
          tz: 'UTC',
          workingWeekdays: [1, 2, 3, 4, 5],
          holidays: [],
        });
        if (wipCount.value.known && typeof wipCount.value.value === 'number') {
          const sum = (wipCount.breakdown ?? []).reduce((s, e) => s + e.value, 0);
          expect(sum).toBe(wipCount.value.value);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('keeps the most recent 62 points and reports SERIES_TRUNCATED on a long Iteration', () => {
    fc.assert(
      fc.property(
        flowScenarioArb({ minDays: 100, maxDays: 140 }),
        ({ specs, iterationStart, asOf }) => {
          const calendar: WorkingCalendar = {
            tz: 'UTC',
            workingWeekdays: [1, 2, 3, 4, 5, 6, 7],
            holidays: [],
          };
          const { wipCount, wipSeries, issues } = runWip(specs, iterationStart, asOf, calendar);
          expect(wipSeries.series === undefined || wipSeries.series.length === 62).toBe(true);
          expect(issues.map((i) => i.code)).toEqual(['SERIES_TRUNCATED']);
          expect(measureInvariantViolations(wipSeries)).toEqual([]);
          if (wipSeries.value.known) expect(wipSeries.value).toEqual(wipCount.value);
        },
      ),
      { numRuns: 30 },
    );
  });

  it('lists ascending instants ending at the As_Of_Time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 * 24 }),
        fc.integer({ min: 0, max: 30 * 24 }),
        acceptedWorkingCalendarArb,
        (startHours, spanHours, calendar) => {
          const start = Date.UTC(2025, 0, 6) + startHours * 3_600_000;
          const asOf = start + spanHours * 3_600_000;
          const instants = wipSeriesInstants(start, asOf, calendar);
          expect(instants).not.toBeNull();
          expect(instants?.[instants.length - 1]).toBe(asOf);
          for (let i = 1; i < (instants?.length ?? 0); i += 1) {
            expect(instants?.[i] ?? 0).toBeGreaterThan(instants?.[i - 1] ?? 0);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
