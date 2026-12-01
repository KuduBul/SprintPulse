/**
 * Property tests for the comparison core (flow-experiment-support tasks 18.2, 18.3).
 *
 *  - FX-P11: different-hash Snapshots never enter a period summary (R14.2, R14.3)
 *  - FX-P12: changing person data leaves Measures and the comparison unchanged (R20.1, R20.2)
 *
 * Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildComparison, medianOf, type ComparisonColumnInput } from '@/lib/diagnostics/core/comparison';
import { evaluateEvidence } from '@/lib/diagnostics/core';
import type { EvidenceInput, PersonContext } from '@/lib/diagnostics/core/types';
import { evidenceScenarioArb } from './arbitraries';
import { makeColumn, makeMeasure, makeSnapshot } from './comparisonFixtures';

const NUM_RUNS = 100;

interface ColumnSpec {
  period: 'baseline' | 'experiment';
  hash: 'hash-a' | 'hash-b' | 'hash-c' | null;
  value: number | null;
  inProgress: boolean;
}

const columnSpecArb: fc.Arbitrary<ColumnSpec> = fc.record({
  period: fc.constantFrom<'baseline' | 'experiment'>('baseline', 'experiment'),
  hash: fc.constantFrom<'hash-a' | 'hash-b' | 'hash-c' | null>('hash-a', 'hash-a', 'hash-a', 'hash-b', 'hash-c', null),
  value: fc.option(fc.integer({ min: 0, max: 40 }), { nil: null }),
  inProgress: fc.boolean(),
});

function toColumns(specs: readonly ColumnSpec[]): ComparisonColumnInput[] {
  return specs.map((spec, index) =>
    makeColumn(
      `i${index}`,
      spec.period,
      index,
      makeSnapshot(`i${index}`, {
        hash: spec.hash,
        definition: spec.hash === null ? null : { sets: [spec.hash] },
        inProgress: spec.inProgress,
        measures: [makeMeasure('done_count', spec.value === null ? { unknown: 'NO_SAMPLE' } : spec.value)],
      }),
      index + 1,
    ),
  );
}

describe('Property FX-P11: different-hash Snapshots never enter a summary (R14.2, R14.3)', () => {
  it('only Snapshots with the reference hash feed a summary, and the summary matches an independent median', () => {
    fc.assert(
      fc.property(fc.array(columnSpecArb, { minLength: 1, maxLength: 9 }), fc.boolean(), (specs, includeInProgress) => {
        const result = buildComparison(toColumns(specs), { includeInProgress });
        const row = result.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count');
        expect(row).toBeDefined();
        if (!row) return;

        // Every cell that entered a summary belongs to a comparable column with the reference hash.
        row.cells.forEach((cell, index) => {
          const column = result.columns[index];
          if (!column) throw new Error('missing column');
          if (cell.inSummary) {
            expect(column.definitionHash).not.toBeNull();
            expect(column.definitionHash).toBe(result.referenceHash);
            expect(column.comparable).toBe(true);
          }
          if (column.snapshotId !== null && column.definitionHash !== result.referenceHash) {
            expect(cell.state).toBe('not_comparable');
            expect(cell.value).toBeNull();
            expect(cell.inSummary).toBe(false);
          }
        });

        // Independent model: the values of comparable, counted, known cells per period.
        for (const period of ['baseline', 'experiment'] as const) {
          const expected: number[] = [];
          specs.forEach((spec, index) => {
            const column = result.columns.find((c) => c.iterationId === `i${index}`);
            if (!column || column.period !== period) return;
            if (spec.hash === null || spec.hash !== result.referenceHash) return;
            if (spec.inProgress && !includeInProgress) return;
            if (spec.value === null) return;
            expected.push(spec.value);
          });
          const summary = period === 'baseline' ? row.baseline : row.experiment;
          if (expected.length === 0) {
            expect(summary).toBeNull();
          } else {
            expect(summary?.n).toBe(expected.length);
            expect(summary?.median).toBe(medianOf(expected));
            expect(summary?.min).toBe(Math.min(...expected));
            expect(summary?.max).toBe(Math.max(...expected));
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('changing the values of non-comparable Snapshots leaves every summary and difference unchanged', () => {
    fc.assert(
      fc.property(
        fc.array(columnSpecArb, { minLength: 2, maxLength: 9 }),
        fc.integer({ min: 0, max: 1000 }),
        (specs, replacement) => {
          const before = buildComparison(toColumns(specs));
          const reference = before.referenceHash;
          const changed = specs.map((spec) =>
            spec.hash !== reference ? { ...spec, value: replacement } : spec,
          );
          const after = buildComparison(toColumns(changed));
          const pick = (r: typeof before) => {
            const row = r.groups.flatMap((g) => g.rows).find((x) => x.id === 'done_count');
            return { baseline: row?.baseline, experiment: row?.experiment, difference: row?.difference };
          };
          expect(after.referenceHash).toBe(reference);
          expect(pick(after)).toEqual(pick(before));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('Property FX-P12: person data does not change Measures or the comparison (R20.1, R20.2)', () => {
  const personArb: fc.Arbitrary<PersonContext> = fc.record({
    ref: fc.string({ minLength: 1, maxLength: 12 }).map((s) => `p_${s}`),
    displayName: fc.string({ minLength: 1, maxLength: 20 }),
  });

  const asSecondVersion = (input: EvidenceInput): EvidenceInput => ({ ...structuredClone(input), measureSetVersion: 2 });

  function comparisonOf(input: EvidenceInput) {
    const output = evaluateEvidence(input);
    const column = (id: string, period: 'baseline' | 'experiment', day: number) =>
      makeColumn(
        id,
        period,
        day,
        makeSnapshot(id, { measures: output.measures, blockingSignal: output.blockingSignal ?? null }),
        day,
      );
    return {
      measures: output.measures,
      comparison: buildComparison([column('a', 'baseline', 1), column('b', 'experiment', 2)]),
    };
  }

  it('replacing or removing every assignee and actor leaves the Version 2 Measures and the comparison identical', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, personArb, personArb, ({ input }, assignee, actor) => {
        const base = asSecondVersion(input);
        const baseline = comparisonOf(base);

        const replaced = asSecondVersion(input);
        replaced.items = replaced.items.map((item) => ({ ...item, assignee }));
        replaced.events = replaced.events.map((event) => ({ ...event, actor }));
        expect(comparisonOf(replaced)).toEqual(baseline);

        const removed = asSecondVersion(input);
        removed.items = removed.items.map((item) => ({ ...item, assignee: null }));
        removed.events = removed.events.map((event) => ({ ...event, actor: null }));
        expect(comparisonOf(removed)).toEqual(baseline);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('puts no person-derived key in any breakdown', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input, tokens }) => {
        const { measures } = comparisonOf(asSecondVersion(input));
        const keys = measures.flatMap((m) => (m.breakdown ?? []).map((b) => b.key));
        const serialized = JSON.stringify(keys);
        for (const person of tokens.people) expect(serialized).not.toContain(person);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
