/**
 * Readiness at commitment (flow-experiment-support R10) — `core/readiness.ts`.
 *
 * `ready_at_commitment_rate` is the share of Committed_Items that were ready at
 * the Iteration start by the configured statuses. Per Committed_Item, from its
 * status at the Iteration start instant:
 *
 *  - in `readyStatusIds`: counts in the numerator;
 *  - in `notReadyStatusIds`: counts in the denominator only;
 *  - otherwise, when its Stage at that instant is active, testing or terminal:
 *    counts in the numerator (work already under way was ready);
 *  - any other status: `unknown`, never guessed.
 *
 * The explicit lists take precedence over the Stage rule. The two lists are
 * disjoint (validated), so no status is in both.
 *
 * When both lists are empty the Measure is
 * `unknown('READINESS_NOT_CONFIGURED')` (R10.3). It is described as a share by
 * the configured statuses, never as compliance with a Definition of Ready (R10.4).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const flag = computeItemReadiness({ ...flowItem, sets, readiness, iterationStart, committed });
 *   // null: not a Committed_Item; known(1): ready; known(0): not ready
 */
import { stageForStatus } from './asOfReconstructor';
import {
  type ConfidenceThresholds,
  MEASURE_IDS_V2,
  buildMeasure,
  unknownMeasure,
} from './measures';
import { type StatusSets, buildStatusTimeline, statusAt } from './statusTimeline';
import type { FlowEvent, HistoryState, Measure, QualityState, TeamConfiguration, Tri, WorkItem } from './types';
import { known, unknown } from './types';

export type ReadinessConfig = NonNullable<TeamConfiguration['readiness']>;

/** True when at least one readiness list has an entry (R10.3). */
export function isReadinessConfigured(readiness: ReadinessConfig | undefined): boolean {
  return (readiness?.readyStatusIds.length ?? 0) + (readiness?.notReadyStatusIds.length ?? 0) > 0;
}

export interface ReadinessInput {
  item: WorkItem;
  events: FlowEvent[];
  historyState: HistoryState;
  sets: StatusSets;
  readiness: ReadinessConfig;
  /** Iteration start, UTC ms. */
  iterationStart: number;
  /** The item's Committed_Item flag. */
  committed: Tri<boolean>;
}

/**
 * Readiness of one member. `null` when it is known not to be a Committed_Item,
 * else `known(1)`, `known(0)` or `unknown`.
 */
export function computeItemReadiness(input: ReadinessInput): Tri<number> | null {
  const { committed } = input;
  if (committed.known && !committed.value) return null;
  if (!committed.known) return unknown(committed.reason);

  const timeline = buildStatusTimeline(input.item, input.events, input.historyState);
  if (!timeline.known) return unknown(timeline.reason);
  const status = statusAt(timeline.value, input.iterationStart);

  if (input.readiness.readyStatusIds.includes(status)) return known(1);
  if (input.readiness.notReadyStatusIds.includes(status)) return known(0);
  const stage = stageForStatus(status, input.sets);
  if (stage === 'active' || stage === 'testing' || stage === 'terminal') return known(1);
  return unknown('UNMAPPED_STATUS');
}

/** One member's readiness flag (`null` = not a Committed_Item). */
export interface ReadinessMeasureItem {
  readiness: Tri<number> | null;
  qualityState?: QualityState;
}

/** Computes `ready_at_commitment_rate` over the Committed_Items (R10.2, R10.3). */
export function computeReadinessMeasure(
  items: readonly ReadinessMeasureItem[],
  readiness: ReadinessConfig | undefined,
  thresholds: ConfidenceThresholds,
): Measure {
  const id = MEASURE_IDS_V2.readyAtCommitmentRate;
  const unit = 'ratio (0 to 1)';
  const sample = items.flatMap((i) =>
    i.readiness === null ? [] : [{ value: i.readiness, qualityState: i.qualityState ?? 'complete' }],
  );
  if (!isReadinessConfigured(readiness)) {
    return unknownMeasure({
      id,
      kind: 'proportion',
      unit,
      reason: 'READINESS_NOT_CONFIGURED',
      samplePopulationSize: sample.length,
    });
  }
  return buildMeasure({
    id,
    kind: 'proportion',
    unit,
    population: sample,
    thresholds,
    isNumerator: (v) => v === 1,
  });
}
