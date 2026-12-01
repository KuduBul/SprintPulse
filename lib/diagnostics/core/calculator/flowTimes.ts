/**
 * Started instant, item age, cycle time and lead time
 * (flow-experiment-support R6) — `core/calculator/flowTimes.ts`.
 *
 * Started_Instant: the first instant the Work_Item was in a status outside the
 * Backlog_Status_Set. A Work_Item created directly outside the set starts at its
 * creation instant. The clock then runs until the Work_Item reaches Done and
 * includes time spent blocked or waiting (R6.3). A Work_Item that returns to the
 * Backlog and starts again keeps its first Started_Instant for `cycle_time`
 * (R6.5).
 *
 * Measures (all `distribution`, unit "Working_Days", quartiles plus p85 by linear
 * interpolation between closest ranks):
 *  - `item_age`: started and not terminal at the As_Of_Time, from the
 *    Started_Instant to the As_Of_Time. A Work_Item that is back in the Backlog
 *    at the As_Of_Time is not started and is left out (R6.5). A reopened item is
 *    not terminal at the As_Of_Time and so counts here, not in `cycle_time`;
 *  - `cycle_time`: Done_Items, from the Started_Instant to the instant the item
 *    last entered its Done status;
 *  - `lead_time`: the same Done_Items, from creation to the same instant. It does
 *    not read the Backlog_Status_Set, so it is unaffected when that is empty.
 *
 * Without a configured Backlog_Status_Set `item_age` and `cycle_time` are
 * `unknown('BACKLOG_NOT_CONFIGURED')`; there is no Stage-based fallback (R6.1).
 * The Started_Instant is never earlier than creation and never later than the
 * end instant, so 0 ≤ cycle time ≤ lead time (R6.6).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const times = computeItemFlowTimes({ ...flowItem, sets, backlogStatusIds, calendar, asOf, outcome });
 *   times.startedAt;   // { known: true, value: 1_700_000_000_000 } or null value when never started
 */
import {
  type ConfidenceThresholds,
  type MeasureItem,
  MEASURE_IDS_V2,
  buildMeasure,
  unknownMeasure,
} from '../measures';
import {
  type FlowItemInput,
  type StatusSets,
  buildStatusTimeline,
  isTerminalStatus,
  statusAt,
} from '../statusTimeline';
import type { Measure, QualityState, Tri } from '../types';
import { known, unknown } from '../types';
import { type WorkingCalendar, workingDays } from '../workingDays';
import type { ItemOutcome } from './outcomes';

export interface FlowTimesInput extends FlowItemInput {
  sets: StatusSets;
  /** The configured Backlog_Status_Set; empty or absent → `BACKLOG_NOT_CONFIGURED`. */
  backlogStatusIds: readonly string[] | undefined;
  calendar: WorkingCalendar;
  /** As_Of_Time, UTC ms. */
  asOf: number;
  outcome: ItemOutcome;
}

/**
 * Per-item flow times. A `null` sample field means the item is not in that
 * Measure's sample population (not started, not terminal-free, not Done).
 */
export interface ItemFlowTimes {
  /** Started_Instant (UTC ms); `null` value when never started by the As_Of_Time. */
  startedAt: Tri<number | null>;
  age: Tri<number> | null;
  cycleTime: Tri<number> | null;
  leadTime: Tri<number> | null;
}

/**
 * First instant at or before `asOf` the item was outside the Backlog_Status_Set,
 * never earlier than creation (R6.1). `null` when it never left the Backlog.
 */
export function startedInstant(
  timeline: { initialStatus: string; changes: { at: number; to: string }[] },
  backlog: ReadonlySet<string>,
  createdAt: number,
  asOf: number,
): number | null {
  if (!backlog.has(timeline.initialStatus)) return createdAt;
  for (const change of timeline.changes) {
    if (change.at > asOf) break;
    if (!backlog.has(change.to)) return Math.max(change.at, createdAt);
  }
  return null;
}

/** Computes the Started_Instant, age, cycle time and lead time of one item (R6.1–R6.5). */
export function computeItemFlowTimes(input: FlowTimesInput): ItemFlowTimes {
  const { item, events, historyState, sets, calendar, asOf, outcome } = input;
  const backlogIds = input.backlogStatusIds ?? [];
  const createdAt = item.createdAt.utcMs;

  const timeline = buildStatusTimeline(item, events, historyState);
  if (!timeline.known) {
    // No Full_History: nothing about the clock can be stated (R6.1).
    return {
      startedAt: timeline,
      age: timeline,
      cycleTime: outcome.done.known && !outcome.done.value ? null : unknown(timeline.reason),
      leadTime: outcome.done.known && !outcome.done.value ? null : unknown(timeline.reason),
    };
  }

  // Lead time and cycle time share the end instant: the last entry into Done.
  const isDone = outcome.done;
  const end = outcome.doneAt;
  const leadTime: Tri<number> | null = !isDone.known
    ? unknown(isDone.reason)
    : !isDone.value || end === null
      ? null
      : workingDays(Math.min(createdAt, end), end, calendar);

  if (backlogIds.length === 0) {
    const notConfigured = unknown<number>('BACKLOG_NOT_CONFIGURED');
    return {
      startedAt: unknown('BACKLOG_NOT_CONFIGURED'),
      age: notConfigured,
      cycleTime: notConfigured,
      leadTime,
    };
  }

  const backlog = new Set(backlogIds);
  const started = startedInstant(timeline.value, backlog, createdAt, asOf);

  // item_age: started and not terminal at the As_Of_Time (R6.2, R6.5).
  const statusNow = statusAt(timeline.value, asOf);
  const inAgeSample = started !== null && !backlog.has(statusNow) && !isTerminalStatus(statusNow, sets);
  const age: Tri<number> | null = inAgeSample
    ? workingDays(Math.min(started, asOf), asOf, calendar)
    : null;

  // cycle_time: Done_Items, from the first Started_Instant (R6.3, R6.5).
  const cycleTime: Tri<number> | null = !isDone.known
    ? unknown(isDone.reason)
    : !isDone.value || end === null
      ? null
      : started === null
        ? unknown('NO_SAMPLE')
        : workingDays(Math.min(started, end), end, calendar);

  return { startedAt: known(started), age, cycleTime, leadTime };
}

/** One member's flow times with its Quality_State. */
export interface FlowTimeMeasureItem {
  sourceId: string;
  times: ItemFlowTimes;
  qualityState?: QualityState;
}

/**
 * Computes `item_age`, `cycle_time` and `lead_time` (R6.2, R6.3, R6.4). With no
 * Backlog_Status_Set the first two are `unknown('BACKLOG_NOT_CONFIGURED')`;
 * `lead_time` is unaffected (R6.1).
 */
export function computeFlowTimeMeasures(
  items: readonly FlowTimeMeasureItem[],
  options: { backlogConfigured: boolean; thresholds: ConfidenceThresholds },
): Measure[] {
  const { thresholds } = options;
  const sample = (pick: (t: ItemFlowTimes) => Tri<number> | null): MeasureItem[] =>
    items.flatMap((i) => {
      const value = pick(i.times);
      return value === null ? [] : [{ value, qualityState: i.qualityState ?? 'complete' }];
    });
  const distribution = (id: string, pick: (t: ItemFlowTimes) => Tri<number> | null): Measure =>
    buildMeasure({
      id,
      kind: 'distribution',
      unit: 'Working_Days',
      population: sample(pick),
      thresholds,
      includeP85: true,
    });
  const notConfigured = (id: string): Measure =>
    unknownMeasure({
      id,
      kind: 'distribution',
      unit: 'Working_Days',
      reason: 'BACKLOG_NOT_CONFIGURED',
      samplePopulationSize: items.length,
    });

  return [
    options.backlogConfigured
      ? distribution(MEASURE_IDS_V2.itemAge, (t) => t.age)
      : notConfigured(MEASURE_IDS_V2.itemAge),
    options.backlogConfigured
      ? distribution(MEASURE_IDS_V2.cycleTime, (t) => t.cycleTime)
      : notConfigured(MEASURE_IDS_V2.cycleTime),
    distribution(MEASURE_IDS_V2.leadTime, (t) => t.leadTime),
  ];
}
