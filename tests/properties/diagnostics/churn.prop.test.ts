/**
 * Churn property test for `core/calculator/churn.ts`.
 *
 *  - Property FX-P4: churn bounds and removed items never Done (R4.2, R4.4)
 *
 * Statement: `scope_added_share` and `scope_removed_share` lie in [0, 1] with the
 * numerator at most the denominator; added and removed counts equal an
 * independent reference over the raw membership operations; and a Work_Item
 * removed from the Iteration before the As_Of_Time is never a Done_Item.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { computeChurnMeasures, computeItemChurn } from '@/lib/diagnostics/core/calculator/churn';
import { computeItemOutcome } from '@/lib/diagnostics/core/calculator/outcomes';
import { MEASURE_IDS_V2, measureInvariantViolations } from '@/lib/diagnostics/core/measures';
import { flowScenarioArb } from './flowArbitraries';
import { SETS, effectiveOps, makeFlowItem, memberAtReference, type FlowItemSpec } from './flowFixtures';

const THRESHOLDS = { minSampleSize: 1, minCompleteness: 0 };

/** Independent reference: added after start, removed before As_Of, ever a member. */
function reference(spec: FlowItemSpec, start: number, asOf: number) {
  const ops = effectiveOps(spec);
  const addedLater = ops.some((o) => o.kind === 'add' && o.at > start && o.at <= asOf);
  const atStart = memberAtReference(spec, start);
  const everMember = atStart || addedLater;
  return {
    everMember,
    added: everMember && !atStart && addedLater,
    removed: everMember && !memberAtReference(spec, asOf),
  };
}

describe('Property FX-P4: churn bounds and removed items never Done', () => {
  it('shares stay in [0, 1], counts match the reference, removed items are never Done', () => {
    fc.assert(
      fc.property(flowScenarioArb(), ({ specs, iterationStart, asOf }) => {
        const window = { iterationStart, asOf };
        const rows = specs.map((spec) => {
          const flow = makeFlowItem(spec, window);
          return { spec, flow, churn: computeItemChurn(flow.membership) };
        });

        let added = 0;
        let removed = 0;
        let everMembers = 0;
        let unknownItems = 0;
        for (const { spec, flow, churn } of rows) {
          if (spec.historyState === 'partial') {
            expect(churn.addedAfterStart.known).toBe(false);
            expect(churn.removedBeforeAsOf.known).toBe(false);
            unknownItems += 1;
            continue;
          }
          const ref = reference(spec, iterationStart, asOf);
          expect(churn.addedAfterStart).toEqual({ known: true, value: ref.added });
          expect(churn.removedBeforeAsOf).toEqual({ known: true, value: ref.removed });
          if (ref.everMember) everMembers += 1;
          if (ref.added) added += 1;
          if (ref.removed) removed += 1;

          // Removed items are never Done (R4.4 with R3.1).
          if (ref.removed) {
            const outcome = computeItemOutcome({ ...flow, sets: SETS, iterationStart, asOf });
            expect(outcome.done).toEqual({ known: true, value: false });
          }
        }

        const measures = computeChurnMeasures(
          rows.map((r) => ({ sourceId: r.spec.id, churn: r.churn })),
          THRESHOLDS,
        );
        expect(measures).toHaveLength(4);
        for (const m of measures) expect(measureInvariantViolations(m)).toEqual([]);

        const byId = new Map(measures.map((m) => [m.id, m]));
        const addedCount = byId.get(MEASURE_IDS_V2.scopeAddedCount);
        const removedCount = byId.get(MEASURE_IDS_V2.scopeRemovedCount);
        const addedShare = byId.get(MEASURE_IDS_V2.scopeAddedShare);
        const removedShare = byId.get(MEASURE_IDS_V2.scopeRemovedShare);
        expect(addedCount?.excludedUnknown).toBe(unknownItems);

        if (specs.length - unknownItems > 0) {
          expect(addedCount?.value).toEqual({ known: true, value: added });
          expect(removedCount?.value).toEqual({ known: true, value: removed });
        }
        for (const share of [addedShare, removedShare]) {
          if (share?.value.known && typeof share.value.value === 'number') {
            expect(share.value.value).toBeGreaterThanOrEqual(0);
            expect(share.value.value).toBeLessThanOrEqual(1);
            expect(share.denominator).toEqual({ known: true, value: everMembers });
          }
        }
        if (addedShare?.numerator.known) expect(addedShare.numerator.value).toBe(added);
        if (removedShare?.numerator.known) expect(removedShare.numerator.value).toBe(removed);
      }),
      { numRuns: 200 },
    );
  });
});
