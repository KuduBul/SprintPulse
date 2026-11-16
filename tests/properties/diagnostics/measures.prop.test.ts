/**
 * Measure property tests (tasks 6.13, 6.14, 6.15) for `core/measures.ts`.
 *
 *  - Property 60: Measure invariants (R22.1, R22.2, R22.6, R22.9)
 *  - Property 61: Measure Confidence function (R22.3, R22.4)
 *  - Property 93: Rework Measures agree with per-item results (R22.7, R22.8)
 *
 * Design statements (authoritative, design.md):
 *   P60 — "...sample size + excluded-unknown count = sample population size;
 *          unknown inputs are excluded from numerator, denominator and
 *          distribution values; proportion Measures satisfy 0 ≤ numerator ≤
 *          denominator and value in [0, 1]; incidence numerators are
 *          non-negative integers; distribution Measures satisfy Q1 ≤ median ≤
 *          Q3."
 *   P61 — "Confidence is `unknown` with value `unknown` when sample size is 0;
 *          `low` when sample size is below the minimum or the unknown share
 *          exceeds 1 − minimum completeness; and `normal` otherwise unless
 *          lowered by a partial capability."
 *   P93 — "the Backward transitions count equals the sum of per-item rework
 *          counts over items whose count is known, its excluded-unknown count
 *          equals the number of items whose count is `unknown`, and the Rework
 *          incidence numerator is at most the Backward transitions value plus
 *          the number of numerator items whose total count is `unknown`."
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeMeasures,
  measureConfidence,
  MEASURE_IDS,
  type MeasureInputs,
  type ConfidenceThresholds,
} from '@/lib/diagnostics/core/measures';
import type { CarryOverResult } from '@/lib/diagnostics/core/calculator/carryOver';
import type { ReworkResult } from '@/lib/diagnostics/core/calculator/rework';
import type { NeverStartedResult } from '@/lib/diagnostics/core/calculator/neverStarted';
import type { BlockingResult } from '@/lib/diagnostics/core/calculator/blocking';
import type { StaleFlowResult } from '@/lib/diagnostics/core/calculator/staleFlow';
import type { Confidence, Quartiles, Tri } from '@/lib/diagnostics/core/types';
import { known, unknown } from '@/lib/diagnostics/core/types';

const EPS = 1e-9;

// ---------------------------------------------------------------------------
// Per-item result arbitraries (each tri-state so unknowns are exercised)
// ---------------------------------------------------------------------------

const triBoolArb: fc.Arbitrary<Tri<boolean>> = fc.oneof(
  fc.boolean().map((b) => known(b)),
  fc.constant(unknown<boolean>('PARTIAL_HISTORY')),
);

const triNumArb = (min: number, max: number): fc.Arbitrary<Tri<number>> =>
  fc.oneof(
    fc.integer({ min, max }).map((n) => known(n)),
    fc.constant(unknown<number>('PARTIAL_HISTORY')),
  );

const carryOverArb: fc.Arbitrary<CarryOverResult> = triBoolArb.map((value) =>
  value.known ? { value, count: value.value ? 1 : 0 } : { value },
);

/** A rework result whose `count`/`hasRework` are mutually consistent (as the calculator guarantees). */
const reworkArb: fc.Arbitrary<ReworkResult> = fc.oneof(
  // known count n ≥ 0 → hasRework known(n>0)
  fc.integer({ min: 0, max: 5 }).map<ReworkResult>((n) => ({
    count: known(n),
    lowerBound: n,
    hasRework: known(n > 0),
    transitions: [],
  })),
  // unknown count, lower bound > 0 → hasRework known(true)
  fc.integer({ min: 1, max: 4 }).map<ReworkResult>((lb) => ({
    count: unknown<number>('UNMAPPED_STATUS'),
    lowerBound: lb,
    hasRework: known(true),
    transitions: [],
  })),
  // unknown count, nothing classified → hasRework unknown
  fc.constant<ReworkResult>({
    count: unknown<number>('PARTIAL_HISTORY'),
    lowerBound: 0,
    hasRework: unknown<boolean>('PARTIAL_HISTORY'),
    transitions: [],
  }),
);

const neverStartedArb: fc.Arbitrary<NeverStartedResult> = triBoolArb.map((neverStarted) => ({
  neverStarted,
  evaluatedAt: 1000,
  removedBeforeAsOf: false,
}));

const blockingArb: fc.Arbitrary<BlockingResult> = triNumArb(0, 4).map(
  (incidentCount): BlockingResult => ({
    incidents: known([]),
    incidentCount,
    totalDurationMs: known(0),
    currentlyBlocked: known(false),
    confidence: 'normal',
    missingSource: null,
  }),
);

const staleFlowArb: fc.Arbitrary<StaleFlowResult> = triNumArb(0, 30).map(
  (statusAgeWorkingDays): StaleFlowResult => ({
    statusId: known('1'),
    statusAgeWorkingDays,
    daysSinceLastUpdate: null,
    daysSinceLastFlowEvent: null,
  }),
);

// ---------------------------------------------------------------------------
// MeasureInputs arbitrary over a shared population of source IDs
// ---------------------------------------------------------------------------

interface BuiltInputs {
  inputs: MeasureInputs;
  reworkMap: Map<string, ReworkResult>;
}

const measureInputsArb: fc.Arbitrary<BuiltInputs> = fc
  .record({
    n: fc.integer({ min: 0, max: 12 }),
    minSampleSize: fc.integer({ min: 1, max: 8 }),
    minCompleteness: fc.double({ min: 0.5, max: 1, noNaN: true }),
    carry: fc.array(carryOverArb, { maxLength: 12 }),
    rework: fc.array(reworkArb, { maxLength: 12 }),
    never: fc.array(neverStartedArb, { maxLength: 12 }),
    blocking: fc.array(blockingArb, { maxLength: 12 }),
    ageing: fc.array(triBoolArb, { maxLength: 12 }),
    testing: fc.array(triBoolArb, { maxLength: 12 }),
    completion: fc.array(triBoolArb, { maxLength: 12 }),
    statusAge: fc.array(staleFlowArb, { maxLength: 12 }),
    timeInTesting: fc.array(triNumArb(0, 20), { maxLength: 12 }),
  })
  .map((r) => {
    const ids = Array.from({ length: r.n }, (_, i) => `TST-${i + 1}`);
    const take = <T>(xs: T[]): Map<string, T> => {
      const m = new Map<string, T>();
      ids.forEach((id, i) => {
        if (i < xs.length) m.set(id, xs[i]);
      });
      return m;
    };
    const reworkMap = take(r.rework);
    const inputs: MeasureInputs = {
      population: ids,
      minSampleSize: r.minSampleSize,
      minCompleteness: r.minCompleteness,
      carryOver: take(r.carry),
      rework: reworkMap,
      neverStarted: take(r.never),
      blocking: take(r.blocking),
      ageingWip: take(r.ageing),
      testingWait: take(r.testing),
      completion: take(r.completion),
      statusAge: take(r.statusAge),
      statusAgePopulation: ids,
      timeInTesting: take(r.timeInTesting),
      timeInTestingPopulation: ids,
    };
    return { inputs, reworkMap };
  });

// ---------------------------------------------------------------------------
// Property 60: Measure invariants (R22.1, R22.2, R22.6, R22.9)
// ---------------------------------------------------------------------------

function isQuartiles(v: number | Quartiles): v is Quartiles {
  return typeof v === 'object' && v !== null && 'q1' in v;
}

describe('Property 60: Measure invariants (R22.1, R22.2, R22.6, R22.9)', () => {
  it('every Measure satisfies the structural and numeric invariants', () => {
    fc.assert(
      fc.property(measureInputsArb, ({ inputs }) => {
        const measures = computeMeasures(inputs);
        for (const m of measures) {
          // R22.1: required fields present.
          expect(typeof m.id).toBe('string');
          expect(['proportion', 'incidence', 'count', 'distribution']).toContain(m.kind);
          expect(typeof m.unit).toBe('string');
          expect(['complete', 'degraded', 'partial', 'invalid']).toContain(m.qualityState);
          expect(['normal', 'low', 'unknown']).toContain(m.confidence);

          // R22.6: sampleSize + excludedUnknown == samplePopulationSize.
          expect(m.sampleSize + m.excludedUnknown).toBe(m.samplePopulationSize);
          expect(m.sampleSize).toBeGreaterThanOrEqual(0);
          expect(m.excludedUnknown).toBeGreaterThanOrEqual(0);

          if (m.sampleSize === 0) {
            // R22.4: 0-sample value and Confidence are unknown.
            expect(m.value.known).toBe(false);
            expect(m.confidence).toBe('unknown');
          }

          if (m.kind === 'proportion') {
            // R22.6: 0 ≤ numerator ≤ denominator, value in [0,1].
            if (m.numerator.known && m.denominator.known) {
              expect(m.numerator.value).toBeGreaterThanOrEqual(0);
              expect(m.numerator.value).toBeLessThanOrEqual(m.denominator.value);
            }
            if (m.value.known) {
              const v = m.value.value as number;
              expect(v).toBeGreaterThanOrEqual(-EPS);
              expect(v).toBeLessThanOrEqual(1 + EPS);
            }
          }

          if (m.kind === 'incidence' && m.numerator.known) {
            // R22.6: incidence numerator is a non-negative integer.
            expect(m.numerator.value).toBeGreaterThanOrEqual(0);
            expect(Number.isInteger(m.numerator.value)).toBe(true);
          }

          if (m.kind === 'distribution' && m.value.known && isQuartiles(m.value.value)) {
            // R22.6: Q1 ≤ median ≤ Q3.
            const { q1, median, q3 } = m.value.value;
            expect(q1).toBeLessThanOrEqual(median + EPS);
            expect(median).toBeLessThanOrEqual(q3 + EPS);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('unknown inputs land in excludedUnknown, not the numerator (R22.2)', () => {
    fc.assert(
      fc.property(measureInputsArb, ({ inputs }) => {
        const measures = computeMeasures(inputs);
        // Carry-over rate reads the whole population; count the known carry-over values.
        const knownCarry = [...inputs.population].filter((id) => inputs.carryOver.get(id)?.value.known).length;
        const m = measures.find((x) => x.id === MEASURE_IDS.carryOverRate)!;
        expect(m.sampleSize).toBe(knownCarry);
        expect(m.excludedUnknown).toBe(inputs.population.length - knownCarry);
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 61: Measure Confidence function (R22.3, R22.4)
// ---------------------------------------------------------------------------

describe('Property 61: Measure Confidence function (R22.3, R22.4)', () => {
  it('matches the exact threshold function of sample size and unknown share', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50 }), // samplePopulationSize
        fc.integer({ min: 0, max: 50 }), // sampleSize candidate
        fc.integer({ min: 0, max: 50 }), // excludedUnknown candidate
        fc.integer({ min: 1, max: 10 }), // minSampleSize
        fc.double({ min: 0.5, max: 1, noNaN: true }), // minCompleteness
        fc.constantFrom<Confidence>('normal', 'low'),
        (pop, s, u, minSampleSize, minCompleteness, floor) => {
          // Keep the identity sampleSize + excludedUnknown == population consistent.
          const sampleSize = Math.min(s, pop);
          const excludedUnknown = pop - sampleSize;
          const thresholds: ConfidenceThresholds = { minSampleSize, minCompleteness };
          const result = measureConfidence(pop, sampleSize, excludedUnknown, thresholds, floor);

          // Independent re-derivation of the specified function.
          let expected: Confidence;
          if (sampleSize === 0) {
            expected = 'unknown';
          } else {
            const unknownShare = pop > 0 ? excludedUnknown / pop : 0;
            const low = sampleSize < minSampleSize || unknownShare > 1 - minCompleteness;
            expected = low ? 'low' : floor === 'low' ? 'low' : 'normal';
          }
          void u;
          expect(result).toBe(expected);
        },
      ),
      { numRuns: 400 },
    );
  });

  it('capability floor never RAISES confidence and never overrides a 0-sample unknown', () => {
    const t: ConfidenceThresholds = { minSampleSize: 5, minCompleteness: 0.9 };
    // 0 sample: floor 'normal' cannot make it anything but unknown.
    expect(measureConfidence(3, 0, 3, t, 'normal')).toBe('unknown');
    expect(measureConfidence(3, 0, 3, t, 'low')).toBe('unknown');
    // A healthy sample that would be 'normal' is lowered to 'low' by the floor,
    // but the floor can never turn 'low' into 'normal'.
    const healthy = measureConfidence(10, 10, 0, t, 'normal');
    const floored = measureConfidence(10, 10, 0, t, 'low');
    expect(healthy).toBe('normal');
    expect(floored).toBe('low');
  });
});

// ---------------------------------------------------------------------------
// Property 93: Rework Measures agree with per-item results (R22.7, R22.8)
// ---------------------------------------------------------------------------

describe('Property 93: Rework Measures agree with per-item results (R22.7, R22.8)', () => {
  it('backward_transitions sums known per-item counts; excludedUnknown counts unknown-count items', () => {
    fc.assert(
      fc.property(measureInputsArb, ({ inputs, reworkMap }) => {
        const measures = computeMeasures(inputs);
        const backward = measures.find((m) => m.id === MEASURE_IDS.backwardTransitions)!;
        const incidence = measures.find((m) => m.id === MEASURE_IDS.reworkIncidence)!;

        // Per-item counts over the population (absent → treated as unknown by the builder).
        let expectedSum = 0;
        let knownCount = 0;
        let unknownCount = 0;
        let hasReworkTrueCount = 0;
        let hasReworkTrueUnknownCount = 0;
        for (const id of inputs.population) {
          const r = reworkMap.get(id);
          if (r && r.count.known) {
            expectedSum += r.count.value;
            knownCount += 1;
          } else {
            unknownCount += 1;
          }
          if (r && r.hasRework.known && r.hasRework.value === true) {
            hasReworkTrueCount += 1;
            if (!(r && r.count.known)) hasReworkTrueUnknownCount += 1;
          }
        }

        // R22.8 / D10: value = sum of KNOWN per-item counts; unknown-count items excluded.
        if (backward.sampleSize === 0) {
          expect(backward.value.known).toBe(false);
        } else {
          expect(backward.value).toEqual(known(expectedSum));
        }
        expect(backward.sampleSize).toBe(knownCount);
        expect(backward.excludedUnknown).toBe(unknownCount);

        // R22.7: rework_incidence numerator counts items whose hasRework is known-true.
        if (incidence.numerator.known) {
          expect(incidence.numerator.value).toBe(hasReworkTrueCount);
          // The numerator is at most the backward value plus the numerator items
          // whose exact total count is unknown (design P93).
          const backwardValue = backward.value.known ? (backward.value.value as number) : 0;
          expect(incidence.numerator.value).toBeLessThanOrEqual(
            backwardValue + hasReworkTrueUnknownCount,
          );
        }
      }),
      { numRuns: 300 },
    );
  });
});
