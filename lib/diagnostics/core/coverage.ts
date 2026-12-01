/**
 * Instrumentation coverage (flow-experiment-support R18) — `core/coverage.ts`.
 *
 * Pure: reads a {@link ComparisonResult} (already free of person data) and the
 * informational targets. It reports how completely blocker category,
 * demand classification and readiness are being recorded, per experiment
 * Iteration, and whether a comparable baseline exists per Measure group.
 *
 * A target is informational: the words are "at or above target" and "below
 * target" only. Nothing is labelled passed or failed (R18.2).
 */
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import type { ComparisonCell, ComparisonResult, ComparisonGroupId } from './comparison';

/** Default informational coverage target (R18.2). */
export const DEFAULT_COVERAGE_TARGET = 0.95;

/** Unknown reasons that mean the instrumentation is missing rather than the data thin. */
const INSTRUMENTATION_REASONS: readonly string[] = [
  'BLOCKING_SIGNAL_ABSENT',
  'READINESS_NOT_CONFIGURED',
  'TESTING_STAGE_NOT_MAPPED',
  'FIELD_NOT_RETRIEVED',
  'BACKLOG_NOT_CONFIGURED',
];

export type CoverageMeasureId =
  | 'blocker_category_coverage'
  | 'classification_coverage'
  | 'ready_at_commitment_rate';

export const COVERAGE_MEASURES: readonly CoverageMeasureId[] = [
  'blocker_category_coverage',
  'classification_coverage',
  'ready_at_commitment_rate',
];

export interface CoverageTargets {
  blockerCategory?: number;
  classification?: number;
}

export type TargetWord = 'at or above target' | 'below target';

export interface CoverageValue {
  measureId: CoverageMeasureId;
  /** Null when the value is unknown. */
  value: number | null;
  unknownReason: string | null;
  numerator: number | null;
  denominator: number | null;
  /** Informational target; null for readiness, which has none. */
  target: number | null;
  /** Null when there is no target or the value is unknown. */
  targetWord: TargetWord | null;
  /** True when the cell was compared (definitions match the reference). */
  comparable: boolean;
}

export interface CoverageIteration {
  iterationId: string;
  iterationName: string;
  snapshotId: string | null;
  inProgress: boolean;
  blockingSignal: 'recorded' | 'absent' | null;
  values: CoverageValue[];
}

export interface CoverageGroupStatus {
  group: ComparisonGroupId;
  label: string;
  /** A comparable baseline Snapshot has a known value for at least one Measure in the group. */
  baselineAvailable: boolean;
  /** No experiment Iteration has a known value, because instrumentation is missing. */
  unknownForLackOfInstrumentation: boolean;
}

export interface CoverageResult {
  iterations: CoverageIteration[];
  groups: CoverageGroupStatus[];
  statement: string;
}

/** `at or above target` when the value reaches the target, else `below target`. */
export function targetWordFor(value: number, target: number): TargetWord {
  return value >= target ? PHRASES.atOrAboveTarget : PHRASES.belowTarget;
}

function valueFor(
  measureId: CoverageMeasureId,
  cell: ComparisonCell | undefined,
  targets: CoverageTargets,
): CoverageValue {
  const target =
    measureId === 'blocker_category_coverage'
      ? (targets.blockerCategory ?? DEFAULT_COVERAGE_TARGET)
      : measureId === 'classification_coverage'
        ? (targets.classification ?? DEFAULT_COVERAGE_TARGET)
        : null;
  if (cell === undefined || cell.state === 'no_snapshot') {
    return {
      measureId,
      value: null,
      unknownReason: 'No snapshot yet',
      numerator: null,
      denominator: null,
      target,
      targetWord: null,
      comparable: false,
    };
  }
  const known = cell.state === 'value' && cell.value !== null;
  return {
    measureId,
    value: known ? cell.value : null,
    unknownReason: known
      ? null
      : cell.state === 'not_comparable'
        ? PHRASES.notComparable
        : (cell.unknownReason ?? 'not in this Snapshot'),
    numerator: cell.numerator,
    denominator: cell.denominator,
    target,
    targetWord: known && target !== null ? targetWordFor(cell.value as number, target) : null,
    comparable: cell.state !== 'not_comparable',
  };
}

/**
 * Builds the Coverage_Panel data for the experiment Iterations of a comparison.
 * Targets are supplied per Iteration so each is read against the targets its own
 * Snapshot was built with; Iterations without an entry use the default.
 */
export function buildCoverage(
  comparison: ComparisonResult,
  targetsByIteration: Readonly<Record<string, CoverageTargets>> = {},
  blockingSignals: Readonly<Record<string, 'recorded' | 'absent' | null>> = {},
): CoverageResult {
  const rowOf = (id: string) => comparison.groups.flatMap((g) => g.rows).find((r) => r.id === id);

  const iterations: CoverageIteration[] = comparison.columns
    .map((column, index) => ({ column, index }))
    .filter(({ column }) => column.period === 'experiment')
    .map(({ column, index }) => ({
      iterationId: column.iterationId,
      iterationName: column.iterationName,
      snapshotId: column.snapshotId,
      inProgress: column.inProgress,
      blockingSignal: blockingSignals[column.iterationId] ?? null,
      values: COVERAGE_MEASURES.map((id) =>
        valueFor(id, rowOf(id)?.cells[index], targetsByIteration[column.iterationId] ?? {}),
      ),
    }));

  const groups: CoverageGroupStatus[] = comparison.groups.map((group) => {
    const measureRows = group.rows.filter((r) => r.kind === 'measure');
    const baselineAvailable = measureRows.some((r) => r.baseline !== null);
    const experimentCells = measureRows.flatMap((r) =>
      r.cells.filter((_, index) => comparison.columns[index]?.period === 'experiment'),
    );
    const anyKnown = experimentCells.some((c) => c.state === 'value');
    const missingInstrumentation = experimentCells.some(
      (c) => c.state === 'unknown' && c.unknownReason !== null && INSTRUMENTATION_REASONS.includes(c.unknownReason),
    );
    return {
      group: group.id,
      label: group.label,
      baselineAvailable,
      unknownForLackOfInstrumentation: !anyKnown && missingInstrumentation,
    };
  });

  return { iterations, groups, statement: PHRASES.teamFlowNotIndividual };
}
