/**
 * Golden comparison fixtures (flow-experiment-support task 22.1; R21.3, R21.4).
 *
 * Each fixture directory with a `comparison.json` runs every Iteration through
 * the full pipeline, builds the comparison and compares it with the recorded
 * `expected.json` field by field. The recorded Rule_Versions, rule set version,
 * prohibited-term list version and Measure_Set_Version are pinned: a change
 * fails with a message naming the fixture and the changed version.
 */
import { describe, expect, it } from 'vitest';
import { diffFields, formatDiffs } from '../../fixtures/diagnostics/harness';
import {
  comparisonPinDrifts,
  discoverComparisonScenarios,
  hasComparisonExpected,
  loadComparisonExpected,
  runComparisonScenario,
} from '../../fixtures/diagnostics/comparisonHarness';

const scenarios = discoverComparisonScenarios();

describe('golden comparison fixtures', () => {
  it('includes the baseline-vs-experiment fixture', () => {
    expect(scenarios.map((s) => s.name)).toContain('baseline-vs-experiment');
  });

  describe.each(scenarios.map((s) => [s.name, s] as const))('%s', (name, scenario) => {
    it('matches the recorded comparison field by field', () => {
      expect(
        hasComparisonExpected(scenario),
        `Fixture ${name}: expected.json is missing. Record it with RECORD_GOLDEN=1 npx tsx tests/fixtures/diagnostics/record.ts ${name}`,
      ).toBe(true);
      const expected = loadComparisonExpected(scenario);
      const actual = runComparisonScenario(scenario);
      const drifts = comparisonPinDrifts(expected.pins, actual.pins);
      if (drifts.length > 0) {
        throw new Error(
          drifts
            .map((d) => `Fixture ${name}: ${d.what} changed (${d.recorded} -> ${d.current}); re-record expected outputs`)
            .join('\n'),
        );
      }
      const diffs = diffFields(actual, expected);
      if (diffs.length > 0) throw new Error(formatDiffs(name, diffs));
    });
  });

  describe('baseline-vs-experiment', () => {
    const scenario = scenarios.find((s) => s.name === 'baseline-vs-experiment');
    const { comparison } = scenario ? runComparisonScenario(scenario) : { comparison: null };

    it('has three baseline and three experiment Iterations, one with a definition change and one in progress', () => {
      expect(comparison).not.toBeNull();
      if (!comparison) return;
      expect(comparison.columns.filter((c) => c.period === 'baseline')).toHaveLength(3);
      expect(comparison.columns.filter((c) => c.period === 'experiment')).toHaveLength(3);
      expect(comparison.columns.filter((c) => !c.comparable).map((c) => c.iterationId)).toEqual(['IT-B1']);
      expect(comparison.columns.filter((c) => c.inProgress).map((c) => c.iterationId)).toEqual(['IT-E3']);
    });

    it('has exactly one absent Blocking_Signal and shows it as not recorded', () => {
      const row = comparison?.groups.flatMap((g) => g.rows).find((r) => r.id === 'blocking_signal');
      expect(row?.cells.filter((c) => c.text === 'Blocking not recorded for this Sprint')).toHaveLength(1);
    });

    it('keeps the changed-definition Iteration out of every summary and names the differing group', () => {
      const row = comparison?.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count');
      expect(row?.cells[0]).toMatchObject({ state: 'not_comparable', value: null, differingGroups: ['Backlog statuses'] });
      expect(row?.baseline?.n).toBe(2);
    });

    it('uses only the words higher, lower and same for differences', () => {
      const words = new Set(
        comparison?.groups.flatMap((g) => g.rows).flatMap((r) => (r.difference ? [r.difference.word] : [])),
      );
      expect([...words].every((w) => ['higher', 'lower', 'same'].includes(w))).toBe(true);
      expect(words.size).toBeGreaterThan(0);
    });
  });
});
