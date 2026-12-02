/**
 * Properties 62, 65, 66, 67 (task 23.2–23.5): nearest-rank percentile and the
 * completed-visit samples behind `team_percentile`. Validates R23.3, R23.4,
 * R23.11, R23.12, R23.13. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  collectStageVisitSamples,
  nearestRankPercentile,
  type StageVisitEvent,
} from '@/lib/diagnostics/core/percentile';
import type { Stage } from '@/lib/diagnostics/core/types';

const DAY = 86_400_000;
const CALENDAR = { tz: 'UTC', workingWeekdays: [1, 2, 3, 4, 5, 6, 7] as const, holidays: [] as string[] };

const samplesArb = fc.array(fc.integer({ min: 0, max: 4000 }).map((n) => n / 100), {
  minLength: 1,
  maxLength: 60,
});
const percentileArb = fc.integer({ min: 1, max: 100 });

// Feature: jira-evidence-engine, Property 65: Percentile lies within the sample range
describe('Property 65: Percentile lies within the sample range', () => {
  it('is an element of the sample, between its minimum and maximum, at the nearest rank', () => {
    fc.assert(
      fc.property(samplesArb, percentileArb, (samples, p) => {
        const value = nearestRankPercentile(samples, p);
        expect(value).not.toBeNull();
        const sorted = [...samples].sort((a, b) => a - b);
        expect(value as number).toBeGreaterThanOrEqual(sorted[0]!);
        expect(value as number).toBeLessThanOrEqual(sorted[sorted.length - 1]!);
        expect(samples).toContain(value);
        expect(value).toBe(sorted[Math.ceil((p / 100) * sorted.length) - 1]);
      }),
      { numRuns: 200 },
    );
  });

  it('is null for an empty sample', () => {
    expect(nearestRankPercentile([], 85)).toBeNull();
  });
});

// Feature: jira-evidence-engine, Property 66: Percentile is order-independent
describe('Property 66: Percentile is order-independent', () => {
  it('gives the same value for any permutation of the samples', () => {
    fc.assert(
      fc.property(
        samplesArb.chain((s) => fc.tuple(fc.constant(s), fc.shuffledSubarray(s, { minLength: s.length, maxLength: s.length }))),
        percentileArb,
        ([samples, shuffled], p) => {
          expect(nearestRankPercentile(shuffled, p)).toBe(nearestRankPercentile(samples, p));
        },
      ),
      { numRuns: 100 },
    );
  });
});

// Feature: jira-evidence-engine, Property 67: Percentile is monotone
describe('Property 67: Percentile is monotone', () => {
  it('never decreases when one sample value increases', () => {
    fc.assert(
      fc.property(
        samplesArb,
        percentileArb,
        fc.nat(),
        fc.integer({ min: 0, max: 3000 }),
        (samples, p, indexSeed, bump) => {
          const index = indexSeed % samples.length;
          const raised = samples.map((v, i) => (i === index ? v + bump / 100 : v));
          expect(nearestRankPercentile(raised, p) as number).toBeGreaterThanOrEqual(
            nearestRankPercentile(samples, p) as number,
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it('never decreases as P increases', () => {
    fc.assert(
      fc.property(samplesArb, percentileArb, percentileArb, (samples, a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(nearestRankPercentile(samples, hi) as number).toBeGreaterThanOrEqual(
          nearestRankPercentile(samples, lo) as number,
        );
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 62
// ---------------------------------------------------------------------------

const STAGES: Stage[] = ['not_started', 'active', 'testing', 'blocked', 'terminal'];

/** Events for one item that walks `path`, one day per step (path[0] is the initial placement). */
function eventsFor(itemId: string, path: Stage[]): StageVisitEvent[] {
  const out: StageVisitEvent[] = [];
  for (let i = 1; i < path.length; i += 1) {
    out.push({
      workItemId: itemId,
      type: 'status_change',
      at: { utcMs: Date.UTC(2025, 0, 1) + i * DAY, sourceOffset: '+00:00' },
      position: i,
      fromStage: path[i - 1]!,
      toStage: path[i]!,
    });
  }
  return out;
}

/** Independent oracle: lengths (days) of runs of `stage` that were entered and left. */
function expectedVisitLengths(path: Stage[], stage: Stage): number[] {
  const lengths: number[] = [];
  let i = 0;
  while (i < path.length) {
    if (path[i] !== stage) {
      i += 1;
      continue;
    }
    let j = i;
    while (j + 1 < path.length && path[j + 1] === stage) j += 1;
    const entered = i > 0;
    const left = j + 1 < path.length;
    if (entered && left) lengths.push(j + 1 - i);
    i = j + 1;
  }
  return lengths;
}

const pathArb = fc.array(fc.constantFrom(...STAGES), { minLength: 1, maxLength: 14 });

// Feature: jira-evidence-engine, Property 62: Percentile samples are completed visits
describe('Property 62: Percentile samples are completed visits', () => {
  it('counts one sample per completed visit, excluding open visits and initial placements', () => {
    fc.assert(
      fc.property(fc.array(pathArb, { minLength: 1, maxLength: 6 }), fc.constantFrom<Stage>('active', 'testing'), (paths, stage) => {
        const events = paths.flatMap((path, k) => eventsFor(`item-${k}`, path));
        const all = new Set(paths.map((_, k) => `item-${k}`));
        const samples = collectStageVisitSamples(events, stage, CALENDAR, all).sort((a, b) => a - b);
        const expected = paths.flatMap((path) => expectedVisitLengths(path, stage)).sort((a, b) => a - b);
        expect(samples).toEqual(expected);
      }),
      { numRuns: 100 },
    );
  });

  it('ignores Work_Items without Full_History and non-status events', () => {
    fc.assert(
      fc.property(fc.array(pathArb, { minLength: 2, maxLength: 6 }), (paths) => {
        const events = paths.flatMap((path, k) => eventsFor(`item-${k}`, path));
        const noise: StageVisitEvent[] = [
          { workItemId: 'item-0', type: 'blocking_change', at: { utcMs: 1, sourceOffset: '+00:00' }, position: 0 },
        ];
        // Only the first item has full history.
        const samples = collectStageVisitSamples([...events, ...noise], 'active', CALENDAR, new Set(['item-0']));
        expect(samples.slice().sort((a, b) => a - b)).toEqual(
          expectedVisitLengths(paths[0]!, 'active').sort((a, b) => a - b),
        );
      }),
      { numRuns: 100 },
    );
  });
});
