/**
 * Property 89: Previous_Published_Snapshot selection (task 23.10).
 * Validates R27.13, R28.10, R28.11. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  selectPreviousPublishedSnapshot,
  type PublishedSnapshotRef,
} from '@/lib/diagnostics/core/previousSnapshot';

const snapshotsArb = fc
  .uniqueArray(fc.integer({ min: 0, max: 40 }), { minLength: 0, maxLength: 12 })
  .chain((starts) =>
    fc
      .array(fc.integer({ min: 1, max: 4 }), { minLength: starts.length, maxLength: starts.length })
      .map((revisionCounts) =>
        starts.flatMap((start, i) =>
          Array.from({ length: revisionCounts[i]! }, (_, r): PublishedSnapshotRef => ({
            id: `snap-${i}-${r + 1}`,
            iterationId: `it-${i}`,
            iterationStartMs: start * 1000,
            revision: r + 1,
          })),
        ),
      ),
  );

// Feature: jira-evidence-engine, Property 89: Previous_Published_Snapshot selection
describe('Property 89: Previous_Published_Snapshot selection', () => {
  it('selects the highest revision of the Iteration with the latest strictly earlier start', () => {
    fc.assert(
      fc.property(snapshotsArb, fc.integer({ min: 0, max: 45 }), fc.nat(), (published, startSeconds, shuffleSeed) => {
        const startMs = startSeconds * 1000;
        // Input order must not matter.
        const rotated = published.length === 0 ? [] : [...published.slice(shuffleSeed % published.length), ...published.slice(0, shuffleSeed % published.length)];
        const selected = selectPreviousPublishedSnapshot({ iterationId: 'current', iterationStartMs: startMs }, rotated);

        const earlier = published.filter((s) => (s.iterationStartMs as number) < startMs);
        if (earlier.length === 0) {
          expect(selected).toBeNull();
          return;
        }
        const latestStart = Math.max(...earlier.map((s) => s.iterationStartMs as number));
        const sameIteration = earlier.filter((s) => s.iterationStartMs === latestStart);
        const highest = Math.max(...sameIteration.map((s) => s.revision));
        expect(selected?.iterationStartMs).toBe(latestStart);
        expect(selected?.revision).toBe(highest);
      }),
      { numRuns: 100 },
    );
  });

  it('is the same for every revision of an Iteration and never the Iteration itself', () => {
    fc.assert(
      fc.property(snapshotsArb, fc.integer({ min: 0, max: 9 }), (published, pick) => {
        const own = published.filter((s) => s.iterationId === `it-${pick}`);
        if (own.length === 0) return;
        const results = own.map((s) =>
          selectPreviousPublishedSnapshot(
            { iterationId: s.iterationId, iterationStartMs: s.iterationStartMs },
            published,
          ),
        );
        for (const r of results) {
          expect(r?.id).toBe(results[0]?.id);
          expect(r?.iterationId).not.toBe(own[0]!.iterationId);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('selects nothing when the Iteration has no start', () => {
    expect(
      selectPreviousPublishedSnapshot({ iterationId: 'x', iterationStartMs: null }, [
        { id: 'a', iterationId: 'it-a', iterationStartMs: 1000, revision: 1 },
      ]),
    ).toBeNull();
  });
});
