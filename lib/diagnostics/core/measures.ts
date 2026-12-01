/**
 * Measures with numerator, denominator and sample size (R22) — `core/measures.ts`.
 *
 * Aggregates the per-Work_Item, tri-state calculator results into the full set
 * of Snapshot Measures. The single entry point {@link computeMeasures} returns
 * every `proportion`, `incidence`, `count` and `distribution` Measure R22
 * defines, including the two rework Measures from design decision D10: the
 * `rework_incidence` proportion (share of Iteration_Members with at least one
 * backward transition) and the `backward_transitions` count (sum of per-item
 * backward-transition counts).
 *
 * Shared builder (R22.1, R22.2, R22.3, R22.4, R22.6):
 *   {@link buildMeasure} takes a sample population and a per-item value
 *   extractor returning `Tri<number>` (proportion / incidence / count) or
 *   `Tri<number>` samples (distribution). It:
 *     - counts every `unknown` per-item value into `excludedUnknown` and NEVER
 *       treats it as 0 or false (R22.2); the per-item `unknown` values are left
 *       untouched on the Evidence_Snapshot (the caller owns them);
 *     - derives sample size = known values, so
 *       `sampleSize + excludedUnknown === samplePopulationSize` (R22.6);
 *     - sets numerator / denominator per kind (R22.1): for `proportion` and
 *       `incidence` the denominator equals the sample size; for `count` and
 *       `distribution` both are recorded as "not applicable" via the dedicated
 *       {@link NOT_APPLICABLE} marker;
 *     - computes Confidence by {@link measureConfidence} (R22.3, R22.4);
 *     - derives the Measure value, mapping a 0-sample Measure to `unknown`
 *       value with `confidence: 'unknown'` (R22.4), never 0.
 *
 * Measure_Set_Version 2 (flow-experiment-support, R13): {@link buildMeasure}
 * also supports a `breakdown` (count Measures, at most 30 keys), the 85th
 * percentile on distributions (`includeP85`), {@link buildSeriesMeasure} for
 * `series` Measures (at most 62 points) and {@link unknownMeasure} for a whole
 * Measure that is unknown for one reason (for example `BACKLOG_NOT_CONFIGURED`).
 * Version 1 output is unchanged: none of these options is set by
 * {@link computeMeasures} for the Version 1 set.
 *
 * Distribution quartiles (R22.9, design): linear interpolation between closest
 * ranks, `q(p) = x[⌊h⌋] + (h − ⌊h⌋)(x[⌊h⌋+1] − x[⌊h⌋])` with `h = (n − 1)p`,
 * over the ascending known values. With one known value q1 = median = q3.
 *
 * Confidence (R22.3, R22.4):
 *   - sample size 0 → `unknown` (and the value is `unknown`);
 *   - else `low` when sample size < `minSampleSize`, or the unknown share
 *     (`excludedUnknown / samplePopulationSize`) > `1 − minCompleteness`;
 *   - else `normal`, unless a caller-supplied capability downgrade lowers it
 *     (R18.8 for the blocking Measure).
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * Every instant is UTC epoch milliseconds, supplied by the caller.
 *
 * Example (synthetic data only):
 *   const measures = computeMeasures({
 *     population: ['TST-1', 'TST-2', 'TST-3'],
 *     minSampleSize: 5,
 *     minCompleteness: 0.9,
 *     carryOver: new Map([['TST-1', co1], ['TST-2', co2], ['TST-3', co3]]),
 *     rework: new Map([...]),
 *     // ...remaining per-item result maps
 *   });
 *   measures.find((m) => m.id === 'rework_incidence');
 */
import type { BlockingResult } from './calculator/blocking';
import type { CarryOverResult } from './calculator/carryOver';
import type { NeverStartedResult } from './calculator/neverStarted';
import type { ReworkResult } from './calculator/rework';
import type { StaleFlowResult } from './calculator/staleFlow';
import type {
  BreakdownEntry,
  Confidence,
  Instant,
  Measure,
  MeasureKind,
  QualityState,
  Quartiles,
  Tri,
  UnknownReason,
} from './types';
import { known, unknown } from './types';

// ---------------------------------------------------------------------------
// Not-applicable numerator / denominator for count and distribution Measures
// ---------------------------------------------------------------------------

/**
 * Numerator / denominator sentinel for `count` and `distribution` Measures,
 * which have no numerator or denominator (R22.1). Expressed as a tri-state
 * `unknown` so the field type stays `Tri<number>`; the reason distinguishes it
 * from a per-item unknown and is never rendered as a count. `count` and
 * `distribution` Measures still record sample-population size, sample size and
 * excluded-unknown count (R22.1).
 */
export const NOT_APPLICABLE: Tri<number> = unknown('CAPABILITY_UNSUPPORTED');

// ---------------------------------------------------------------------------
// Confidence (R22.3, R22.4)
// ---------------------------------------------------------------------------

/** Thresholds a Measure's Confidence depends on (from the Team_Configuration). */
export interface ConfidenceThresholds {
  /** Minimum sample size (default 5); below it Confidence is `low` (R22.3). */
  minSampleSize: number;
  /** Minimum completeness ratio (default 0.9); unknown share above `1 − this` is `low` (R22.3). */
  minCompleteness: number;
}

/**
 * Measure Confidence as a pure function of sample population size, sample size
 * and unknown count (R22.3, R22.4).
 *
 * - sample size 0 → `unknown` (R22.4: the value is also `unknown`, not 0);
 * - sample size below `minSampleSize`, OR unknown share
 *   (`excludedUnknown / samplePopulationSize`) strictly greater than
 *   `1 − minCompleteness` → `low` (R22.3);
 * - otherwise `normal` (R22.3).
 *
 * `capabilityFloor` lets a caller lower an otherwise-`normal` result to `low`
 * (R18.8: a partial BLOCKING_HISTORY downgrades the blocking Measure). It never
 * raises Confidence and never overrides the `unknown` of a 0-sample Measure.
 */
export function measureConfidence(
  samplePopulationSize: number,
  sampleSize: number,
  excludedUnknown: number,
  thresholds: ConfidenceThresholds,
  capabilityFloor: Confidence = 'normal',
): Confidence {
  if (sampleSize === 0) return 'unknown';

  const unknownShare = samplePopulationSize > 0 ? excludedUnknown / samplePopulationSize : 0;
  const belowMinSample = sampleSize < thresholds.minSampleSize;
  const aboveUnknownShare = unknownShare > 1 - thresholds.minCompleteness;
  if (belowMinSample || aboveUnknownShare) return 'low';

  // A partial capability lowers `normal` to `low` but never below (R18.8).
  return capabilityFloor === 'low' ? 'low' : 'normal';
}

// ---------------------------------------------------------------------------
// Quartiles by linear interpolation between closest ranks (R22.9)
// ---------------------------------------------------------------------------

/**
 * Quartiles of a non-empty sample by linear interpolation between closest
 * ranks (R22.9, design): `q(p) = x[⌊h⌋] + (h − ⌊h⌋)(x[⌊h⌋+1] − x[⌊h⌋])` with
 * `h = (n − 1)p`, over the ascending `values`. The caller passes only the
 * known values. Invariant q1 ≤ median ≤ q3 (R22.6) holds because the values are
 * sorted ascending and p1 < p2 < p3.
 */
export function quartiles(values: readonly number[]): Quartiles {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    q1: interpolate(sorted, 0.25),
    median: interpolate(sorted, 0.5),
    q3: interpolate(sorted, 0.75),
  };
}

/**
 * Percentile `p` (0..1) of a non-empty sample by the same linear interpolation
 * between closest ranks as {@link quartiles} (flow-experiment-support FX3), so
 * a median and a percentile are never computed two different ways.
 */
export function percentile(values: readonly number[], p: number): number {
  return interpolate([...values].sort((a, b) => a - b), p);
}

/** Linear interpolation between closest ranks over an ascending, non-empty sample. */
function interpolate(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  const hi = lo + 1;
  const base = sorted[lo] ?? 0;
  if (hi >= n) return base;
  const next = sorted[hi] ?? base;
  return base + (h - lo) * (next - base);
}

// ---------------------------------------------------------------------------
// Generic Measure builder (R22.1, R22.2, R22.3, R22.4, R22.6)
// ---------------------------------------------------------------------------

/** Quality_State precedence, worst first (R15.12). */
const QUALITY_ORDER: readonly QualityState[] = ['invalid', 'partial', 'degraded', 'complete'];

/** The worse (higher-precedence) of two Quality_States (R15.12). */
export function worseQuality(a: QualityState, b: QualityState): QualityState {
  return QUALITY_ORDER.indexOf(a) <= QUALITY_ORDER.indexOf(b) ? a : b;
}

/** A per-item contribution to a Measure: its tri-state value and Quality_State. */
export interface MeasureItem {
  /** `unknown` → excluded from numerator / denominator / distribution (R22.2). */
  value: Tri<number>;
  /** Item Quality_State (R15.11); the Measure takes the worst across known items. */
  qualityState: QualityState;
  /**
   * Breakdown key for the item (a type name, Demand_Class, Blocker_Category
   * code or Stage name; never a person). Read only when
   * {@link BuildMeasureOptions.breakdown} is set.
   */
  key?: string;
}

/** Options shared by every Measure built through {@link buildMeasure}. */
export interface BuildMeasureOptions {
  id: string;
  kind: MeasureKind;
  unit: string;
  /** The sample population: one entry per Iteration_Member the Measure selects (R22.1). */
  population: readonly MeasureItem[];
  thresholds: ConfidenceThresholds;
  /**
   * For `proportion` Measures: given a known per-item value, is the item in the
   * numerator? Ignored for non-proportion kinds.
   */
  isNumerator?: (value: number) => boolean;
  /**
   * For `incidence` and `count` Measures: how the known per-item values combine
   * into the numerator / value. Defaults to a sum. For `incidence` the value is
   * then scaled by {@link BuildMeasureOptions.incidenceScale}.
   */
  reduce?: (knownValues: readonly number[]) => number;
  /** For `incidence` Measures: value = numerator / denominator × this (R22.8, default 1). */
  incidenceScale?: number;
  /** Lowers an otherwise-`normal` Confidence to `low` (R18.8 partial capability). */
  capabilityFloor?: Confidence;
  /** Extra Quality_State ceiling, e.g. `partial` for a partial capability (R15.11). */
  qualityFloor?: QualityState;
  /**
   * `count` Measures only, with the default sum reducer: attach a breakdown of
   * the known values by {@link MeasureItem.key}. Entries sum to the value.
   */
  breakdown?: boolean;
  /** `distribution` Measures only: also report the 85th percentile (R6.4, R11.1). */
  includeP85?: boolean;
}

/**
 * Builds one Measure from a sample population and a per-item tri-state value
 * (R22.1–R22.6).
 *
 * - every `unknown` per-item value is counted into `excludedUnknown` and never
 *   coerced to 0 or false (R22.2);
 * - `sampleSize` = number of known values, so
 *   `sampleSize + excludedUnknown === samplePopulationSize` (R22.6);
 * - `proportion`: numerator = known values satisfying `isNumerator`, denominator
 *   = sample size, value = numerator / denominator in [0, 1] (R22.6);
 * - `incidence`: numerator = `reduce(knownValues)` (default sum), denominator =
 *   sample size, value = numerator / denominator × `incidenceScale` (R22.8);
 * - `count`: value = `reduce(knownValues)` (default sum), numerator / denominator
 *   not applicable (R22.1);
 * - `distribution`: value = quartiles of the known values (R22.9), numerator /
 *   denominator not applicable (R22.1);
 * - sample size 0 → value `unknown`, Confidence `unknown` (R22.4), never 0.
 */
export function buildMeasure(options: BuildMeasureOptions): Measure {
  const { id, kind, unit, population, thresholds } = options;
  const reduce = options.reduce ?? ((xs: readonly number[]) => xs.reduce((s, x) => s + x, 0));

  const samplePopulationSize = population.length;

  const knownValues: number[] = [];
  let excludedUnknown = 0;
  // Start at the best Quality_State; worsen across KNOWN items only, since an
  // unknown item contributes to excludedUnknown, not the Measure's value.
  let qualityState: QualityState = 'complete';
  for (const item of population) {
    if (item.value.known) {
      knownValues.push(item.value.value);
      qualityState = worseQuality(qualityState, item.qualityState);
    } else {
      excludedUnknown += 1;
    }
  }
  if (options.qualityFloor) qualityState = worseQuality(qualityState, options.qualityFloor);

  const sampleSize = knownValues.length;
  const confidence = measureConfidence(
    samplePopulationSize,
    sampleSize,
    excludedUnknown,
    thresholds,
    options.capabilityFloor,
  );

  // R22.4: a 0-sample Measure has an `unknown` value and `unknown` Confidence,
  // never 0. The numerator / denominator follow the kind's not-applicable rule.
  if (sampleSize === 0) {
    const na = kind === 'proportion' || kind === 'incidence';
    return {
      id,
      kind,
      value: unknown('NO_SAMPLE'),
      numerator: na ? known(0) : NOT_APPLICABLE,
      denominator: na ? known(0) : NOT_APPLICABLE,
      samplePopulationSize,
      sampleSize,
      excludedUnknown,
      unit,
      qualityState,
      confidence: 'unknown',
      ...(kind === 'distribution' && options.includeP85 ? { percentiles: { p85: null } } : {}),
    };
  }

  if (kind === 'proportion') {
    const isNumerator = options.isNumerator ?? ((v: number) => v !== 0);
    const numerator = knownValues.filter(isNumerator).length;
    const denominator = sampleSize;
    return {
      id,
      kind,
      value: known(numerator / denominator),
      numerator: known(numerator),
      denominator: known(denominator),
      samplePopulationSize,
      sampleSize,
      excludedUnknown,
      unit,
      qualityState,
      confidence,
    };
  }

  if (kind === 'incidence') {
    const numerator = reduce(knownValues);
    const denominator = sampleSize;
    const scale = options.incidenceScale ?? 1;
    return {
      id,
      kind,
      value: known((numerator / denominator) * scale),
      numerator: known(numerator),
      denominator: known(denominator),
      samplePopulationSize,
      sampleSize,
      excludedUnknown,
      unit,
      qualityState,
      confidence,
    };
  }

  if (kind === 'count') {
    const entries = options.breakdown ? buildBreakdown(population) : [];
    return {
      id,
      kind,
      value: known(reduce(knownValues)),
      numerator: NOT_APPLICABLE,
      denominator: NOT_APPLICABLE,
      samplePopulationSize,
      sampleSize,
      excludedUnknown,
      unit,
      qualityState,
      confidence,
      ...(options.breakdown ? { breakdown: entries } : {}),
    };
  }

  // distribution (R22.9)
  return {
    id,
    kind,
    value: known(quartiles(knownValues)),
    numerator: NOT_APPLICABLE,
    denominator: NOT_APPLICABLE,
    samplePopulationSize,
    sampleSize,
    excludedUnknown,
    unit,
    qualityState,
    confidence,
    ...(options.includeP85 ? { percentiles: { p85: percentile(knownValues, 0.85) } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Breakdown, series and whole-Measure unknown (Measure_Set_Version 2, R13.1)
// ---------------------------------------------------------------------------

/** Upper bound on breakdown keys per Measure (R13.1). */
export const MAX_BREAKDOWN_KEYS = 30;
/** Upper bound on series points per Measure (R5.2, R13.1). */
export const MAX_SERIES_POINTS = 62;
/** Breakdown key used for items with no key, so the entries still sum to the value. */
export const BREAKDOWN_UNSPECIFIED_KEY = '(unspecified)';
/** Breakdown key that folds the smallest keys when there are more than 30. */
export const BREAKDOWN_OTHER_KEY = '(other)';

/**
 * Sums the known per-item values by key. Keys come only from
 * {@link MeasureItem.key}, so no person-derived key can enter here. Zero
 * entries are dropped. With more than {@link MAX_BREAKDOWN_KEYS} keys the
 * largest 29 are kept and the rest fold into {@link BREAKDOWN_OTHER_KEY}, so
 * the entries still sum to the Measure value. Output is ordered by key
 * (code-point order) for determinism.
 */
function buildBreakdown(population: readonly MeasureItem[]): BreakdownEntry[] {
  const totals = new Map<string, number>();
  for (const item of population) {
    if (!item.value.known) continue;
    const key = item.key ?? BREAKDOWN_UNSPECIFIED_KEY;
    totals.set(key, (totals.get(key) ?? 0) + item.value.value);
  }
  let entries: BreakdownEntry[] = [...totals]
    .map(([key, value]) => ({ key, value }))
    .filter((e) => e.value !== 0);
  if (entries.length > MAX_BREAKDOWN_KEYS) {
    const byValue = [...entries].sort((a, b) => b.value - a.value || compareKeys(a.key, b.key));
    const kept = byValue.slice(0, MAX_BREAKDOWN_KEYS - 1);
    const folded = byValue.slice(MAX_BREAKDOWN_KEYS - 1).reduce((sum, e) => sum + e.value, 0);
    entries = [...kept, { key: BREAKDOWN_OTHER_KEY, value: folded }];
  }
  return entries.sort((a, b) => compareKeys(a.key, b.key));
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Options for {@link buildSeriesMeasure}. */
export interface BuildSeriesOptions {
  id: string;
  unit: string;
  /** Ascending in time; the last point is the Measure value. */
  points: readonly { at: Instant; value: number }[];
  samplePopulationSize: number;
  /** Items excluded from every point because their history is not usable (R5.3). */
  excludedUnknown: number;
  thresholds: ConfidenceThresholds;
  qualityState?: QualityState;
}

/** Keeps the most recent {@link MAX_SERIES_POINTS} points and says whether any were dropped. */
export function truncateSeries<T>(points: readonly T[]): { points: T[]; truncated: boolean } {
  const truncated = points.length > MAX_SERIES_POINTS;
  return { points: truncated ? points.slice(points.length - MAX_SERIES_POINTS) : [...points], truncated };
}

/**
 * Builds a `series` Measure (R5.2, R13.1). The value is the last point's value,
 * so a series and its matching `count` Measure can be compared directly. Like
 * every Measure it follows R22: sample size + excluded-unknown = population,
 * and a 0-sample Measure has an `unknown` value and Confidence (R22.4).
 */
export function buildSeriesMeasure(options: BuildSeriesOptions): Measure {
  const { id, unit, samplePopulationSize, excludedUnknown, thresholds } = options;
  const sampleSize = Math.max(0, samplePopulationSize - excludedUnknown);
  const { points } = truncateSeries(options.points);
  const qualityState = options.qualityState ?? 'complete';
  const last = points[points.length - 1];

  if (sampleSize === 0 || last === undefined) {
    return {
      id,
      kind: 'series',
      value: unknown('NO_SAMPLE'),
      numerator: NOT_APPLICABLE,
      denominator: NOT_APPLICABLE,
      samplePopulationSize,
      sampleSize,
      excludedUnknown,
      unit,
      qualityState,
      confidence: 'unknown',
    };
  }
  return {
    id,
    kind: 'series',
    value: known(last.value),
    numerator: NOT_APPLICABLE,
    denominator: NOT_APPLICABLE,
    samplePopulationSize,
    sampleSize,
    excludedUnknown,
    unit,
    qualityState,
    confidence: measureConfidence(samplePopulationSize, sampleSize, excludedUnknown, thresholds),
    series: points,
  };
}

/**
 * A Measure that is unknown as a whole for one reason (for example
 * `BACKLOG_NOT_CONFIGURED` or `BLOCKING_SIGNAL_ABSENT`). Every population member
 * is counted as excluded-unknown so sample size + excluded-unknown still equals
 * the population (R22.6); the value is `unknown` and Confidence `unknown`
 * (R22.4), never 0.
 */
export function unknownMeasure(options: {
  id: string;
  kind: MeasureKind;
  unit: string;
  reason: UnknownReason;
  samplePopulationSize: number;
  qualityState?: QualityState;
}): Measure {
  const { id, kind, unit, reason, samplePopulationSize } = options;
  return {
    id,
    kind,
    value: unknown(reason),
    numerator: NOT_APPLICABLE,
    denominator: NOT_APPLICABLE,
    samplePopulationSize,
    sampleSize: 0,
    excludedUnknown: samplePopulationSize,
    unit,
    qualityState: options.qualityState ?? 'complete',
    confidence: 'unknown',
  };
}

/**
 * Checks the R22 invariants that apply to every Measure, plus the Version 2
 * limits. Returns a list of violated invariants (empty when the Measure is
 * sound). Used by tests and by the evaluation pipeline as a guard.
 *
 *  - sample size + excluded-unknown = sample population size (R22.6);
 *  - sample size 0 → value `unknown` and Confidence `unknown` (R22.4);
 *  - a known proportion has 0 ≤ numerator ≤ denominator and value in [0, 1];
 *  - quartiles satisfy q1 ≤ median ≤ q3, and p85 is not below q3 (R6.6);
 *  - a breakdown has at most 30 keys, unique keys, and sums to the value (R3.5);
 *  - a series has at most 62 points, and its last point is the value (R5.4).
 */
export function measureInvariantViolations(m: Measure): string[] {
  const v: string[] = [];
  const EPS = 1e-9;
  if (m.sampleSize + m.excludedUnknown !== m.samplePopulationSize) v.push('population-partition');
  if (m.sampleSize === 0 && (m.value.known || m.confidence !== 'unknown')) v.push('zero-sample');
  if (m.kind === 'proportion' && m.value.known && typeof m.value.value === 'number') {
    const num = m.numerator.known ? m.numerator.value : NaN;
    const den = m.denominator.known ? m.denominator.value : NaN;
    if (!(num >= 0 && num <= den)) v.push('proportion-bounds');
    if (m.value.value < 0 || m.value.value > 1) v.push('proportion-range');
  }
  if (m.kind === 'distribution' && m.value.known && typeof m.value.value === 'object') {
    const q = m.value.value;
    if (!(q.q1 <= q.median + EPS && q.median <= q.q3 + EPS)) v.push('quartile-order');
    const p85 = m.percentiles?.p85;
    if (p85 !== undefined && p85 !== null && p85 + EPS < q.q3) v.push('p85-order');
  }
  if (m.breakdown !== undefined) {
    if (m.breakdown.length > MAX_BREAKDOWN_KEYS) v.push('breakdown-size');
    if (new Set(m.breakdown.map((e) => e.key)).size !== m.breakdown.length) v.push('breakdown-keys');
    if (m.value.known && typeof m.value.value === 'number') {
      const total = m.breakdown.reduce((s, e) => s + e.value, 0);
      if (Math.abs(total - m.value.value) > EPS) v.push('breakdown-sum');
    }
  }
  if (m.series !== undefined) {
    if (m.series.length > MAX_SERIES_POINTS) v.push('series-size');
    const last = m.series[m.series.length - 1];
    if (m.value.known && last !== undefined && m.value.value !== last.value) v.push('series-last');
  }
  return v;
}

// ---------------------------------------------------------------------------
// Per-item inputs to computeMeasures
// ---------------------------------------------------------------------------

/**
 * Per-Work_Item inputs needed to aggregate the full R22 Measure set. One entry
 * per Iteration_Member in the sample population; the maps are keyed by
 * Work_Item source ID. A member absent from a map contributes an `unknown`
 * value to the Measures that read that map, so it is counted in
 * `excludedUnknown` rather than silently dropped (R22.2).
 */
export interface MeasureInputs {
  /** Every Iteration_Member's source ID, the default sample population (R22.1). */
  population: readonly string[];
  /** Confidence thresholds from the Team_Configuration (R22.3). */
  minSampleSize: number;
  minCompleteness: number;
  /** Per-item Quality_State (R15.11), keyed by source ID. Absent → `complete`. */
  itemQuality?: ReadonlyMap<string, QualityState>;

  /** Carry-over results (R17), for the Carry-over rate Measure (R22.7). */
  carryOver: ReadonlyMap<string, CarryOverResult>;

  /** Rework results (R20), for Rework incidence and Backward transitions (D10, R22.7, R22.8). */
  rework: ReadonlyMap<string, ReworkResult>;

  /** Never-started results (R21), for the Never-started share Measure (R22.7). */
  neverStarted: ReadonlyMap<string, NeverStartedResult>;

  /** Blocking results (R18), for Blocking incidence per 10 items (R22.8). */
  blocking: ReadonlyMap<string, BlockingResult>;
  /** True when BLOCKING_HISTORY is partial for the Snapshot; lowers Confidence (R18.8). */
  blockingPartial?: boolean;

  /**
   * Active-Stage ageing-WIP numerator per item: `known(true)` when the item is
   * in the active Stage at the As_Of_Time and its status age exceeds the
   * resolved active-age Threshold; `known(false)` when in the active Stage and
   * at or below it; `unknown` when the status age is unknown. Absent from the
   * map → not in the active Stage, so NOT in the sample population (R22.7).
   */
  ageingWip: ReadonlyMap<string, Tri<boolean>>;
  /**
   * Testing-wait numerator per item, analogous to {@link ageingWip} for the
   * testing Stage and the resolved testing-age Threshold (R22.7).
   */
  testingWait: ReadonlyMap<string, Tri<boolean>>;

  /**
   * Completion flag per item: `known(true)` when the item entered a terminal
   * Stage between Iteration start and As_Of_Time, `known(false)` otherwise,
   * `unknown` when its history is not Full_History and no terminal-entry
   * Flow_Event was retrieved (R22.8). Absent → `unknown`.
   */
  completion: ReadonlyMap<string, Tri<boolean>>;

  /**
   * Status-age distribution sample (R22.9): per item its Working_Day status age
   * `Tri<number>`. The caller includes only Iteration_Members in a non-terminal
   * Stage at the As_Of_Time and not removed before the As_Of_Time; those in a
   * terminal Stage or removed are omitted from the map AND the population used
   * for this Measure (passed via {@link MeasureInputs.statusAgePopulation}).
   */
  statusAge: ReadonlyMap<string, StaleFlowResult>;
  /** Sample population for the Status-age distribution (R22.9); source IDs. */
  statusAgePopulation: readonly string[];

  /**
   * Time-in-testing distribution sample (R22.9): per item the total Working_Days
   * spent in the testing Stage within its membership window; `unknown` when its
   * history is not Full_History. Keyed by source ID.
   */
  timeInTesting: ReadonlyMap<string, Tri<number>>;
  /** Sample population for the Time-in-testing distribution (R22.5, R22.9); source IDs. */
  timeInTestingPopulation: readonly string[];
}

// ---------------------------------------------------------------------------
// Helpers to project per-item calculator results onto Measure values
// ---------------------------------------------------------------------------

/** 1 for a known `true`, 0 for a known `false`, `unknown` passed through (R22.2). */
function boolToNumber(value: Tri<boolean>): Tri<number> {
  return value.known ? known(value.value ? 1 : 0) : value;
}

/**
 * Builds a sample population array from source IDs and a projector. A missing
 * map entry yields an `unknown` value (`NO_SAMPLE`), so the item lands in
 * `excludedUnknown`, never silently in the numerator or denominator (R22.2).
 */
function populationFrom<T>(
  ids: readonly string[],
  source: ReadonlyMap<string, T>,
  project: (result: T) => Tri<number>,
  itemQuality: ReadonlyMap<string, QualityState> | undefined,
): MeasureItem[] {
  return ids.map((id) => {
    const result = source.get(id);
    const value: Tri<number> = result === undefined ? unknown('NO_SAMPLE') : project(result);
    return { value, qualityState: itemQuality?.get(id) ?? 'complete' };
  });
}

// ---------------------------------------------------------------------------
// Entry point (R22.1–R22.9, D10)
// ---------------------------------------------------------------------------

/** Stable IDs for every Measure {@link computeMeasures} produces. */
export const MEASURE_IDS = {
  carryOverRate: 'carry_over_rate',
  ageingWipRate: 'ageing_wip_rate',
  testingWaitRate: 'testing_wait_rate',
  reworkIncidence: 'rework_incidence',
  neverStartedShare: 'never_started_share',
  blockingIncidencePer10: 'blocking_incidence_per_10',
  completionCount: 'completion_count',
  backwardTransitions: 'backward_transitions',
  statusAge: 'status_age',
  timeInTesting: 'time_in_testing',
} as const;

/**
 * Computes the full R22 Measure set from the per-Work_Item calculator results
 * (R22.1–R22.9, design decision D10). Returns the Measures in a stable,
 * category order:
 *
 *   proportion  — carry_over_rate, ageing_wip_rate, testing_wait_rate,
 *                 rework_incidence, never_started_share;
 *   incidence   — blocking_incidence_per_10;
 *   count       — completion_count, backward_transitions;
 *   distribution — status_age, time_in_testing.
 *
 * Every Measure shares the same `excludedUnknown` + Confidence treatment
 * through {@link buildMeasure}: an `unknown` per-item input is excluded from the
 * numerator, denominator and distribution and counted in `excludedUnknown`
 * (R22.2); Confidence follows sample size and unknown share (R22.3, R22.4).
 *
 * Rework agreement (R22.7, R22.8, D10): `rework_incidence` reads each item's
 * `hasRework` tri-state, so the proportion agrees with the per-item results —
 * an item with a known backward transition counts in the numerator even when
 * its exact `count` is `unknown`. `backward_transitions` sums the per-item
 * `count.value` only for items whose `count` is known; items with an `unknown`
 * count are excluded (R20.6, R20.9) and the lower bounds never enter the total.
 */
export function computeMeasures(
  inputs: MeasureInputs,
  measureSetVersion: MeasureSetVersion = MEASURE_SET_VERSION_1,
): Measure[] {
  const thresholds: ConfidenceThresholds = {
    minSampleSize: inputs.minSampleSize,
    minCompleteness: inputs.minCompleteness,
  };
  const { population, itemQuality } = inputs;

  // --- proportion Measures (R22.7), unit "ratio (0 to 1)" --------------------
  const ratioUnit = 'ratio (0 to 1)';

  // Carry-over rate: all Iteration_Members; numerator carry-over `true` (R22.7).
  const carryOverRate = buildMeasure({
    id: MEASURE_IDS.carryOverRate,
    kind: 'proportion',
    unit: ratioUnit,
    population: populationFrom(population, inputs.carryOver, (r) => boolToNumber(r.value), itemQuality),
    thresholds,
    isNumerator: (v) => v === 1,
  });

  // Ageing WIP rate: active-Stage members only; the caller's map already
  // excludes non-active items from the population (R22.7).
  const ageingWipRate = buildMeasure({
    id: MEASURE_IDS.ageingWipRate,
    kind: 'proportion',
    unit: ratioUnit,
    population: [...inputs.ageingWip.keys()].map((id) => ({
      value: boolToNumber(inputs.ageingWip.get(id) ?? unknown('NO_SAMPLE')),
      qualityState: itemQuality?.get(id) ?? 'complete',
    })),
    thresholds,
    isNumerator: (v) => v === 1,
  });

  // Testing-wait rate: testing-Stage members only (R22.7).
  const testingWaitRate = buildMeasure({
    id: MEASURE_IDS.testingWaitRate,
    kind: 'proportion',
    unit: ratioUnit,
    population: [...inputs.testingWait.keys()].map((id) => ({
      value: boolToNumber(inputs.testingWait.get(id) ?? unknown('NO_SAMPLE')),
      qualityState: itemQuality?.get(id) ?? 'complete',
    })),
    thresholds,
    isNumerator: (v) => v === 1,
  });

  // Rework incidence (D10, R22.7): share of all Iteration_Members with at least
  // one backward transition, read from each item's `hasRework` tri-state so the
  // proportion AGREES with the per-item rework results (R22.7).
  const reworkIncidence = buildMeasure({
    id: MEASURE_IDS.reworkIncidence,
    kind: 'proportion',
    unit: ratioUnit,
    population: populationFrom(
      population,
      inputs.rework,
      (r) => boolToNumber(r.hasRework),
      itemQuality,
    ),
    thresholds,
    isNumerator: (v) => v === 1,
  });

  // Never-started share: all Iteration_Members; numerator never started `true`.
  const neverStartedShare = buildMeasure({
    id: MEASURE_IDS.neverStartedShare,
    kind: 'proportion',
    unit: ratioUnit,
    population: populationFrom(
      population,
      inputs.neverStarted,
      (r) => boolToNumber(r.neverStarted),
      itemQuality,
    ),
    thresholds,
    isNumerator: (v) => v === 1,
  });

  // --- incidence Measure (R22.8) --------------------------------------------

  // Blocking incidence per 10 items: numerator = merged blocking incident count
  // summed across items; value = numerator / denominator × 10. A partial
  // BLOCKING_HISTORY lowers Confidence to `low` (R18.8).
  const blockingIncidencePer10 = buildMeasure({
    id: MEASURE_IDS.blockingIncidencePer10,
    kind: 'incidence',
    unit: 'incidents per 10 Work_Items',
    population: populationFrom(
      population,
      inputs.blocking,
      (r) => r.incidentCount,
      itemQuality,
    ),
    thresholds,
    incidenceScale: 10,
    capabilityFloor: inputs.blockingPartial ? 'low' : 'normal',
    qualityFloor: inputs.blockingPartial ? 'degraded' : undefined,
  });

  // --- count Measures (R22.8) -----------------------------------------------

  // Completion count: value = number that entered a terminal Stage (R22.8).
  const completionCount = buildMeasure({
    id: MEASURE_IDS.completionCount,
    kind: 'count',
    unit: 'Work_Items',
    population: populationFrom(
      population,
      inputs.completion,
      (r) => boolToNumber(r),
      itemQuality,
    ),
    thresholds,
  });

  // Backward transitions (D10, R22.8): sum of per-item backward-transition
  // counts; an item whose rework `count` is `unknown` (R20.6, R20.9) is excluded
  // and counted in `excludedUnknown`, so the total never mixes exact counts with
  // the per-item lower bounds.
  const backwardTransitions = buildMeasure({
    id: MEASURE_IDS.backwardTransitions,
    kind: 'count',
    unit: 'transitions',
    population: populationFrom(population, inputs.rework, (r) => r.count, itemQuality),
    thresholds,
  });

  // --- distribution Measures (R22.9), unit "Working_Days" -------------------

  // Status age: non-terminal members not removed before the As_Of_Time (R22.9);
  // sample population supplied by the caller.
  const statusAge = buildMeasure({
    id: MEASURE_IDS.statusAge,
    kind: 'distribution',
    unit: 'Working_Days',
    population: populationFrom(
      inputs.statusAgePopulation,
      inputs.statusAge,
      (r) => r.statusAgeWorkingDays,
      itemQuality,
    ),
    thresholds,
  });

  // Time in testing per item: sample population from R22.5 for the testing
  // Stage; each value total Working_Days in testing within the membership window.
  const timeInTesting = buildMeasure({
    id: MEASURE_IDS.timeInTesting,
    kind: 'distribution',
    unit: 'Working_Days',
    population: populationFrom(
      inputs.timeInTestingPopulation,
      inputs.timeInTesting,
      (v) => v,
      itemQuality,
    ),
    thresholds,
  });

  const versionOne = [
    carryOverRate,
    ageingWipRate,
    testingWaitRate,
    reworkIncidence,
    neverStartedShare,
    blockingIncidencePer10,
    completionCount,
    backwardTransitions,
    statusAge,
    timeInTesting,
  ];
  // Version 2 drops `completion_count` on purpose: it counts cancelled items,
  // and `done_count` / `cancelled_count` replace it (R3.4). Version 1 output is
  // returned unchanged.
  return measureSetVersion === MEASURE_SET_VERSION_2
    ? versionOne.filter((m) => m.id !== MEASURE_IDS.completionCount)
    : versionOne;
}

// ---------------------------------------------------------------------------
// Measure_Set_Version 2 (flow-experiment-support, R13.1, R13.6, R3.4)
// ---------------------------------------------------------------------------

/** Measure_Set_Version of every Snapshot built before flow-experiment-support. */
export const MEASURE_SET_VERSION_1 = 1;
/** Measure_Set_Version that adds the population, outcome, churn, WIP and flow-time Measures. */
export const MEASURE_SET_VERSION_2 = 2;
export type MeasureSetVersion = typeof MEASURE_SET_VERSION_1 | typeof MEASURE_SET_VERSION_2;

/** Stable IDs of the Measures Version 2 adds to the Version 1 set (in display order). */
export const MEASURE_IDS_V2 = {
  committedCount: 'committed_count',
  doneCount: 'done_count',
  cancelledCount: 'cancelled_count',
  commitmentCompletionRate: 'commitment_completion_rate',
  scopeAddedCount: 'scope_added_count',
  scopeRemovedCount: 'scope_removed_count',
  scopeAddedShare: 'scope_added_share',
  scopeRemovedShare: 'scope_removed_share',
  wipCount: 'wip_count',
  wipSeries: 'wip_series',
  itemAge: 'item_age',
  cycleTime: 'cycle_time',
  leadTime: 'lead_time',
  // Milestone C: instrumentation Measures.
  demandMixItems: 'demand_mix_items',
  demandMixDone: 'demand_mix_done',
  classificationCoverage: 'classification_coverage',
  blockedTimeByCategory: 'blocked_time_by_category',
  blockerCategoryCoverage: 'blocker_category_coverage',
  readyAtCommitmentRate: 'ready_at_commitment_rate',
  qaRunway: 'qa_runway',
  lateToTestingShare: 'late_to_testing_share',
} as const;

const MEASURE_V2_ORDER: readonly string[] = Object.values(MEASURE_IDS_V2);

/**
 * Composes a Version 2 Measure list: the Version 1 set minus `completion_count`
 * followed by the new Measures in their fixed display order. Measures whose ID is
 * not part of Version 2 are kept after the known ones in input order, so later
 * milestones can add Measures without changing this function.
 */
export function composeMeasureSetV2(
  versionOne: readonly Measure[],
  additions: readonly Measure[],
): Measure[] {
  const rank = (id: string): number => {
    const i = MEASURE_V2_ORDER.indexOf(id);
    return i === -1 ? MEASURE_V2_ORDER.length : i;
  };
  const sortedAdditions = additions
    .map((m, index) => ({ m, index }))
    .sort((a, b) => rank(a.m.id) - rank(b.m.id) || a.index - b.index)
    .map((e) => e.m);
  return [...versionOne.filter((m) => m.id !== MEASURE_IDS.completionCount), ...sortedAdditions];
}
