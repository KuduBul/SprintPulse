/**
 * Status timeline helpers shared by the flow-experiment calculators
 * (outcomes, WIP, flow times) — `core/statusTimeline.ts`.
 *
 * One Work_Item's status history is turned into an ordered list of changes so
 * the status at any instant can be read without replaying events again. The
 * initial status follows the same rule as `reconstructAsOf` (the `from` side of
 * the first status change, else the current status), so a replay to the latest
 * event reproduces the current status.
 *
 * Tri-state (R9.8): a Work_Item without Full_History has no timeline, never a
 * guessed one. Callers record such an item as `unknown`, not 0 or false.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const tl = buildStatusTimeline(item, events, 'full');
 *   tl.known && statusAt(tl.value, 5_000);   // status ID at that instant
 */
import type { MembershipResult } from './membership';
import type {
  FlowEvent,
  HistoryState,
  TeamConfiguration,
  Tri,
  WorkItem,
} from './types';
import { known, unknown } from './types';

/** One status change, instants in UTC epoch milliseconds. */
export interface StatusChangePoint {
  at: number;
  from: string | null;
  to: string;
}

export interface StatusTimeline {
  /** Status from creation until the first change. */
  initialStatus: string;
  /** Ascending by `at`; ties keep input order. */
  changes: StatusChangePoint[];
}

/** The per-item inputs every flow-experiment calculator reads. */
export interface FlowItemInput {
  item: WorkItem;
  /** This Work_Item's Flow_Events only. */
  events: FlowEvent[];
  historyState: HistoryState;
  /** Iteration membership from `reconstructAsOf` / `reconstructMembership`. */
  membership: MembershipResult;
}

/** The status sets the calculators read. */
export type StatusSets = TeamConfiguration['sets'];

/**
 * Builds the status timeline of one Work_Item. `unknown('PARTIAL_HISTORY')`
 * unless the history is full (R9.8).
 */
export function buildStatusTimeline(
  item: Pick<WorkItem, 'currentStatusId'>,
  events: readonly FlowEvent[],
  historyState: HistoryState,
): Tri<StatusTimeline> {
  if (historyState !== 'full') return unknown('PARTIAL_HISTORY');
  const changes = events
    .map((e, index) => ({ e, index }))
    .filter(({ e }) => e.type === 'status_change' && e.to !== null)
    .sort((a, b) => a.e.at.utcMs - b.e.at.utcMs || a.index - b.index)
    .map(({ e }): StatusChangePoint => ({ at: e.at.utcMs, from: e.from, to: e.to as string }));
  const initialStatus = changes[0]?.from ?? item.currentStatusId;
  return known({ initialStatus, changes });
}

/** Status at `instant`: every change at or before the instant is applied (R9.4). */
export function statusAt(timeline: StatusTimeline, instant: number): string {
  let status = timeline.initialStatus;
  for (const change of timeline.changes) {
    if (change.at > instant) break;
    status = change.to;
  }
  return status;
}

/** True when the status is in the terminal or cancelled set (terminal Stage). */
export function isTerminalStatus(statusId: string, sets: StatusSets): boolean {
  return sets.terminal.includes(statusId) || sets.cancelled.includes(statusId);
}

/** True for a terminal status that is not cancelled: the status of a Done_Item. */
export function isDoneStatus(statusId: string, sets: StatusSets): boolean {
  return sets.terminal.includes(statusId) && !sets.cancelled.includes(statusId);
}

/**
 * True when an Iteration membership interval is open at `instant`. `unknown`
 * when membership history is insufficient (R8.7).
 */
export function isMemberAt(membership: MembershipResult, instant: number): Tri<boolean> {
  if (!membership.intervals.known) return unknown('ITERATION_HISTORY');
  return known(
    membership.intervals.value.some(
      (iv) => iv.start <= instant && (iv.end === null || iv.end > instant),
    ),
  );
}
