/**
 * Comparison behaviour with a retro point rule (flow-experiment-support R23). Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { buildComparison } from '@/lib/diagnostics/core/comparison';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { findProhibited } from '@/lib/diagnostics/core/prohibitedTerms';
import { makeColumn, makeMeasure, makeSnapshot } from '../../properties/diagnostics/comparisonFixtures';

const at = (id: string, value: number, extra: Record<string, unknown> = {}) => ({
  ...makeSnapshot(id, { measures: [makeMeasure('done_count', value)] }),
  asOfMode: 'retro_point',
  timezone: 'Africa/Johannesburg',
  ...extra,
});
const doneRow = (result: ReturnType<typeof buildComparison>) =>
  result.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count')!;

describe('comparison with a retro point rule', () => {
  it('counts retro-point Snapshots in the summary, including an open Sprint', () => {
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, at('b1', 2), 1),
      makeColumn('b2', 'baseline', 2, at('b2', 4), 2),
      makeColumn('e1', 'experiment', 1, at('e1', 9), 3),
    ]);
    const r = doneRow(result);
    expect(r.baseline).toMatchObject({ n: 2, median: 3 });
    expect(r.experiment).toMatchObject({ n: 1, median: 9 });
    expect(result.columns.every((c) => c.inSummary)).toBe(true);
  });

  it('shows a Snapshot not measured at the retro point but leaves it out of the summary', () => {
    const notAtPoint = at('b2', 40, { asOfMode: 'completion', notAtRetroPoint: true });
    const result = buildComparison([
      makeColumn('b1', 'baseline', 1, at('b1', 2), 1),
      makeColumn('b2', 'baseline', 2, notAtPoint, 2),
      makeColumn('e1', 'experiment', 1, at('e1', 9), 3),
    ]);
    const r = doneRow(result);
    expect(r.baseline).toMatchObject({ n: 1, median: 2, excludedNotAtRetroPoint: 1 });
    const column = result.columns.find((c) => c.iterationId === 'b2')!;
    expect(column.inSummary).toBe(false);
    expect(column.notAtRetroPoint).toBe(true);
    const cell = r.cells.find((c) => c.iterationId === 'b2')!;
    expect(cell).toMatchObject({ state: 'value', value: 40, inSummary: false });
  });

  it('does not report the excluded count when every Snapshot is at the retro point', () => {
    const result = buildComparison([makeColumn('b1', 'baseline', 1, at('b1', 2), 1)]);
    expect('excludedNotAtRetroPoint' in doneRow(result).baseline!).toBe(false);
  });

  it('exposes how and where each column was measured', () => {
    const result = buildComparison([makeColumn('b1', 'baseline', 1, at('b1', 2), 1)]);
    expect(result.columns[0]).toMatchObject({ asOfMode: 'retro_point', asOfTimezone: 'Africa/Johannesburg' });
  });

  it('without a rule nothing changes: no retro fields on columns', () => {
    const plain = makeSnapshot('b1', { measures: [makeMeasure('done_count', 2)] });
    const result = buildComparison([makeColumn('b1', 'baseline', 1, plain, 1)]);
    expect('notAtRetroPoint' in result.columns[0]!).toBe(false);
    expect('asOfMode' in result.columns[0]!).toBe(false);
  });

  it('the fixed phrase carries no verdict word', () => {
    expect(PHRASES.notAtRetroPoint).toBe('Not measured at the retro point');
    expect(findProhibited(PHRASES.notAtRetroPoint)).toBeNull();
  });
});
