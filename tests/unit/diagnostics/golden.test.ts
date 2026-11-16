/**
 * Golden fixture harness test (task 10.1, R31.2, R31.5, R31.6).
 *
 * Iterates every scenario directory under `tests/fixtures/diagnostics/<scenario>/`
 * and runs the FULL pure pipeline for each — mapJiraPayload → normalizer →
 * asOfReconstructor → calculators → thresholdResolver → observationEngine →
 * qualityState — through the composed `evaluateEvidence` entry point, comparing
 * the result against the recorded `expected.json` field by field (R31.2).
 *
 * Three checks run per fixture:
 *   1. Rule_Version pin (R31.6): if a rule's recorded version differs from the
 *      current rule set, fail with the exact message
 *      `Fixture <name>: rule <ruleId> changed (<old> -> <new>); re-record
 *      expected outputs`.
 *   2. Field-by-field comparison (R31.2): a readable diff naming each differing
 *      field path, never a single deep-equal dump.
 *
 * Plus one suite-wide check:
 *   3. Fixture hygiene (R31.5): fails on any `atlassian.net` host other than
 *      `example.atlassian.net`, or any email-shaped value anywhere in the
 *      fixture files — synthetic-data-only enforcement for a public repo.
 *
 * The harness is robust to zero scenarios: task 10.1 creates no fixture data
 * (that is task 10.2), so with none present the pipeline suite is skipped
 * gracefully and only the hygiene scan (which also passes on an empty tree)
 * runs. The scenario count assertion tolerates zero.
 */
import { describe, expect, it } from 'vitest';

import {
  diffFields,
  discoverScenarios,
  formatDiffs,
  hasExpected,
  loadExpected,
  runScenario,
  ruleVersionDrifts,
  scanFixtureHygiene,
  toExpected,
  type Scenario,
} from '../../fixtures/diagnostics/harness';

const scenarios = discoverScenarios();

describe('golden fixtures', () => {
  it('discovers a non-negative number of scenarios', () => {
    // Task 10.1 ships the harness with no fixture data (10.2 adds it), so zero
    // scenarios is valid; the harness must not crash. >= 0 asserts discovery ran.
    expect(scenarios.length).toBeGreaterThanOrEqual(0);
  });

  if (scenarios.length === 0) {
    it.skip('runs the full pipeline for each scenario (no fixtures recorded yet)', () => {
      // No scenarios under tests/fixtures/diagnostics/ yet; added in task 10.2.
    });
  }

  describe.each(scenarios.map((s) => [s.name, s] as const))('%s', (name, scenario: Scenario) => {
    it('matches the recorded expected output field by field', () => {
      expect(
        hasExpected(scenario),
        `Fixture ${name}: expected.json is missing. Record it with RECORD_GOLDEN=1 ` +
          `node --import tsx tests/fixtures/diagnostics/record.ts`,
      ).toBe(true);

      const expected = loadExpected(scenario);

      // 1. Rule_Version pin check first (R31.6) — exact message contract.
      const drifts = ruleVersionDrifts(expected);
      if (drifts.length > 0) {
        const messages = drifts.map(
          (d) => `Fixture ${name}: rule ${d.ruleId} changed (${d.recorded} -> ${d.current}); re-record expected outputs`,
        );
        throw new Error(messages.join('\n'));
      }

      // 2. Full pipeline + field-by-field diff (R31.2).
      const actual = toExpected(runScenario(scenario));
      const diffs = diffFields(actual, expected);
      if (diffs.length > 0) throw new Error(formatDiffs(name, diffs));
    });
  });
});

describe('golden fixture hygiene (R31.5)', () => {
  it('contains only synthetic hosts and no email-shaped values', () => {
    const violations = scanFixtureHygiene();
    if (violations.length > 0) {
      const lines = violations.map(
        (v) =>
          `  ${v.file}: ${v.kind === 'email' ? 'email-shaped value' : 'non-example atlassian.net host'} "${v.value}"`,
      );
      throw new Error(
        `Golden fixtures must use synthetic data only (R31.5). ` +
          `Found ${violations.length} violation(s):\n${lines.join('\n')}`,
      );
    }
    expect(violations).toHaveLength(0);
  });
});
