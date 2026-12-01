/**
 * Unit tests for export rows (flow-experiment-support task 21.1; R19, R20.4).
 * Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { buildComparison } from '@/lib/diagnostics/core/comparison';
import { EXPORT_COLUMNS, buildExportDocument, toCsv } from '@/lib/diagnostics/core/exportRows';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { makeColumn, makeMeasure, makeSnapshot } from '../../properties/diagnostics/comparisonFixtures';
import {
  discoverComparisonScenarios,
  runComparisonScenario,
} from '../../fixtures/diagnostics/comparisonHarness';

function document() {
  const columns = [
    makeColumn(
      'b1',
      'baseline',
      1,
      makeSnapshot('b1', {
        blockingSignal: 'absent',
        measures: [
          makeMeasure('done_count', 3, { breakdown: [{ key: 'Task', value: 3 }] }),
          makeMeasure('blocking_incidence_per_10', { unknown: 'BLOCKING_SIGNAL_ABSENT' }),
          makeMeasure('cycle_time', 0, {
            kind: 'distribution',
            value: { known: true, value: { q1: 1, median: 2, q3: 3 } },
            percentiles: { p85: 4 },
          }),
        ],
      }),
      1,
    ),
    makeColumn('e1', 'experiment', 1, null, 2),
  ];
  return buildExportDocument('exp-1', columns, buildComparison(columns));
}

describe('buildExportDocument', () => {
  it('writes one row per Measure and a NO_SNAPSHOT row for an Iteration without a Snapshot', () => {
    const doc = document();
    expect(doc.rows.map((r) => [r.iteration_id, r.measure_id, r.unknown_reason])).toEqual([
      ['b1', 'done_count', null],
      ['b1', 'blocking_incidence_per_10', 'BLOCKING_SIGNAL_ABSENT'],
      ['b1', 'cycle_time', null],
      ['e1', null, 'NO_SNAPSHOT'],
    ]);
    expect(doc.statement).toBe(PHRASES.teamFlowNotIndividual);
    expect(doc.columns).toEqual(EXPORT_COLUMNS);
  });

  it('exports an unknown value as empty with a reason, never as 0', () => {
    const doc = document();
    const unknown = doc.rows.find((r) => r.measure_id === 'blocking_incidence_per_10');
    expect(unknown?.value).toBeNull();
    expect(unknown?.confidence).toBe('unknown');
    const csv = toCsv(doc).split('\r\n');
    const line = csv.find((l) => l.includes('blocking_incidence_per_10')) ?? '';
    const cells = line.split(',');
    expect(cells[EXPORT_COLUMNS.indexOf('value')]).toBe('');
    expect(cells[EXPORT_COLUMNS.indexOf('unknown_reason')]).toBe('BLOCKING_SIGNAL_ABSENT');
  });

  it('writes the median as the value and the quartiles and 85th percentile in their own columns', () => {
    const row = document().rows.find((r) => r.measure_id === 'cycle_time');
    expect(row).toMatchObject({ value: 2, q1: 1, q3: 3, p85: 4 });
  });

  it('holds only the documented columns and puts the fixed statement last in the CSV', () => {
    const csv = toCsv(document()).split('\r\n');
    expect(csv[0]).toBe(EXPORT_COLUMNS.join(','));
    // The phrase has a comma, so the writer quotes it.
    expect(csv[csv.length - 2]).toBe(`"${PHRASES.teamFlowNotIndividual}"`);
    const doc = document();
    for (const row of doc.rows) expect(Object.keys(row)).toEqual([...EXPORT_COLUMNS]);
  });
});

describe('golden comparison fixture privacy', () => {
  it('contains no account, ticket key, title or label in the recorded comparison', () => {
    const scenarios = discoverComparisonScenarios();
    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) {
      const text = JSON.stringify(runComparisonScenario(scenario));
      expect(text).not.toMatch(/synthetic-account/);
      expect(text).not.toMatch(/TST-\d/);
      expect(text).not.toMatch(/Synthetic item/);
      expect(text).not.toMatch(/accountId|assignee/i);
    }
  });
});
