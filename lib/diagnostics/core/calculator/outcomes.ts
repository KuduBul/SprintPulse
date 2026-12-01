/**
 * Outcomes: Done, Cancelled and commitment completion (flow-experiment-support
 * R3) — `core/calculator/outcomes.ts`.
 *
 * Per Item_Population member, three tri-state flags:
 *
 *  - Committed_Item: Iteration membership was open at the Iteration start
 *    instant (start inclusive, as in `membership.ts`);
 *  - Done_Item: its status at the As_Of_Time is a terminal status that is not in
 *    the cancelled set, it is still an Iteration_Member at the As_Of_Time, and
 *    it last entered that terminal state after the Iteration start;
 *  - Cancelled_Item: its status at the As_Of_Time is in the cancelled set and it
 *    last entered the cancelled set after the Iteration start.
 *
 * A Work_Item that was already terminal at the start and did not enter a
 * terminal status again is neither (R3.1). Done and Cancelled never overlap, so
 * `done + cancelled + neither` is the population size (R3.6).
 *
 * "Last entry" is the latest move from a status outside the group into a status
 * inside it. A move between two Done statuses (for example Done to Closed) is not
 * a new entry. A Work_Item created directly in a terminal status entered it at
 * its creation instant.
 *
 * Deviation from the glossary wording: Cancelled_Item here also requires the
 * Work_Item to still be in the cancelled set at the As_Of_Time. A cancelled item
 * that was reopened and finished is a Done_Item only, which keeps the partition
 * of R3.6 exact.
 *
 * Unknown (R3.3): without Full_History or without iteration membership history
 * every flag is `unknown`, never false.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const outcome = computeItemOutcome({ ...flowItem, sets, iterationStart, asOf });
 *   outcome.done;     // { known: true, value: true }
 *   outcome.doneAt;   // instant it last entered Done, or null
 */
import {
  type ConfidenceThresholds,
  type MeasureItem,
  MEASURE_IDS_V2,
  buildMeasure,
} from '../measures';
import {
  type FlowItemInput,
  type StatusSets,
  buildStatusTimeline,
  isDoneStatus,
  isMemberAt,
} from '../statusTimeline';
import type { Measure, QualityState, Tri } from '../types';
import { known, unknown } from '../types';

/** Input for one Work_Item's outcome. Instants are UTC epoch milliseconds. */
export interface OutcomeInput extends FlowItemInput {
  sets: StatusSets;
  iterationStart: number;
  asOf: number;
}

export interface ItemOutcome {
  committed: Tri<boolean>;
  done: Tri<boolean>;
  cancelled: Tri<boolean>;
  /** Instant the item last entered its Done status; `null` unless `done` is known true. */
  doneAt: number | null;
}

/** Last entry instant into a group of statuses at or before `asOf`, or null when not in it. */
function lastEntryInto(
  timeline: { initialStatus: string; changes: { at: number; to: string }[] },
  inGroup: (statusId: string) => boolean,
  createdAt: number,
  asOf: number,
): number | null {
  // An item created after the As_Of_Time did not exist yet, so it has no entry.
  let entry: number | null = inGroup(timeline.initialStatus) && createdAt <= asOf ? createdAt : null;
  for (const change of timeline.changes) {
    if (change.at > asOf) break;
    if (inGroup(change.to)) {
      if (entry === null) entry = change.at;
    } else {
      entry = null;
    }
  }
  return entry;
}

/** Computes Committed, Done and Cancelled for one Work_Item (R3.1, R3.2, R3.3). */
export function computeItemOutcome(input: OutcomeInput): ItemOutcome {
  const { item, events, historyState, membership, sets, iterationStart, asOf } = input;

  const timeline = buildStatusTimeline(item, events, historyState);
  if (!timeline.known) {
    return {
      committed: timeline,
      done: timeline,
      cancelled: timeline,
      doneAt: null,
    };
  }
  if (!membership.isMember.known || !membership.intervals.known) {
    const reason = unknown<boolean>('ITERATION_HISTORY');
    return { committed: reason, done: reason, cancelled: reason, doneAt: null };
  }

  const atStart = isMemberAt(membership, iterationStart);
  const atAsOf = isMemberAt(membership, asOf);
  const committed = atStart.known && atStart.value && membership.isMember.value;
  const memberAtAsOf = atAsOf.known && atAsOf.value && membership.isMember.value;

  const createdAt = item.createdAt.utcMs;
  const doneEntry = lastEntryInto(timeline.value, (s) => isDoneStatus(s, sets), createdAt, asOf);
  const cancelEntry = lastEntryInto(timeline.value, (s) => sets.cancelled.includes(s), createdAt, asOf);

  const done = memberAtAsOf && doneEntry !== null && doneEntry > iterationStart;
  const cancelled = cancelEntry !== null && cancelEntry > iterationStart;

  return {
    committed: known(committed),
    done: known(done),
    cancelled: known(cancelled),
    doneAt: done ? doneEntry : null,
  };
}

// ---------------------------------------------------------------------------
// Measures (R3.1, R3.2, R3.5)
// ---------------------------------------------------------------------------

/** One Item_Population member's outcome with the fields the Measures read. */
export interface OutcomeMeasureItem {
  sourceId: string;
  /** Type name; empty for a missing type. */
  type: string;
  outcome: ItemOutcome;
  qualityState?: QualityState;
}

/** Breakdown key for a Work_Item with no type name. */
export const NO_TYPE_KEY = '(no type)';

const flagToNumber = (flag: Tri<boolean>): Tri<number> =>
  flag.known ? known(flag.value ? 1 : 0) : flag;

/**
 * Computes `committed_count`, `done_count` (with a breakdown by type name),
 * `cancelled_count` and `commitment_completion_rate` over the Item_Population
 * (R3.1, R3.2, R3.5). Items with an unknown outcome are counted in
 * `excludedUnknown` (R3.3, R22.2).
 *
 * `commitment_completion_rate` has the Committed_Items as its sample population:
 * a Committed_Item that was removed or cancelled is in the denominator and not
 * in the numerator (R3.2). An item whose Committed state is unknown stays in the
 * sample population as unknown.
 */
export function computeOutcomeMeasures(
  items: readonly OutcomeMeasureItem[],
  thresholds: ConfidenceThresholds,
): Measure[] {
  const project = (pick: (o: ItemOutcome) => Tri<boolean>, withKey = false): MeasureItem[] =>
    items.map((i) => ({
      value: flagToNumber(pick(i.outcome)),
      qualityState: i.qualityState ?? 'complete',
      ...(withKey ? { key: i.type.trim().length === 0 ? NO_TYPE_KEY : i.type } : {}),
    }));

  const committedCount = buildMeasure({
    id: MEASURE_IDS_V2.committedCount,
    kind: 'count',
    unit: 'Work_Items',
    population: project((o) => o.committed),
    thresholds,
  });
  const doneCount = buildMeasure({
    id: MEASURE_IDS_V2.doneCount,
    kind: 'count',
    unit: 'Work_Items',
    population: project((o) => o.done, true),
    thresholds,
    breakdown: true,
  });
  const cancelledCount = buildMeasure({
    id: MEASURE_IDS_V2.cancelledCount,
    kind: 'count',
    unit: 'Work_Items',
    population: project((o) => o.cancelled),
    thresholds,
  });

  // Sample population: the Committed_Items (R3.2). A known `false` is not a
  // Committed_Item and leaves the population; an unknown one stays as unknown.
  const committedItems = items.filter((i) => !i.outcome.committed.known || i.outcome.committed.value);
  const completionRate = buildMeasure({
    id: MEASURE_IDS_V2.commitmentCompletionRate,
    kind: 'proportion',
    unit: 'ratio (0 to 1)',
    population: committedItems.map((i) => {
      const committed = i.outcome.committed;
      return {
        value: committed.known ? flagToNumber(i.outcome.done) : unknown<number>(committed.reason),
        qualityState: i.qualityState ?? 'complete',
      };
    }),
    thresholds,
    isNumerator: (v) => v === 1,
  });

  return [committedCount, doneCount, cancelledCount, completionRate];
}
