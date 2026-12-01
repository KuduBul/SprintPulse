/**
 * Work in progress (flow-experiment-support R5) — `core/calculator/wip.ts`.
 *
 * A Work_Item is in WIP at an instant when all of these hold:
 *  - it is an Iteration_Member at that instant (a membership interval is open);
 *  - it is started: its status at that instant is not in the Backlog_Status_Set;
 *  - it is not in a terminal Stage (terminal or cancelled set) at that instant.
 *
 * Items waiting in a status such as dependency, discovery or ready count as WIP
 * once they have left the Backlog_Status_Set (R5.1). There is no Stage-based
 * fallback: with an empty `backlogStatusIds`, `wip_count` and `wip_series` are
 * `unknown('BACKLOG_NOT_CONFIGURED')` (R5.5).
 *
 * `wip_count` is the count at the As_Of_Time with a breakdown by Stage name.
 * `wip_series` has one point per Working_Day boundary in the business timezone
 * (local end of each Working_Day) from the Iteration start to the As_Of_Time,
 * and a final point at the As_Of_Time itself, so the last point equals
 * `wip_count` (R5.4). At most 62 points are kept (the most recent ones); a
 * truncation is reported as the `SERIES_TRUNCATED` Quality_Issue (R5.2).
 *
 * A Work_Item without Full_History or iteration membership history is excluded
 * from every point and counted in the excluded-unknown count (R5.3).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const { wipCount, wipSeries, issues } = computeWip({
 *     items, sets, backlogStatusIds: ['10'], calendar, iterationStart, asOf, thresholds,
 *   });
 */
import { TZDate } from '@date-fns/tz';
import { stageForStatus } from '../asOfReconstructor';
import {
  type ConfidenceThresholds,
  MAX_SERIES_POINTS,
  MEASURE_IDS_V2,
  buildMeasure,
  buildSeriesMeasure,
  truncateSeries,
  unknownMeasure,
  worseQuality,
} from '../measures';
import { buildQualityIssue } from '../qualityState';
import {
  type FlowItemInput,
  type StatusSets,
  type StatusTimeline,
  buildStatusTimeline,
  isMemberAt,
  isTerminalStatus,
  statusAt,
} from '../statusTimeline';
import type { Instant, Measure, QualityIssue, QualityState, Stage, UnknownReason } from '../types';
import {
  type WorkingCalendar,
  isValidTimeZone,
  isWorkingDay,
  localDateKey,
  localMidnight,
  nextDateKey,
} from '../workingDays';

export interface WipInput {
  /** Item_Population members with their events and reconstructed membership. */
  items: readonly FlowItemInput[];
  sets: StatusSets;
  /** The configured Backlog_Status_Set. Empty or absent → `BACKLOG_NOT_CONFIGURED`. */
  backlogStatusIds: readonly string[] | undefined;
  calendar: WorkingCalendar;
  /** Iteration start, UTC ms. */
  iterationStart: number;
  /** As_Of_Time, UTC ms. */
  asOf: number;
  thresholds: ConfidenceThresholds;
  /** Per-item Quality_State (R15.11); absent → `complete`. */
  itemQuality?: ReadonlyMap<string, QualityState>;
}

export interface WipResult {
  wipCount: Measure;
  wipSeries: Measure;
  /** `SERIES_TRUNCATED` when the series was cut to 62 points. */
  issues: QualityIssue[];
}

/** An item prepared once for evaluation at many instants. */
interface PreparedItem {
  input: FlowItemInput;
  timeline: StatusTimeline | null;
  unknownReason: UnknownReason | null;
}

function prepare(input: FlowItemInput): PreparedItem {
  const timeline = buildStatusTimeline(input.item, input.events, input.historyState);
  if (!timeline.known) {
    return { input, timeline: null, unknownReason: timeline.reason };
  }
  if (!input.membership.intervals.known) {
    return { input, timeline: null, unknownReason: 'ITERATION_HISTORY' };
  }
  return { input, timeline: timeline.value, unknownReason: null };
}

/**
 * The item's WIP state at `instant`: `null` when the item is not in WIP, or the
 * Stage name of its status (R5.1). Only valid for a prepared (known) item.
 */
function wipStageAt(
  prepared: PreparedItem,
  instant: number,
  sets: StatusSets,
  backlog: ReadonlySet<string>,
): Stage | null {
  if (prepared.timeline === null) return null;
  const member = isMemberAt(prepared.input.membership, instant);
  if (!member.known || !member.value) return null;
  const status = statusAt(prepared.timeline, instant);
  if (backlog.has(status) || isTerminalStatus(status, sets)) return null;
  return stageForStatus(status, sets);
}

/** Formats the business-timezone offset at `utcMs` as "+HH:MM". */
function offsetString(utcMs: number, tz: string): string {
  const minutes = -new TZDate(utcMs, tz).getTimezoneOffset();
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/** Guard against an unbounded loop on an absurd Iteration range. */
const MAX_DAYS_SCANNED = 4000;

/**
 * The instants of the series, ascending: the local end of every Working_Day that
 * ends before the As_Of_Time, then the As_Of_Time itself (R5.2). Returns `null`
 * when the calendar cannot yield boundaries (invalid timezone or no working days).
 */
export function wipSeriesInstants(
  iterationStart: number,
  asOf: number,
  calendar: WorkingCalendar,
): number[] | null {
  if (!isValidTimeZone(calendar.tz) || calendar.workingWeekdays.length === 0) return null;
  const instants: number[] = [];
  let scanned = 0;
  for (
    let day = localDateKey(iterationStart, calendar.tz);
    localMidnight(day, calendar.tz) < asOf && scanned < MAX_DAYS_SCANNED;
    day = nextDateKey(day)
  ) {
    scanned += 1;
    const end = localMidnight(nextDateKey(day), calendar.tz);
    if (isWorkingDay(day, calendar) && end < asOf && end > iterationStart) instants.push(end);
  }
  instants.push(asOf);
  return instants;
}

/** `SERIES_TRUNCATED` (R5.2): the series was cut to its most recent 62 points. */
export function seriesTruncatedIssue(itemsTotal: number): QualityIssue {
  return buildQualityIssue(
    {
      code: 'SERIES_TRUNCATED',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures: [MEASURE_IDS_V2.wipSeries],
      affectedItemCount: 0,
      remediation: `The Iteration covers more than ${MAX_SERIES_POINTS} working days, so the WIP series keeps only its most recent ${MAX_SERIES_POINTS} points.`,
    },
    itemsTotal,
  );
}

/**
 * Computes `wip_count` and `wip_series` (R5.1–R5.5). The count and every series
 * point are produced by the same function, so the last point equals the count
 * (R5.4).
 */
export function computeWip(input: WipInput): WipResult {
  const { items, sets, calendar, iterationStart, asOf, thresholds } = input;
  const backlogIds = input.backlogStatusIds ?? [];
  const populationSize = items.length;

  // R5.5: no Stage-based fallback for "started".
  if (backlogIds.length === 0) {
    const notConfigured = (id: string, kind: 'count' | 'series') =>
      unknownMeasure({
        id,
        kind,
        unit: 'Work_Items',
        reason: 'BACKLOG_NOT_CONFIGURED',
        samplePopulationSize: populationSize,
      });
    return {
      wipCount: notConfigured(MEASURE_IDS_V2.wipCount, 'count'),
      wipSeries: notConfigured(MEASURE_IDS_V2.wipSeries, 'series'),
      issues: [],
    };
  }

  const backlog = new Set(backlogIds);
  const prepared = items.map(prepare);

  // wip_count at the As_Of_Time, with a Stage breakdown (R5.1).
  const wipCount = buildMeasure({
    id: MEASURE_IDS_V2.wipCount,
    kind: 'count',
    unit: 'Work_Items',
    population: prepared.map((p) => {
      const quality = input.itemQuality?.get(p.input.item.sourceId) ?? 'complete';
      if (p.unknownReason !== null) {
        return { value: { known: false as const, reason: p.unknownReason }, qualityState: quality };
      }
      const stage = wipStageAt(p, asOf, sets, backlog);
      return {
        value: { known: true as const, value: stage === null ? 0 : 1 },
        qualityState: quality,
        ...(stage === null ? {} : { key: stage }),
      };
    }),
    thresholds,
    breakdown: true,
  });

  // wip_series at each Working_Day boundary (R5.2, R5.3).
  const instants = wipSeriesInstants(iterationStart, asOf, calendar);
  if (instants === null) {
    return {
      wipCount,
      wipSeries: unknownMeasure({
        id: MEASURE_IDS_V2.wipSeries,
        kind: 'series',
        unit: 'Work_Items',
        reason: 'WORKING_CALENDAR_INVALID',
        samplePopulationSize: populationSize,
      }),
      issues: [],
    };
  }

  const knownItems = prepared.filter((p) => p.unknownReason === null);
  const points = instants.map((at) => ({
    at: { utcMs: at, sourceOffset: offsetString(at, calendar.tz) } satisfies Instant,
    value: knownItems.filter((p) => wipStageAt(p, at, sets, backlog) !== null).length,
  }));
  const { truncated } = truncateSeries(points);
  const qualityState = knownItems.reduce<QualityState>(
    (acc, p) => worseQuality(acc, input.itemQuality?.get(p.input.item.sourceId) ?? 'complete'),
    'complete',
  );
  const wipSeries = buildSeriesMeasure({
    id: MEASURE_IDS_V2.wipSeries,
    unit: 'Work_Items',
    points,
    samplePopulationSize: populationSize,
    excludedUnknown: populationSize - knownItems.length,
    thresholds,
    qualityState,
  });

  return {
    wipCount,
    wipSeries,
    issues: truncated ? [seriesTruncatedIssue(populationSize)] : [],
  };
}
