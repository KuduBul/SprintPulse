/**
 * Comparison of baseline and experiment Iterations (flow-experiment-support
 * R14.2, R14.3, R17.3-R17.5) — `core/comparison.ts`.
 *
 * Pure function of plain Snapshot summaries: no clock, no I/O, no framework or
 * connector imports, and no access to Work_Item rows, so no person or item data
 * can reach a comparison.
 *
 * Rules (design FX7, FX10):
 *  - Sprints are the unit: a period summary is the MEDIAN of the per-Iteration
 *    values that are known (linear interpolation between closest ranks), with
 *    the minimum, maximum and the count of known values. Never pooled totals.
 *  - A difference is `experiment median − baseline median`, with the word
 *    `higher`, `lower` or `same` (same at {@link DISPLAY_DECIMALS} decimals).
 *    No verdict words and no ranking.
 *  - Comparability: a Snapshot is compared only with Snapshots that carry the
 *    same Definition_Hash. A Snapshot with another hash (or none) is shown as
 *    not comparable and never enters a summary or a difference. For the
 *    threshold-dependent Measures the resolved thresholds must also match.
 *  - Unknown values are excluded from summaries and COUNTED; they are never
 *    treated as zero.
 *  - An in-progress Snapshot is shown but kept out of summaries unless the
 *    caller includes it.
 */
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import type { BreakdownEntry, Confidence, Measure, QualityState, Quartiles } from './types';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export type ExperimentPeriodName = 'baseline' | 'experiment';

/** Decimals at which two period medians count as the same. */
export const DISPLAY_DECIMALS = 2;

/** Fewer known values than this in a period attaches the few-Sprints note. */
export const FEW_SPRINTS_THRESHOLD = 3;

export type DifferenceWord = 'higher' | 'lower' | 'same';

/** Measures whose value depends on the resolved thresholds (R14.3). */
export const THRESHOLD_DEPENDENT_MEASURES: readonly string[] = ['ageing_wip_rate', 'testing_wait_rate'];

/** Row groups, in display order (R17.1). */
export const COMPARISON_GROUPS = [
  {
    id: 'reliability',
    label: 'Reliability',
    measures: [
      'commitment_completion_rate',
      'done_count',
      'cancelled_count',
      'scope_added_share',
      'scope_removed_share',
      'carry_over_rate',
    ],
  },
  {
    id: 'flow',
    label: 'Flow',
    measures: ['cycle_time', 'lead_time', 'item_age', 'wip_count', 'wip_series'],
  },
  { id: 'demand', label: 'Demand', measures: ['demand_mix_items', 'demand_mix_done'] },
  {
    id: 'dependencies',
    label: 'Dependencies',
    measures: ['blocked_time_by_category', 'blocking_incidence_per_10', 'ready_at_commitment_rate'],
  },
  {
    id: 'testing',
    label: 'Testing',
    measures: ['qa_runway', 'late_to_testing_share', 'status_age', 'time_in_testing'],
  },
  {
    id: 'data_quality',
    label: 'Data quality',
    measures: ['blocking_signal', 'classification_coverage', 'blocker_category_coverage', 'clone_warning', 'close_lag_hours'],
  },
] as const;

export type ComparisonGroupId = (typeof COMPARISON_GROUPS)[number]['id'];

/** Rows in the Data quality group that are not Measures. */
export const SIGNAL_ROWS = ['blocking_signal', 'clone_warning', 'close_lag_hours'] as const;
export type SignalRowId = (typeof SIGNAL_ROWS)[number];

const isSignalRow = (id: string): id is SignalRowId => (SIGNAL_ROWS as readonly string[]).includes(id);

/**
 * Configuration groups named when two Snapshots differ (R14.2). Maps a key of
 * the canonical definition to the group a Facilitator would look for.
 */
export const DEFINITION_GROUP_OF_KEY: Readonly<Record<string, string>> = {
  measureSetVersion: 'Measure set',
  deliveryItemTypes: 'Item population',
  excludedItemTypes: 'Item population',
  excludeClonedItems: 'Item population',
  sets: 'Status sets and stages',
  stageRanks: 'Status sets and stages',
  backlogStatusIds: 'Backlog statuses',
  demandClassification: 'Demand classification',
  blockerCategory: 'Blocker category',
  readiness: 'Readiness',
  qaRunway: 'Testing runway',
  timezone: 'Working calendar',
  holidays: 'Working calendar',
  workingWeekdays: 'Working calendar',
  retroPoint: 'Retro point',
};

/** Shown when a Snapshot has no stored definition to compare. */
export const DEFINITIONS_NOT_RECORDED_GROUP = 'Definitions not recorded for this Snapshot';

/** Shown when the thresholds differ for a threshold-dependent Measure. */
export const THRESHOLDS_GROUP = 'Thresholds';

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/** What the comparison reads from one published Snapshot. Plain data. */
export interface SnapshotSummary {
  snapshotId: string;
  revision: number | null;
  /** UTC ISO of the As_Of_Time. */
  asOf: string;
  measureSetVersion: number;
  definitionHash: string | null;
  /** The canonical definition object, for naming differing groups. */
  definition: Record<string, unknown> | null;
  /** Stable text of the resolved thresholds; equal text means equal thresholds. */
  thresholdSignature: string;
  blockingSignal: 'recorded' | 'absent' | null;
  closeLagHours: number | null;
  /** True when the Quality_Issue for bulk clones is present. */
  cloneWarning: boolean;
  qualityState: QualityState;
  /** The Snapshot was built while the Iteration was active. */
  inProgress: boolean;
  measures: readonly Measure[];
  /** How the As_Of_Time was chosen ("retro_point", "completion", …). Omitted when unknown. */
  asOfMode?: string;
  /** IANA timezone the Snapshot's configuration used, for showing when it was measured. */
  timezone?: string;
  /**
   * The board has a retro point rule and this Snapshot was not measured at it.
   * Such a Snapshot is shown but never counts in a period summary.
   */
  notAtRetroPoint?: boolean;
}

/** One Iteration column: its place in the experiment and its Snapshot, if any. */
export interface ComparisonColumnInput {
  iterationId: string;
  iterationName: string;
  period: ExperimentPeriodName;
  ordinal: number;
  /** UTC ISO start of the Iteration, when known. */
  startTime: string | null;
  endTime: string | null;
  snapshot: SnapshotSummary | null;
}

export interface ComparisonOptions {
  /** Include in-progress Snapshots in period summaries. Default false. */
  includeInProgress?: boolean;
  /** Definition_Hash of the current Team_Configuration; marks columns as current. */
  currentDefinitionHash?: string | null;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type CellState =
  | 'value'
  | 'unknown'
  | 'not_in_measure_set'
  | 'no_snapshot'
  | 'not_comparable';

export interface ComparisonCell {
  iterationId: string;
  state: CellState;
  /** Scalar for summaries: the number, or the median of a distribution. */
  value: number | null;
  quartiles: Quartiles | null;
  p85: number | null;
  unknownReason: string | null;
  unit: string | null;
  numerator: number | null;
  denominator: number | null;
  samplePopulationSize: number | null;
  sampleSize: number | null;
  excludedUnknown: number | null;
  confidence: Confidence | null;
  qualityState: QualityState | null;
  breakdown: BreakdownEntry[];
  series: { utcMs: number; value: number }[];
  /** Text for a signal row (recorded, absent, yes, no, hours). */
  text: string | null;
  /** Configuration groups that differ from the reference, for a not-comparable cell. */
  differingGroups: string[];
  /** True when the cell entered the period summary. */
  inSummary: boolean;
}

export interface PeriodSummary {
  median: number;
  min: number;
  max: number;
  /** Iterations with a known, comparable value in the summary. */
  n: number;
  /** Cells left out because the value was unknown (counted, never zero). */
  excludedUnknown: number;
  /** Cells left out because the definitions differ. */
  excludedNotComparable: number;
  /** Cells left out because the Snapshot is in progress. */
  excludedInProgress: number;
  /** Cells left out because the Snapshot was not measured at the retro point. Present only when above 0. */
  excludedNotAtRetroPoint?: number;
  /** The fixed note when fewer than 3 Iterations have a known value. */
  note: string | null;
}

export interface PeriodDifference {
  /** `experiment median − baseline median`, unrounded. */
  value: number;
  word: DifferenceWord;
}

export interface ComparisonRow {
  id: string;
  kind: 'measure' | 'signal';
  group: ComparisonGroupId;
  unit: string | null;
  cells: ComparisonCell[];
  /** Null for signal rows and series rows, and when no value is known. */
  baseline: PeriodSummary | null;
  experiment: PeriodSummary | null;
  difference: PeriodDifference | null;
}

export interface ComparisonColumn {
  iterationId: string;
  iterationName: string;
  period: ExperimentPeriodName;
  ordinal: number;
  startTime: string | null;
  endTime: string | null;
  snapshotId: string | null;
  revision: number | null;
  asOf: string | null;
  measureSetVersion: number | null;
  definitionHash: string | null;
  qualityState: QualityState | null;
  inProgress: boolean;
  /** True when this column's Snapshot was built with the current definitions. */
  isCurrentDefinition: boolean | null;
  /** True when this Snapshot is compared with the reference definitions. */
  comparable: boolean;
  /** True when its values count in period summaries. */
  inSummary: boolean;
  differingGroups: string[];
  /** How the As_Of_Time was chosen; present only when the Snapshot records it. */
  asOfMode?: string;
  /** Business timezone of the Snapshot's configuration; present only when recorded. */
  asOfTimezone?: string;
  /** True (present only then) when a retro rule exists and this Snapshot is not at it. */
  notAtRetroPoint?: true;
}

export interface ComparisonGroup {
  id: ComparisonGroupId;
  label: string;
  rows: ComparisonRow[];
}

export interface ComparisonResult {
  columns: ComparisonColumn[];
  groups: ComparisonGroup[];
  /** Definition_Hash the comparable Snapshots share; null when there is none. */
  referenceHash: string | null;
  includeInProgress: boolean;
  statement: string;
}

// ---------------------------------------------------------------------------
// Numeric helpers
// ---------------------------------------------------------------------------

/** Linear interpolation between closest ranks over ascending values (R22.9, FX3). */
export function interpolatedPercentile(ascending: readonly number[], p: number): number | null {
  const n = ascending.length;
  if (n === 0) return null;
  const h = (n - 1) * p;
  const lower = Math.floor(h);
  const lo = ascending[lower] as number;
  const hi = (ascending[Math.min(lower + 1, n - 1)] ?? lo) as number;
  return lo + (h - lower) * (hi - lo);
}

function ascendingCopy(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

/** Median by linear interpolation; null for no values. */
export function medianOf(values: readonly number[]): number | null {
  return interpolatedPercentile(ascendingCopy(values), 0.5);
}

const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

/** `higher`, `lower` or `same` (same at the displayed precision). No other words exist. */
export function differenceWord(difference: number): DifferenceWord {
  const rounded = roundTo(difference, DISPLAY_DECIMALS);
  if (rounded > 0) return 'higher';
  if (rounded < 0) return 'lower';
  return 'same';
}

/** The fixed phrase for a difference word. */
export function differencePhrase(word: DifferenceWord): string {
  return PHRASES[word];
}

// ---------------------------------------------------------------------------
// Comparability
// ---------------------------------------------------------------------------

/** Groups whose canonical definition values differ between two definitions. */
export function differingDefinitionGroups(
  reference: Record<string, unknown> | null,
  other: Record<string, unknown> | null,
): string[] {
  if (reference === null || other === null) return [DEFINITIONS_NOT_RECORDED_GROUP];
  const groups = new Set<string>();
  const keys = new Set([...Object.keys(reference), ...Object.keys(other)]);
  for (const key of keys) {
    if (JSON.stringify(reference[key]) === JSON.stringify(other[key])) continue;
    groups.add(DEFINITION_GROUP_OF_KEY[key] ?? 'Other definitions');
  }
  return [...groups].sort();
}

/**
 * Whether two Snapshots may be compared for one Measure as far as thresholds go
 * (R14.3): Measures that depend on the resolved thresholds need equal
 * thresholds; every other Measure is unaffected.
 */
export function thresholdsComparable(
  measureId: string,
  snapshotSignature: string,
  referenceSignature: string | null,
): boolean {
  if (!THRESHOLD_DEPENDENT_MEASURES.includes(measureId)) return true;
  return referenceSignature === null || snapshotSignature === referenceSignature;
}

const startMs = (iso: string | null): number => {
  if (iso === null) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
};

interface ColumnPlan {
  input: ComparisonColumnInput;
  /** Snapshot present and its definition equals the reference. */
  comparable: boolean;
  /** Counts in period summaries (comparable and not excluded as in progress). */
  countable: boolean;
  differingGroups: string[];
}

/**
 * The reference definition is the one the latest counted Snapshot carries:
 * the latest by Iteration start among Snapshots that have a hash and count in
 * summaries, or among all Snapshots with a hash when none counts.
 */
function chooseReference(
  columns: readonly ComparisonColumnInput[],
  includeInProgress: boolean,
): SnapshotSummary | null {
  const withHash = columns.filter(
    (c): c is ComparisonColumnInput & { snapshot: SnapshotSummary } =>
      c.snapshot !== null && c.snapshot.definitionHash !== null,
  );
  const counted = withHash.filter(
    (c) => !c.snapshot.notAtRetroPoint && (includeInProgress || !c.snapshot.inProgress),
  );
  const pool = counted.length > 0 ? counted : withHash;
  let best: (typeof pool)[number] | null = null;
  for (const column of pool) {
    if (
      best === null ||
      startMs(column.startTime) > startMs(best.startTime) ||
      (startMs(column.startTime) === startMs(best.startTime) && column.iterationId > best.iterationId)
    ) {
      best = column;
    }
  }
  return best?.snapshot ?? null;
}

function planColumns(
  columns: readonly ComparisonColumnInput[],
  reference: SnapshotSummary | null,
  includeInProgress: boolean,
): ColumnPlan[] {
  return columns.map((input) => {
    const snapshot = input.snapshot;
    if (snapshot === null) {
      return { input, comparable: false, countable: false, differingGroups: [] };
    }
    const comparable =
      reference !== null &&
      snapshot.definitionHash !== null &&
      snapshot.definitionHash === reference.definitionHash;
    const differingGroups = comparable
      ? []
      : differingDefinitionGroups(reference?.definition ?? null, snapshot.definition);
    return {
      input,
      comparable,
      countable: comparable && !snapshot.notAtRetroPoint && (includeInProgress || !snapshot.inProgress),
      differingGroups,
    };
  });
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

function emptyCell(iterationId: string, state: CellState): ComparisonCell {
  return {
    iterationId,
    state,
    value: null,
    quartiles: null,
    p85: null,
    unknownReason: null,
    unit: null,
    numerator: null,
    denominator: null,
    samplePopulationSize: null,
    sampleSize: null,
    excludedUnknown: null,
    confidence: null,
    qualityState: null,
    breakdown: [],
    series: [],
    text: null,
    differingGroups: [],
    inSummary: false,
  };
}

function isQuartiles(value: unknown): value is Quartiles {
  return typeof value === 'object' && value !== null && 'median' in value;
}

function measureCell(plan: ColumnPlan, measure: Measure | undefined, referenceSignature: string | null): ComparisonCell {
  const { input } = plan;
  const snapshot = input.snapshot;
  if (snapshot === null) return emptyCell(input.iterationId, 'no_snapshot');

  const thresholdMismatch =
    measure !== undefined &&
    !thresholdsComparable(measure.id, snapshot.thresholdSignature, referenceSignature);

  if (!plan.comparable || thresholdMismatch) {
    const cell = emptyCell(input.iterationId, 'not_comparable');
    cell.differingGroups = plan.comparable ? [THRESHOLDS_GROUP] : plan.differingGroups;
    return cell;
  }
  if (measure === undefined) return emptyCell(input.iterationId, 'not_in_measure_set');

  const cell = emptyCell(input.iterationId, measure.value.known ? 'value' : 'unknown');
  cell.unit = measure.unit;
  cell.numerator = measure.numerator.known ? measure.numerator.value : null;
  cell.denominator = measure.denominator.known ? measure.denominator.value : null;
  cell.samplePopulationSize = measure.samplePopulationSize;
  cell.sampleSize = measure.sampleSize;
  cell.excludedUnknown = measure.excludedUnknown;
  cell.confidence = measure.confidence;
  cell.qualityState = measure.qualityState;
  cell.breakdown = measure.breakdown ? measure.breakdown.map((b) => ({ ...b })) : [];
  cell.series = (measure.series ?? []).map((p) => ({ utcMs: p.at.utcMs, value: p.value }));
  cell.p85 = measure.percentiles?.p85 ?? null;
  if (!measure.value.known) {
    cell.unknownReason = measure.value.reason;
    return cell;
  }
  const raw = measure.value.value;
  if (isQuartiles(raw)) {
    cell.quartiles = { q1: raw.q1, median: raw.median, q3: raw.q3 };
    cell.value = raw.median;
  } else {
    cell.value = raw;
  }
  return cell;
}

function signalCell(plan: ColumnPlan, id: SignalRowId): ComparisonCell {
  const { input } = plan;
  const snapshot = input.snapshot;
  if (snapshot === null) return emptyCell(input.iterationId, 'no_snapshot');
  // Signals describe the Snapshot itself, so they are shown whatever its definitions.
  const cell = emptyCell(input.iterationId, 'value');
  switch (id) {
    case 'blocking_signal':
      if (snapshot.blockingSignal === null) {
        cell.state = 'not_in_measure_set';
      } else {
        cell.text = snapshot.blockingSignal === 'absent' ? PHRASES.blockingNotRecorded : 'Blocking recorded';
      }
      break;
    case 'clone_warning':
      cell.text = snapshot.cloneWarning ? 'Many cloned items' : 'No clone warning';
      break;
    case 'close_lag_hours':
      if (snapshot.closeLagHours === null) {
        cell.state = 'unknown';
        cell.unknownReason = 'Iteration not closed';
      } else {
        cell.value = snapshot.closeLagHours;
        cell.unit = 'hours';
        cell.text = `${snapshot.closeLagHours} hours`;
      }
      break;
    default: {
      const exhaustive: never = id;
      return exhaustive;
    }
  }
  cell.qualityState = snapshot.qualityState;
  return cell;
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

function summarise(
  cells: readonly ComparisonCell[],
  plans: readonly ColumnPlan[],
  period: ExperimentPeriodName,
): PeriodSummary | null {
  const values: number[] = [];
  let excludedUnknown = 0;
  let excludedNotComparable = 0;
  let excludedInProgress = 0;
  let excludedNotAtRetroPoint = 0;
  cells.forEach((cell, index) => {
    const plan = plans[index];
    if (!plan || plan.input.period !== period) return;
    if (cell.state === 'not_comparable') {
      excludedNotComparable += 1;
      return;
    }
    if (cell.state === 'unknown' || cell.state === 'not_in_measure_set') {
      excludedUnknown += 1;
      return;
    }
    if (cell.state !== 'value' || cell.value === null) return;
    if (!plan.countable) {
      if (plan.input.snapshot?.notAtRetroPoint) excludedNotAtRetroPoint += 1;
      else excludedInProgress += 1;
      return;
    }
    cell.inSummary = true;
    values.push(cell.value);
  });
  if (values.length === 0) return null;
  const ascending = ascendingCopy(values);
  return {
    median: interpolatedPercentile(ascending, 0.5) as number,
    min: ascending[0] as number,
    max: ascending[ascending.length - 1] as number,
    n: values.length,
    excludedUnknown,
    excludedNotComparable,
    excludedInProgress,
    ...(excludedNotAtRetroPoint > 0 ? { excludedNotAtRetroPoint } : {}),
    note: values.length < FEW_SPRINTS_THRESHOLD ? PHRASES.fewSprints : null,
  };
}

function buildRow(
  id: string,
  group: ComparisonGroupId,
  plans: readonly ColumnPlan[],
  referenceSignature: string | null,
): ComparisonRow {
  if (isSignalRow(id)) {
    const cells = plans.map((plan) => signalCell(plan, id));
    return {
      id,
      kind: 'signal',
      group,
      unit: id === 'close_lag_hours' ? 'hours' : null,
      cells,
      baseline: null,
      experiment: null,
      difference: null,
    };
  }
  const cells = plans.map((plan) =>
    measureCell(plan, plan.input.snapshot?.measures.find((m) => m.id === id), referenceSignature),
  );
  const unit = cells.find((c) => c.unit !== null)?.unit ?? null;
  // A series has no summary: its last point is `wip_count`, which has one.
  const summaries = id === 'wip_series';
  const baseline = summaries ? null : summarise(cells, plans, 'baseline');
  const experiment = summaries ? null : summarise(cells, plans, 'experiment');
  const difference =
    baseline !== null && experiment !== null
      ? (() => {
          // Rounded to 6 decimals so floating-point noise never reaches a reader or a fixture.
          const value = roundTo(experiment.median - baseline.median, 6);
          return { value, word: differenceWord(value) };
        })()
      : null;
  return { id, kind: 'measure', group, unit, cells, baseline, experiment, difference };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Builds the comparison. Columns come back in assignment order (which is start
 * order) within each period, baseline first (R17.1). Deterministic: equal input gives equal output.
 */
export function buildComparison(
  columns: readonly ComparisonColumnInput[],
  options: ComparisonOptions = {},
): ComparisonResult {
  const includeInProgress = options.includeInProgress ?? false;
  const periodRank = (p: ExperimentPeriodName): number => (p === 'baseline' ? 0 : 1);
  const ordered = [...columns].sort(
    (a, b) =>
      periodRank(a.period) - periodRank(b.period) ||
      // The stored ordinal is the start order, and it exists even when the Iteration has no Snapshot yet.
      a.ordinal - b.ordinal ||
      startMs(a.startTime) - startMs(b.startTime) ||
      (a.iterationId < b.iterationId ? -1 : a.iterationId > b.iterationId ? 1 : 0),
  );

  const reference = chooseReference(ordered, includeInProgress);
  const plans = planColumns(ordered, reference, includeInProgress);
  const referenceSignature = reference?.thresholdSignature ?? null;

  const resultColumns: ComparisonColumn[] = plans.map((plan) => {
    const snapshot = plan.input.snapshot;
    return {
      iterationId: plan.input.iterationId,
      iterationName: plan.input.iterationName,
      period: plan.input.period,
      ordinal: plan.input.ordinal,
      startTime: plan.input.startTime,
      endTime: plan.input.endTime,
      snapshotId: snapshot?.snapshotId ?? null,
      revision: snapshot?.revision ?? null,
      asOf: snapshot?.asOf ?? null,
      measureSetVersion: snapshot?.measureSetVersion ?? null,
      definitionHash: snapshot?.definitionHash ?? null,
      qualityState: snapshot?.qualityState ?? null,
      inProgress: snapshot?.inProgress ?? false,
      isCurrentDefinition:
        snapshot === null || options.currentDefinitionHash === undefined || options.currentDefinitionHash === null
          ? null
          : snapshot.definitionHash === options.currentDefinitionHash,
      comparable: plan.comparable,
      inSummary: plan.countable,
      differingGroups: plan.differingGroups,
      ...(snapshot?.asOfMode !== undefined ? { asOfMode: snapshot.asOfMode } : {}),
      ...(snapshot?.timezone !== undefined ? { asOfTimezone: snapshot.timezone } : {}),
      ...(snapshot?.notAtRetroPoint ? { notAtRetroPoint: true as const } : {}),
    };
  });

  const groups: ComparisonGroup[] = COMPARISON_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    rows: group.measures.map((id) => buildRow(id, group.id, plans, referenceSignature)),
  }));

  return {
    columns: resultColumns,
    groups,
    referenceHash: reference?.definitionHash ?? null,
    includeInProgress,
    statement: PHRASES.teamFlowNotIndividual,
  };
}
