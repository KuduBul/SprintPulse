/**
 * Scope churn (flow-experiment-support R4) — `core/calculator/churn.ts`.
 *
 * Reads the mid-Iteration markers `reconstructMembership` already derives
 * (Base Requirement 8, criteria 5 and 6) and turns them into per-item flags and
 * four Measures:
 *
 *  - `scope_added_count` / `scope_removed_count` (count);
 *  - `scope_added_share` / `scope_removed_share` (proportion), with the
 *    Item_Population members that were Iteration_Members at any instant up to the
 *    As_Of_Time as the sample population (R4.2).
 *
 * Cancelled_Items are not removals: only a removal from the Iteration counts in
 * `scope_removed_count` (R4.4). A Work_Item without Full_History or without
 * iteration membership history is `unknown` (R4.3), never zero.
 *
 * The per-item flags and instants are returned so the Snapshot can store them
 * in the item results (R4.3).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const churn = computeItemChurn(membership);
 *   churn.addedAt;     // instant it was added after the start, or null
 */
import { type ConfidenceThresholds, MEASURE_IDS_V2, buildMeasure } from '../measures';
import type { MembershipResult } from '../membership';
import type { Measure, QualityState, Tri, UnknownReason } from '../types';
import { known, unknown } from '../types';

export interface ItemChurn {
  /** Added after the Iteration start and at or before the As_Of_Time (R4.1). */
  addedAfterStart: Tri<boolean>;
  /** Removed from the Iteration before the As_Of_Time (R4.1). */
  removedBeforeAsOf: Tri<boolean>;
  /** Addition instant (UTC ms) when `addedAfterStart` is true, else null. */
  addedAt: number | null;
  /** Removal instant (UTC ms) when `removedBeforeAsOf` is true, else null. */
  removedAt: number | null;
  /** Iteration_Member at any instant up to the As_Of_Time (the share denominator, R4.2). */
  wasMember: Tri<boolean>;
}

function allUnknown(reason: UnknownReason): ItemChurn {
  const flagUnknown = unknown<boolean>(reason);
  return {
    addedAfterStart: flagUnknown,
    removedBeforeAsOf: flagUnknown,
    addedAt: null,
    removedAt: null,
    wasMember: flagUnknown,
  };
}

/** Per-item churn flags from the reconstructed membership (R4.1, R4.3). */
export function computeItemChurn(membership: MembershipResult): ItemChurn {
  const { isMember, addedAfterStart, removedBeforeAsOf } = membership;
  // Membership history is insufficient: every field carries the same reason (R8.7).
  if (!isMember.known) return allUnknown(isMember.reason);
  if (!addedAfterStart.known) return allUnknown(addedAfterStart.reason);
  if (!removedBeforeAsOf.known) return allUnknown(removedBeforeAsOf.reason);
  return {
    addedAfterStart: known(addedAfterStart.value !== null),
    removedBeforeAsOf: known(removedBeforeAsOf.value !== null),
    addedAt: addedAfterStart.value,
    removedAt: removedBeforeAsOf.value,
    wasMember: known(isMember.value),
  };
}

/** One Item_Population member's churn with its Quality_State. */
export interface ChurnMeasureItem {
  sourceId: string;
  churn: ItemChurn;
  qualityState?: QualityState;
}

const flag = (value: Tri<boolean>): Tri<number> =>
  value.known ? known(value.value ? 1 : 0) : value;

/**
 * Computes the four churn Measures over the Item_Population (R4.1, R4.2).
 * Members that were never Iteration_Members up to the As_Of_Time are left out of
 * the share Measures' sample population.
 */
export function computeChurnMeasures(
  items: readonly ChurnMeasureItem[],
  thresholds: ConfidenceThresholds,
): Measure[] {
  const countPop = (pick: (c: ItemChurn) => Tri<boolean>) =>
    items.map((i) => ({ value: flag(pick(i.churn)), qualityState: i.qualityState ?? 'complete' }));
  const sharePop = (pick: (c: ItemChurn) => Tri<boolean>) =>
    items
      .filter((i) => !i.churn.wasMember.known || i.churn.wasMember.value)
      .map((i) => ({ value: flag(pick(i.churn)), qualityState: i.qualityState ?? 'complete' }));

  const ratioUnit = 'ratio (0 to 1)';
  return [
    buildMeasure({
      id: MEASURE_IDS_V2.scopeAddedCount,
      kind: 'count',
      unit: 'Work_Items',
      population: countPop((c) => c.addedAfterStart),
      thresholds,
    }),
    buildMeasure({
      id: MEASURE_IDS_V2.scopeRemovedCount,
      kind: 'count',
      unit: 'Work_Items',
      population: countPop((c) => c.removedBeforeAsOf),
      thresholds,
    }),
    buildMeasure({
      id: MEASURE_IDS_V2.scopeAddedShare,
      kind: 'proportion',
      unit: ratioUnit,
      population: sharePop((c) => c.addedAfterStart),
      thresholds,
      isNumerator: (v) => v === 1,
    }),
    buildMeasure({
      id: MEASURE_IDS_V2.scopeRemovedShare,
      kind: 'proportion',
      unit: ratioUnit,
      population: sharePop((c) => c.removedBeforeAsOf),
      thresholds,
      isNumerator: (v) => v === 1,
    }),
  ];
}
