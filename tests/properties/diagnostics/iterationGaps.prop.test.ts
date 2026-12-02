/**
 * Property 87: Iteration gaps (task 21.4). Validates R28.7.
 *
 * A gap is reported between two consecutive published Snapshots iff at least one
 * closed Iteration starts strictly between their Iterations' starts and has no
 * published Snapshot. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { deriveIterationGaps } from '@/lib/diagnostics/core/iterationGaps';

const iterationsArb = fc
  .uniqueArray(fc.integer({ min: 0, max: 60 }), { minLength: 0, maxLength: 25 })
  .chain((starts) =>
    fc
      .array(fc.boolean(), { minLength: starts.length, maxLength: starts.length })
      .map((published) =>
        starts.map((start, i) => ({ id: `it-${i}`, name: `Iteration ${i}`, startMs: start * 1000, published: published[i]! })),
      ),
  );

describe('Property 87: Iteration gaps', () => {
  it('reports a gap before a snapshot iff an unpublished closed iteration starts strictly between it and the previous snapshot', () => {
    fc.assert(
      fc.property(iterationsArb, (iterations) => {
        const snapshots = iterations
          .filter((it) => it.published)
          .map((it) => ({ iterationId: it.id, startMs: it.startMs }));
        const gaps = deriveIterationGaps(snapshots, iterations);
        const reported = new Map(gaps.map((g) => [g.beforeIterationId, g.missing.map((m) => m.id)]));

        const ordered = [...snapshots].sort((a, b) => a.startMs - b.startMs);
        for (let i = 1; i < ordered.length; i += 1) {
          const lo = ordered[i - 1]!.startMs;
          const hi = ordered[i]!.startMs;
          const expected = iterations
            .filter((it) => !it.published && it.startMs > lo && it.startMs < hi)
            .map((it) => it.id)
            .sort();
          const actual = [...(reported.get(ordered[i]!.iterationId) ?? [])].sort();
          expect(actual).toEqual(expected);
        }
        // No gap is ever reported before the first snapshot.
        if (ordered.length > 0) expect(reported.has(ordered[0]!.iterationId)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it('is unaffected by extra revisions of the same iteration and by input order', () => {
    fc.assert(
      fc.property(iterationsArb, fc.integer(), (iterations, seed) => {
        const snapshots = iterations
          .filter((it) => it.published)
          .map((it) => ({ iterationId: it.id, startMs: it.startMs }));
        const base = deriveIterationGaps(snapshots, iterations);
        const shuffled = [...snapshots, ...snapshots].sort((a, b) => ((a.startMs * 31 + seed) % 7) - ((b.startMs * 31 + seed) % 7));
        expect(deriveIterationGaps(shuffled, [...iterations].reverse())).toEqual(base);
      }),
      { numRuns: 100 },
    );
  });
});
