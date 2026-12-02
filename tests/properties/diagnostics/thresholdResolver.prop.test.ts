/**
 * Properties 63 and 64 (tasks 23.7, 23.8) plus `iteration_relative` examples
 * (task 23.6). Validates R23.2, R23.5, R23.6, R23.7, R30.10. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { selectBaselineIterations } from '@/lib/diagnostics/core/thresholdBaseline';
import {
  resolveThresholds,
  type BaselineSnapshotInput,
  type ThresholdContext,
} from '@/lib/diagnostics/core/thresholdResolver';
import { nearestRankPercentile } from '@/lib/diagnostics/core/percentile';
import type { IterationSummary, TeamConfiguration } from '@/lib/diagnostics/core/types';

const DAY = 86_400_000;
const T0 = Date.UTC(2025, 0, 6); // a Monday

const iso = (ms: number): string => new Date(ms).toISOString();

function iteration(id: string, startDay: number, endDay: number, state: IterationSummary['state'] = 'closed'): IterationSummary {
  return { id, name: id, state, startTime: iso(T0 + startDay * DAY), endTime: iso(T0 + endDay * DAY), scopeId: 'scope' };
}

function makeConfig(overrides: Partial<TeamConfiguration['thresholds']>, minSample: number, extra: Partial<TeamConfiguration> = {}): TeamConfiguration {
  return {
    schema: 1,
    scopeId: 'scope',
    iterationFieldId: null,
    blockingFieldId: null,
    statuses: {},
    sets: { not_started: [], active: [], testing: [], blocked: [], terminal: [], cancelled: [] },
    stageRanks: { not_started: 0, active: 10, testing: 20, blocked: 10, terminal: 30 },
    backwardOverrides: [],
    timezone: 'UTC',
    holidays: [],
    workingWeekdays: [1, 2, 3, 4, 5, 6, 7],
    thresholds: overrides,
    blockingMergeToleranceMinutes: 0,
    minSampleSize: 5,
    minCompleteness: 0.9,
    percentileMinSampleSize: minSample,
    asOfOffsetMinutes: 0,
    scopeOverloadEnabled: false,
    ...extra,
  };
}

/** One baseline Snapshot whose items each have one completed active visit of the given lengths (days). */
function baselineWith(iterationId: string, lengths: number[]): BaselineSnapshotInput {
  const events = lengths.flatMap((len, k) => [
    {
      workItemId: `${iterationId}-item-${k}`,
      type: 'status_change' as const,
      at: { utcMs: T0 + 1 * DAY, sourceOffset: '+00:00' },
      position: 0,
      fromStage: 'not_started' as const,
      toStage: 'active' as const,
    },
    {
      workItemId: `${iterationId}-item-${k}`,
      type: 'status_change' as const,
      at: { utcMs: T0 + (1 + len) * DAY, sourceOffset: '+00:00' },
      position: 1,
      fromStage: 'active' as const,
      toStage: 'testing' as const,
    },
  ]);
  return {
    iterationId,
    snapshotId: `snap-${iterationId}`,
    events,
    fullHistoryItemIds: lengths.map((_, k) => `${iterationId}-item-${k}`),
  };
}

// ---------------------------------------------------------------------------
// Property 63
// ---------------------------------------------------------------------------

const candidatesArb = fc.uniqueArray(fc.integer({ min: 0, max: 200 }), { minLength: 0, maxLength: 14 }).chain((ends) =>
  fc
    .tuple(
      fc.array(fc.constantFrom<IterationSummary['state']>('closed', 'active', 'future', 'closed', 'closed'), {
        minLength: ends.length,
        maxLength: ends.length,
      }),
      fc.array(fc.boolean(), { minLength: ends.length, maxLength: ends.length }),
    )
    .map(([states, published]) => ({
      iterations: ends.map((end, i) => iteration(`it-${i}`, end - 5, end, states[i])),
      published: new Set(ends.flatMap((_, i) => (published[i] ? [`it-${i}`] : []))),
    })),
);

// Feature: jira-evidence-engine, Property 63: Baseline Iteration selection
describe('Property 63: Baseline Iteration selection', () => {
  it('uses only closed earlier Iterations from the newest N, skipping unpublished ones without replacement', () => {
    fc.assert(
      fc.property(candidatesArb, fc.integer({ min: 1, max: 26 }), fc.integer({ min: 0, max: 210 }), ({ iterations, published }, n, selectedStartDay) => {
        const selected = iteration('selected', selectedStartDay, selectedStartDay + 10, 'active');
        const { qualifying, used } = selectBaselineIterations(selected, [...iterations, selected], n, published);
        const selectedStart = T0 + selectedStartDay * DAY;

        // Oracle: closed, ended at or before the selected start, newest first, first N.
        const eligible = iterations
          .filter((it) => it.state === 'closed' && Date.parse(it.endTime as string) <= selectedStart)
          .sort((a, b) => Date.parse(b.endTime as string) - Date.parse(a.endTime as string));
        const expectedQualifying = eligible.slice(0, n).map((it) => it.id);

        expect(qualifying.map((it) => it.id)).toEqual(expectedQualifying);
        expect(used.map((it) => it.id)).toEqual(expectedQualifying.filter((id) => published.has(id)));
        expect(used.map((it) => it.id)).not.toContain('selected');
        expect(used.length).toBeLessThanOrEqual(n);
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 64
// ---------------------------------------------------------------------------

const lengthsArb = fc.array(fc.integer({ min: 1, max: 15 }), { minLength: 0, maxLength: 12 });

// Feature: jira-evidence-engine, Property 64: Percentile fallback
describe('Property 64: Percentile fallback', () => {
  it('applies the fixed value with a reason and counts when samples are below the minimum; otherwise the nearest-rank value', () => {
    fc.assert(
      fc.property(
        fc.array(lengthsArb, { minLength: 0, maxLength: 4 }),
        fc.integer({ min: 5, max: 30 }),
        fc.integer({ min: 50, max: 99 }),
        fc.integer({ min: 1, max: 26 }),
        (perIteration, minimum, percentile, count) => {
          const iterations = perIteration.map((_, i) => iteration(`it-${i}`, i * 14, i * 14 + 10));
          const selected = iteration('selected', 100, 110, 'active');
          const baselines = perIteration.map((lengths, i) => baselineWith(`it-${i}`, lengths));
          const config = makeConfig(
            { AGEING_WIP: { source: 'team_percentile', fixed: 4, unit: 'working_days', percentile, iterations: count } },
            minimum,
          );
          const context: ThresholdContext = { iteration: selected, candidateIterations: iterations, baselines };

          const [resolved] = resolveThresholds(config, context);
          const newest = [...iterations].sort((a, b) => Date.parse(b.endTime as string) - Date.parse(a.endTime as string)).slice(0, count);
          const usedIds = newest.map((it) => it.id);
          const samples = perIteration.flatMap((lengths, i) => (usedIds.includes(`it-${i}`) ? lengths : []));

          expect(resolved?.configuredSource).toBe('team_percentile');
          expect(resolved?.params.minSampleSize).toBe(minimum);
          if (usedIds.length === 0) {
            expect(resolved).toMatchObject({ value: 4, source: 'fixed', fallbackReason: 'no_qualifying_iterations', sampleSize: 0 });
          } else if (samples.length < minimum) {
            expect(resolved).toMatchObject({
              value: 4,
              source: 'fixed',
              fallbackReason: 'insufficient_samples',
              sampleSize: samples.length,
            });
          } else {
            expect(resolved?.source).toBe('team_percentile');
            expect(resolved?.fallbackReason).toBeUndefined();
            expect(resolved?.sampleSize).toBe(samples.length);
            expect(resolved?.value).toBe(nearestRankPercentile(samples, percentile));
            expect(resolved?.iterationIds).toEqual(usedIds);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// iteration_relative and non-applicable sources (examples)
// ---------------------------------------------------------------------------

describe('iteration_relative and source applicability', () => {
  it('multiplies the fraction by the Working_Days of the Iteration, rounded to 2 decimals', () => {
    // Monday 6 Jan to Monday 20 Jan: 10 Working_Days with a Mon-Fri week.
    const config = makeConfig(
      { AGEING_WIP: { source: 'iteration_relative', fixed: 3, unit: 'working_days', fraction: 0.35 } },
      20,
      { workingWeekdays: [1, 2, 3, 4, 5] },
    );
    const selected = iteration('selected', 0, 14, 'active');
    const [resolved] = resolveThresholds(config, { iteration: selected, candidateIterations: [], baselines: [] });
    expect(resolved).toMatchObject({ value: 3.5, source: 'iteration_relative', configuredSource: 'iteration_relative' });
    expect(resolved?.fallbackReason).toBeUndefined();
  });

  it('rounds to 2 decimal places', () => {
    const config = makeConfig(
      { TESTING_WAIT: { source: 'iteration_relative', fixed: 2, unit: 'working_days', fraction: 0.333 } },
      20,
      { workingWeekdays: [1, 2, 3, 4, 5] },
    );
    const [resolved] = resolveThresholds(config, {
      iteration: iteration('selected', 0, 14, 'active'),
      candidateIterations: [],
      baselines: [],
    });
    expect(resolved?.value).toBe(3.33);
  });

  it('falls back to fixed when the fraction or Iteration dates are missing', () => {
    const config = makeConfig({ AGEING_WIP: { source: 'iteration_relative', fixed: 3, unit: 'working_days' } }, 20);
    const [noFraction] = resolveThresholds(config, { iteration: iteration('s', 0, 14), candidateIterations: [], baselines: [] });
    expect(noFraction).toMatchObject({ value: 3, source: 'fixed', fallbackReason: 'iteration_relative_unavailable' });

    const withFraction = makeConfig({ AGEING_WIP: { source: 'iteration_relative', fixed: 3, unit: 'working_days', fraction: 0.5 } }, 20);
    const [noDates] = resolveThresholds(withFraction, {
      iteration: { id: 's' },
      candidateIterations: [],
      baselines: [],
    });
    expect(noDates).toMatchObject({ value: 3, source: 'fixed', fallbackReason: 'iteration_relative_unavailable' });
  });

  it('keeps fixed rules untouched and rejects advanced sources on non Stage-age rules', () => {
    const config = makeConfig(
      {
        STALE_FLOW: { source: 'team_percentile', fixed: 5, unit: 'working_days', percentile: 85, iterations: 6 },
        REWORK: { source: 'fixed', fixed: 0, unit: 'incidents' },
      },
      20,
    );
    const resolved = resolveThresholds(config, { iteration: iteration('s', 0, 14), candidateIterations: [], baselines: [] });
    expect(resolved[0]).toMatchObject({ value: 5, source: 'fixed', fallbackReason: 'source_not_applicable' });
    expect(resolved[1]).toMatchObject({ value: 0, source: 'fixed' });
    expect(resolved[1]?.fallbackReason).toBeUndefined();
  });

  it('is deterministic for the same configuration and context', () => {
    const config = makeConfig(
      { AGEING_WIP: { source: 'team_percentile', fixed: 4, unit: 'working_days', percentile: 85, iterations: 3 } },
      5,
    );
    const context: ThresholdContext = {
      iteration: iteration('selected', 100, 110, 'active'),
      candidateIterations: [iteration('a', 0, 10), iteration('b', 14, 24)],
      baselines: [baselineWith('a', [1, 2, 3]), baselineWith('b', [4, 5, 6])],
    };
    expect(resolveThresholds(config, context)).toEqual(resolveThresholds(config, structuredClone(context)));
    expect(resolveThresholds(config, context)[0]).toMatchObject({ value: 6, source: 'team_percentile', sampleSize: 6 });
  });
});
