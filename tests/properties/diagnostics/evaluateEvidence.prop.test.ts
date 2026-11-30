/**
 * Properties of the whole evidence pipeline `evaluateEvidence` (tasks 8.16-8.18).
 *
 *  - Property 76: Evaluation is reproducible from frozen inputs (R23.10, R24.16, R27.10)
 *  - Property 77: Evaluation is permutation-invariant (R24.17)
 *  - Property 83: People do not affect evidence (R26.6, R26.8)
 *
 * Inputs are perturbations of the `working-days-dst-holiday` golden fixture
 * (see `evidenceScenarioArb`). No database, no network.
 */
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { evaluateEvidence } from '@/lib/diagnostics/core/index';
import { resolveThresholds } from '@/lib/diagnostics/core/thresholdResolver';
import type { EvidenceInput, PersonContext } from '@/lib/diagnostics/core/types';

import { evidenceScenarioArb, permuteByKeys } from './arbitraries';

const NUM_RUNS = 100;

/** Deep clone so mutation of one evaluation's input can never leak into another. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('generator sanity', () => {
  it('produces scenarios that exercise Observations, not only empty outputs', () => {
    const samples = fc.sample(evidenceScenarioArb, { numRuns: 100, seed: 7 });
    const withObservations = samples.filter(
      (s) => evaluateEvidence(s.input).observations.some((o) => o.rules.some((r) => r.id !== 'DATA_QUALITY')),
    );
    expect(withObservations.length).toBeGreaterThan(10);
  });
});

describe('Property 76: Evaluation is reproducible from frozen inputs (R23.10, R24.16, R27.10)', () => {
  it('evaluating the same input twice yields deep-equal output', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input }) => {
        const first = evaluateEvidence(clone(input));
        const second = evaluateEvidence(clone(input));
        expect(second).toEqual(first);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('does not depend on the wall clock', () => {
    fc.assert(
      fc.property(
        evidenceScenarioArb,
        fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2040, 0, 1) }),
        ({ input }, shiftedNow) => {
          vi.useFakeTimers();
          vi.setSystemTime(Date.UTC(2024, 3, 6));
          const at = evaluateEvidence(clone(input));
          vi.setSystemTime(shiftedNow);
          const shifted = evaluateEvidence(clone(input));
          vi.useRealTimers();
          expect(shifted).toEqual(at);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('re-evaluating a frozen snapshot ignores later configuration and rule-set descriptor changes', () => {
    fc.assert(
      fc.property(
        evidenceScenarioArb,
        fc.integer({ min: 1, max: 40 }),
        ({ input }, bump) => {
          // Freeze the threshold resolutions (R23.9), as publication does.
          const frozen: EvidenceInput = { ...clone(input), thresholds: resolveThresholds(input.config) };
          const original = evaluateEvidence(clone(frozen));

          // Later: team edits thresholds and a newer rule-set descriptor exists.
          const later = clone(frozen);
          for (const definition of Object.values(later.config.thresholds)) {
            if (definition) definition.fixed = definition.fixed + bump;
          }
          later.ruleSet = { ...later.ruleSet, version: 'diagnostics-rules@9.9.9' };

          expect(evaluateEvidence(later)).toEqual(original);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('Property 77: Evaluation is permutation-invariant (R24.17)', () => {
  it('shuffling items and events leaves Observations (and their order) identical', () => {
    fc.assert(
      fc.property(
        evidenceScenarioArb,
        fc.array(fc.integer(), { minLength: 128, maxLength: 128 }),
        fc.array(fc.integer(), { minLength: 128, maxLength: 128 }),
        ({ input }, itemKeys, eventKeys) => {
          const baseline = evaluateEvidence(clone(input));
          const shuffled: EvidenceInput = {
            ...clone(input),
            items: permuteByKeys(clone(input.items), itemKeys),
            events: permuteByKeys(clone(input.events), eventKeys),
          };
          const result = evaluateEvidence(shuffled);
          expect(result.observations).toEqual(baseline.observations);
          // The permutation must not change any other output either.
          expect(result).toEqual(baseline);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('Property 83: People do not affect evidence (R26.6, R26.8)', () => {
  const personArb: fc.Arbitrary<PersonContext> = fc.record({
    ref: fc.string({ minLength: 1, maxLength: 12 }).map((s) => `p_${s}`),
    displayName: fc.string({ minLength: 1, maxLength: 20 }),
  });

  it('replacing every assignee and actor leaves the whole output identical', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, personArb, personArb, ({ input }, assignee, actor) => {
        const baseline = evaluateEvidence(clone(input));
        const replaced = clone(input);
        replaced.items = replaced.items.map((item) => ({ ...item, assignee }));
        replaced.events = replaced.events.map((event) => ({ ...event, actor }));
        expect(evaluateEvidence(replaced)).toEqual(baseline);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('removing all assignee and actor context leaves the whole output identical', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input }) => {
        const baseline = evaluateEvidence(clone(input));
        const removed = clone(input);
        removed.items = removed.items.map((item) => ({ ...item, assignee: null }));
        removed.events = removed.events.map((event) => ({ ...event, actor: null }));
        const result = evaluateEvidence(removed);
        expect(result).toEqual(baseline);
        expect(result.measures).toEqual(baseline.measures);
        expect(result.observations).toEqual(baseline.observations);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('never exposes a person in the output', () => {
    fc.assert(
      fc.property(evidenceScenarioArb, ({ input, tokens }) => {
        const serialized = JSON.stringify(evaluateEvidence(clone(input)));
        for (const person of tokens.people) expect(serialized).not.toContain(person);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
