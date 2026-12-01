/**
 * Unit tests for the pure comparison and coverage cores
 * (flow-experiment-support tasks 18.1, 20.1; R14.2, R14.3, R17.3-R17.5, R18).
 * Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import {
  buildComparison,
  differenceWord,
  differingDefinitionGroups,
  interpolatedPercentile,
  medianOf,
  thresholdsComparable,
  type ComparisonResult,
} from '@/lib/diagnostics/core/comparison';
import { buildCoverage } from '@/lib/diagnostics/core/coverage';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { makeColumn, makeMeasure, makeSnapshot } from '../../properties/diagnostics/comparisonFixtures';

const row = (result: ComparisonResult, id: string) => {
  const found = result.groups.flatMap((g) => g.rows).find((r) => r.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};

describe('percentiles and difference words', () => {
  it('uses linear interpolation between closest ranks', () => {
    expect(interpolatedPercentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(interpolatedPercentile([10], 0.5)).toBe(10);
    expect(interpolatedPercentile([], 0.5)).toBeNull();
    expect(medianOf([5, 1, 3])).toBe(3);
    expect(interpolatedPercentile([0, 10], 0.25)).toBe(2.5);
  });

  it('describes a difference with higher, lower or same only', () => {
    expect(differenceWord(0.5)).toBe('higher');
    expect(differenceWord(-0.5)).toBe('lower');
    expect(differenceWord(0)).toBe('same');
    // Below the displayed precision counts as the same.
    expect(differenceWord(0.004)).toBe('same');
    expect(differenceWord(-0.004)).toBe('same');
  });
});

describe('buildComparison', () => {
  const snap = (id: string, value: number | null, hash = 'hash-a', extra = {}) =>
    makeSnapshot(id, {
      hash,
      measures: [makeMeasure('done_count', value === null ? { unknown: 'NO_SAMPLE' } : value)],
      ...extra,
    });

  it('summarises each period by the median of known values and describes the difference in words', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, snap('b1', 2), 1),
      makeColumn('b2', 'baseline', 2, snap('b2', 4), 2),
      makeColumn('b3', 'baseline', 3, snap('b3', 6), 3),
      makeColumn('e1', 'experiment', 1, snap('e1', 7), 4),
      makeColumn('e2', 'experiment', 2, snap('e2', 9), 5),
      makeColumn('e3', 'experiment', 3, snap('e3', 11), 6),
    ]);
    const r = row(result, 'done_count');
    expect(r.baseline).toMatchObject({ median: 4, min: 2, max: 6, n: 3, note: null });
    expect(r.experiment).toMatchObject({ median: 9, min: 7, max: 11, n: 3 });
    expect(r.difference).toEqual({ value: 5, word: 'higher' });
    expect(result.statement).toBe(PHRASES.teamFlowNotIndividual);
  });

  it('attaches the few-Sprints note below 3 known values', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, snap('b1', 2), 1),
      makeColumn('b2', 'baseline', 2, snap('b2', 4), 2),
      makeColumn('e1', 'experiment', 1, snap('e1', 3), 3),
    ]);
    const r = row(result, 'done_count');
    expect(r.baseline?.note).toBe(PHRASES.fewSprints);
    expect(r.experiment?.note).toBe(PHRASES.fewSprints);
    expect(r.difference?.word).toBe('same');
  });

  it('excludes unknown values from the summary, counts them and never treats them as zero', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, snap('b1', 10), 1),
      makeColumn('b2', 'baseline', 2, snap('b2', null), 2),
      makeColumn('b3', 'baseline', 3, snap('b3', 20), 3),
      makeColumn('e1', 'experiment', 1, snap('e1', 15), 4),
    ]);
    const r = row(result, 'done_count');
    // Zero would pull the median down to 10; unknown is left out so it is 15.
    expect(r.baseline).toMatchObject({ median: 15, n: 2, excludedUnknown: 1 });
    expect(r.cells[1]).toMatchObject({ state: 'unknown', value: null, unknownReason: 'NO_SAMPLE' });
  });

  it('does not compare Snapshots with different Definition_Hash values, and says which groups differ', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, snap('b1', 100, 'hash-old', { definition: { backlogStatusIds: ['x'], sets: ['a'] } }), 1),
      makeColumn('b2', 'baseline', 2, snap('b2', 2), 2),
      makeColumn('b3', 'baseline', 3, snap('b3', 4), 3),
      makeColumn('e1', 'experiment', 1, snap('e1', 3), 4),
    ]);
    const r = row(result, 'done_count');
    expect(r.cells[0]).toMatchObject({ state: 'not_comparable', value: null, differingGroups: ['Backlog statuses'] });
    // The 100 never enters the summary.
    expect(r.baseline).toMatchObject({ median: 3, max: 4, n: 2, excludedNotComparable: 1 });
    expect(result.columns[0]).toMatchObject({ comparable: false, inSummary: false });
  });

  it('treats a Snapshot with no Definition_Hash as not comparable', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, snap('b1', 1, 'x', { hash: null, definition: null }), 1),
      makeColumn('e1', 'experiment', 1, snap('e1', 2), 2),
    ]);
    expect(row(result, 'done_count').cells[0]?.differingGroups).toEqual(['Definitions not recorded for this Snapshot']);
    expect(row(result, 'done_count').baseline).toBeNull();
    expect(row(result, 'done_count').difference).toBeNull();
  });

  it('requires equal thresholds for threshold-dependent Measures only', () => {
    expect(thresholdsComparable('ageing_wip_rate', 'T1', 'T1')).toBe(true);
    expect(thresholdsComparable('ageing_wip_rate', 'T1', 'T2')).toBe(false);
    expect(thresholdsComparable('testing_wait_rate', 'T1', 'T2')).toBe(false);
    expect(thresholdsComparable('done_count', 'T1', 'T2')).toBe(true);
    expect(thresholdsComparable('ageing_wip_rate', 'T1', null)).toBe(true);
  });

  it('keeps an in-progress Snapshot out of summaries unless included', () => {
    const columns = () => [
      makeColumn('b1', 'baseline', 1, snap('b1', 2), 1),
      makeColumn('e1', 'experiment', 1, snap('e1', 4), 2),
      makeColumn('e2', 'experiment', 2, snap('e2', 100, 'hash-a', { inProgress: true }), 3),
    ];
    const without = row(buildComparison(columns()), 'done_count');
    expect(without.experiment).toMatchObject({ median: 4, n: 1, excludedInProgress: 1 });
    expect(without.cells[2]?.inSummary).toBe(false);
    const included = row(buildComparison(columns(), { includeInProgress: true }), 'done_count');
    expect(included.experiment).toMatchObject({ median: 52, n: 2 });
  });

  it('shows an Iteration without a Snapshot as no snapshot', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, null, 1),
      makeColumn('e1', 'experiment', 1, snap('e1', 4), 2),
    ]);
    expect(row(result, 'done_count').cells[0]?.state).toBe('no_snapshot');
    expect(result.columns[0]?.snapshotId).toBeNull();
  });

  it('orders columns baseline first and by start within a period', () => {
    const result = buildComparison([
      makeColumn('e1', 'experiment', 1, snap('e1', 1), 20),
      makeColumn('b2', 'baseline', 2, snap('b2', 1), 12),
      makeColumn('b1', 'baseline', 1, snap('b1', 1), 5),
    ]);
    expect(result.columns.map((c) => c.iterationId)).toEqual(['b1', 'b2', 'e1']);
  });

  it('reports the blocking signal per Iteration and never a numeric blocking value when absent', () => {
    const blocking = (id: string, signal: 'recorded' | 'absent') =>
      makeSnapshot(id, {
        blockingSignal: signal,
        measures: [
          makeMeasure('blocking_incidence_per_10', signal === 'absent' ? { unknown: 'BLOCKING_SIGNAL_ABSENT' } : 0),
        ],
      });
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, blocking('b1', 'absent'), 1),
      makeColumn('e1', 'experiment', 1, blocking('e1', 'recorded'), 2),
    ]);
    expect(row(result, 'blocking_signal').cells.map((c) => c.text)).toEqual([
      PHRASES.blockingNotRecorded,
      'Blocking recorded',
    ]);
    const incidence = row(result, 'blocking_incidence_per_10');
    expect(incidence.cells[0]).toMatchObject({ state: 'unknown', value: null, unknownReason: 'BLOCKING_SIGNAL_ABSENT' });
    // A recorded zero is a real value and is kept.
    expect(incidence.cells[1]).toMatchObject({ state: 'value', value: 0 });
    expect(incidence.baseline).toBeNull();
  });

  it('names the groups that differ between two definitions', () => {
    expect(differingDefinitionGroups({ readiness: 1, timezone: 'a' }, { readiness: 2, timezone: 'b' })).toEqual([
      'Readiness',
      'Working calendar',
    ]);
    expect(differingDefinitionGroups({ a: 1 }, { a: 1 })).toEqual([]);
  });
});

describe('buildCoverage', () => {
  const coverageSnapshot = (id: string, blocker: number | null, signal: 'recorded' | 'absent') =>
    makeSnapshot(id, {
      blockingSignal: signal,
      measures: [
        makeMeasure(
          'blocker_category_coverage',
          blocker === null ? { unknown: 'BLOCKING_SIGNAL_ABSENT' } : blocker,
          blocker === null ? {} : { kind: 'proportion', numerator: { known: true, value: 9 }, denominator: { known: true, value: 10 } },
        ),
        makeMeasure('classification_coverage', 0.5),
        makeMeasure('ready_at_commitment_rate', { unknown: 'READINESS_NOT_CONFIGURED' }),
      ],
    });

  it('shows values with counts, informational targets in words, and unknown groups', () => {
    const comparison = buildComparison([
      makeColumn('b1', 'baseline', 1, coverageSnapshot('b1', 0.9, 'recorded'), 1),
      makeColumn('e1', 'experiment', 1, coverageSnapshot('e1', 0.96, 'recorded'), 2),
      makeColumn('e2', 'experiment', 2, coverageSnapshot('e2', null, 'absent'), 3),
    ]);
    const coverage = buildCoverage(comparison, { e1: { blockerCategory: 0.95, classification: 0.95 } }, { e1: 'recorded', e2: 'absent' });
    expect(coverage.iterations.map((i) => i.iterationId)).toEqual(['e1', 'e2']);
    const e1 = coverage.iterations[0];
    expect(e1?.values[0]).toMatchObject({ value: 0.96, numerator: 9, denominator: 10, target: 0.95, targetWord: 'at or above target' });
    expect(e1?.values[1]).toMatchObject({ value: 0.5, targetWord: 'below target' });
    expect(e1?.values[2]).toMatchObject({ value: null, target: null, targetWord: null });
    expect(coverage.iterations[1]?.blockingSignal).toBe('absent');
    expect(coverage.iterations[1]?.values[0]).toMatchObject({ value: null, unknownReason: 'BLOCKING_SIGNAL_ABSENT' });
    const dependencies = coverage.groups.find((g) => g.group === 'dependencies');
    // Readiness is the only dependency Measure in this fixture and it is not configured.
    expect(dependencies?.unknownForLackOfInstrumentation).toBe(true);
    expect(coverage.statement).toBe(PHRASES.teamFlowNotIndividual);
  });

  it('reports whether a comparable baseline exists per group', () => {
    const comparison = buildComparison([
      makeColumn('e1', 'experiment', 1, coverageSnapshot('e1', 0.96, 'recorded'), 2),
    ]);
    const coverage = buildCoverage(comparison);
    expect(coverage.groups.every((g) => g.baselineAvailable === false)).toBe(true);
  });

  it('flags a group whose experiment values are all unknown for lack of instrumentation', () => {
    const snapshot = makeSnapshot('e1', {
      measures: [
        makeMeasure('ready_at_commitment_rate', { unknown: 'READINESS_NOT_CONFIGURED' }),
        makeMeasure('blocking_incidence_per_10', { unknown: 'BLOCKING_SIGNAL_ABSENT' }),
        makeMeasure('blocked_time_by_category', { unknown: 'BLOCKING_SIGNAL_ABSENT' }),
      ],
    });
    const coverage = buildCoverage(buildComparison([makeColumn('e1', 'experiment', 1, snapshot, 1)]));
    expect(coverage.groups.find((g) => g.group === 'dependencies')?.unknownForLackOfInstrumentation).toBe(true);
  });
});
