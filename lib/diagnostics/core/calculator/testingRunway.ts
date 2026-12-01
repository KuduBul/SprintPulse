/**
 * Testing runway (flow-experiment-support R11) — `core/calculator/testingRunway.ts`.
 *
 * For each Item_Population member that entered a testing Stage after the
 * Iteration start (and up to the As_Of_Time), the first such entry is compared
 * with the Iteration planned end:
 *
 *  - `qa_runway` (`distribution`, "Working_Days"): Working_Days from the first
 *    testing entry to the planned end, clipped at 0 (an entry at or after the
 *    planned end is 0). Quartiles plus p85;
 *  - `late_to_testing_share` (`proportion`): numerator the members whose first
 *    entry was within the last `lateWindowHours` calendar hours before the
 *    planned end, or after it.
 *
 * A member that never entered testing is not in the sample population (R11.3). A
 * member already in testing at the start with no later entry is not either: the
 * Measure is about hand-offs during the Iteration. Without a testing Stage
 * mapped, both Measures are `unknown('TESTING_STAGE_NOT_MAPPED')`; without a
 * planned end they are `unknown('NO_SAMPLE')`.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const entry = firstTestingEntry({ ...flowItem, sets, iterationStart, asOf });
 *   // { known: true, value: 1_700_000_000_000 } or { known: true, value: null } (never entered)
 */
import {
  type ConfidenceThresholds,
  type MeasureItem,
  MEASURE_IDS_V2,
  buildMeasure,
  unknownMeasure,
} from '../measures';
import { type FlowItemInput, type StatusSets, buildStatusTimeline } from '../statusTimeline';
import type { Measure, QualityState, Tri } from '../types';
import { known, unknown } from '../types';
import { type WorkingCalendar, workingDays } from '../workingDays';

/** Default of `qaRunway.lateWindowHours` (R11.2). */
export const DEFAULT_LATE_WINDOW_HOURS = 72;

export interface TestingEntryInput extends FlowItemInput {
  sets: StatusSets;
  /** Iteration start, UTC ms. Entries must be strictly after it. */
  iterationStart: number;
  /** As_Of_Time, UTC ms. Entries after it are not yet known. */
  asOf: number;
}

/**
 * First instant after the Iteration start and up to the As_Of_Time at which the
 * item entered a testing status. `known(null)` when it did not.
 */
export function firstTestingEntry(input: TestingEntryInput): Tri<number | null> {
  const timeline = buildStatusTimeline(input.item, input.events, input.historyState);
  if (!timeline.known) return timeline;
  const testing = new Set(input.sets.testing);
  let previous = timeline.value.initialStatus;
  for (const change of timeline.value.changes) {
    const entered = testing.has(change.to) && !testing.has(previous);
    previous = change.to;
    if (change.at > input.asOf) break;
    if (entered && change.at > input.iterationStart) return known(change.at);
  }
  return known(null);
}

/** One member's first testing entry with its Quality_State. */
export interface TestingRunwayItem {
  entry: Tri<number | null>;
  qualityState?: QualityState;
}

export interface TestingRunwayOptions {
  /** True when at least one status is mapped as testing. */
  testingMapped: boolean;
  /** Iteration planned end, UTC ms, or null when the source gave none. */
  plannedEnd: number | null;
  lateWindowHours: number;
  calendar: WorkingCalendar;
  thresholds: ConfidenceThresholds;
}

/** Computes `qa_runway` and `late_to_testing_share` (R11.1–R11.3). */
export function computeTestingRunwayMeasures(
  items: readonly TestingRunwayItem[],
  options: TestingRunwayOptions,
): Measure[] {
  const { testingMapped, plannedEnd, lateWindowHours, calendar, thresholds } = options;
  const runwayId = MEASURE_IDS_V2.qaRunway;
  const lateId = MEASURE_IDS_V2.lateToTestingShare;
  const gate = (reason: 'TESTING_STAGE_NOT_MAPPED' | 'NO_SAMPLE'): Measure[] => [
    unknownMeasure({ id: runwayId, kind: 'distribution', unit: 'Working_Days', reason, samplePopulationSize: items.length }),
    unknownMeasure({ id: lateId, kind: 'proportion', unit: 'ratio (0 to 1)', reason, samplePopulationSize: items.length }),
  ];
  if (!testingMapped) return gate('TESTING_STAGE_NOT_MAPPED');
  if (plannedEnd === null) return gate('NO_SAMPLE');

  // Sample population: members with a testing entry, or whose entry is unknown.
  const sample = items.filter((i) => !i.entry.known || i.entry.value !== null);
  const lateFrom = plannedEnd - lateWindowHours * 3_600_000;
  const quality = (i: TestingRunwayItem): QualityState => i.qualityState ?? 'complete';

  const runway: MeasureItem[] = sample.map((i) => {
    if (!i.entry.known) return { value: unknown<number>(i.entry.reason), qualityState: quality(i) };
    const entry = i.entry.value as number;
    const days = entry >= plannedEnd ? known(0) : workingDays(entry, plannedEnd, calendar);
    return { value: days, qualityState: quality(i) };
  });
  const late: MeasureItem[] = sample.map((i) => ({
    value: i.entry.known ? known((i.entry.value as number) >= lateFrom ? 1 : 0) : unknown<number>(i.entry.reason),
    qualityState: quality(i),
  }));

  return [
    buildMeasure({
      id: runwayId,
      kind: 'distribution',
      unit: 'Working_Days',
      population: runway,
      thresholds,
      includeP85: true,
    }),
    buildMeasure({
      id: lateId,
      kind: 'proportion',
      unit: 'ratio (0 to 1)',
      population: late,
      thresholds,
      isNumerator: (v) => v === 1,
    }),
  ];
}
