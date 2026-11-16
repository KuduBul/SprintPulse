/**
 * Never-started calculation (R21) — `calculator/neverStarted.ts`.
 *
 * Decides, per Iteration_Member, whether a Work_Item never began work: its
 * status at the evaluation instant is still in the not-started set and nothing
 * in its history from creation up to that instant ever reached an active,
 * testing or terminal Stage. The result is tri-state — `true`, `false` or
 * `unknown` — and is `true`/`false` only for Full_History (R21.3).
 *
 * Rule handling:
 * - R21.2: history other than Full_History → `unknown('PARTIAL_HISTORY')`, with
 *   no fall-back to creation-time derived values. This is enforced by delegating
 *   the status-at-instant to `reconstructAsOf`, which yields
 *   `unknown('PARTIAL_HISTORY')` for every scalar attribute on partial history
 *   (R9.8) — so no current-value substitution can leak in here.
 * - R21.5 (unmapped): the status at the evaluation instant maps to `unmapped`,
 *   or the initial status / any `status_change` up to the evaluation instant
 *   maps to `unmapped` while nothing else in that window entered a mapped
 *   active, testing or terminal Stage → `unknown('UNMAPPED_STATUS')`. The caller
 *   attaches the Quality_Issue already raised for the unmapped status to the
 *   never-started Measure.
 * - R21.1 (`true`): status at the evaluation instant is in the not-started set
 *   AND no visited status (initial plus every `status_change.to` at or before
 *   the evaluation instant) maps to active, testing or terminal. Entering only
 *   the blocked Stage does not count as starting (R21.4).
 * - R21.4 (`false`): Full_History and not `true` under R21.1 nor `unknown` under
 *   R21.5 — e.g. created directly in active/testing/terminal, or started then
 *   returned to not-started, or currently in active/testing/blocked/terminal/
 *   cancelled.
 * - R21.6 (removed before As_Of_Time): the evaluation instant is the As_Of_Time
 *   for members still in the Iteration, or the instant the item last left the
 *   Iteration for members removed before the As_Of_Time (from the membership
 *   result's `removedBeforeAsOf`). Such items stay in the population and the
 *   result flags that they were removed before the As_Of_Time. (The
 *   NEVER_STARTED Observation rule applies only to items still in the Iteration
 *   at the As_Of_Time — R24.3 — which the Observation_Engine enforces.)
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * Every instant is UTC epoch milliseconds, supplied by the caller.
 *
 * Example (synthetic data only):
 *   const res = computeNeverStarted({
 *     item,                 // created in a not-started status, still there
 *     events,               // no status_change into active/testing/terminal
 *     config,               // Pick<TeamConfiguration, 'sets'>
 *     capabilities,
 *     iterationId: 'IT-1',
 *     iterationStart: 1_000,
 *     asOf: 5_000,
 *     historyState: 'full',
 *     membership,           // removedBeforeAsOf known as null (still a member)
 *   });
 *   res.neverStarted;       // { known: true, value: true }
 *   res.evaluatedAt;        // 5_000
 *   res.removedBeforeAsOf;  // false
 */
import { reconstructAsOf } from '../asOfReconstructor';
import type { MembershipResult } from '../membership';
import type {
  CapabilityReport,
  FlowEvent,
  HistoryState,
  Stage,
  TeamConfiguration,
  Tri,
  WorkItem,
} from '../types';
import { known, unknown } from '../types';

// ---------------------------------------------------------------------------
// Input and output shapes
// ---------------------------------------------------------------------------

/** Input for the never-started decision for one Work_Item. */
export interface NeverStartedInput {
  /** The Work_Item being evaluated. */
  item: WorkItem;
  /**
   * The Work_Item's Flow_Events, ordered non-decreasing in time (R13.7). Only
   * this item's events should be passed; `status_change` events drive the
   * visited-status set.
   */
  events: FlowEvent[];
  /** Carries the status→Stage sets for mapping statuses to a Stage. */
  config: Pick<TeamConfiguration, 'sets'>;
  /** Capability report, forwarded to `reconstructAsOf` for the status-at-instant. */
  capabilities: CapabilityReport;
  /** The Iteration ID being evaluated (for the as-of replay membership input). */
  iterationId: string;
  /** Iteration start instant, UTC ms. */
  iterationStart: number;
  /** As_Of_Time, UTC ms (R21.1 evaluation instant for items still in the Iteration). */
  asOf: number;
  /** Whether the Work_Item has Full_History; anything but `'full'` → unknown (R21.2). */
  historyState: HistoryState;
  /**
   * Membership result from `reconstructMembership`. `removedBeforeAsOf`
   * supplies the alternate evaluation instant for items removed before the
   * As_Of_Time (R21.6).
   */
  membership: MembershipResult;
}

/** Result of the never-started decision for one Work_Item. */
export interface NeverStartedResult {
  /** Tri-state never-started value: `true`/`false` only for Full_History (R21.3). */
  neverStarted: Tri<boolean>;
  /**
   * The evaluation instant actually used, UTC ms: the As_Of_Time, or the
   * last-left-Iteration instant for removed items (R21.6). `null` when the
   * membership markers themselves are unknown and no instant could be chosen.
   */
  evaluatedAt: number | null;
  /** True when the item was removed before the As_Of_Time and evaluated there (R21.6). */
  removedBeforeAsOf: boolean;
}

// ---------------------------------------------------------------------------
// Stage mapping (mirrors the private helper in asOfReconstructor / normalizer)
// ---------------------------------------------------------------------------

/** Resolves a status ID to its Flow Stage from the configured sets (design). */
function stageForStatus(statusId: string, sets: TeamConfiguration['sets']): Stage {
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId) || sets.cancelled.includes(statusId)) return 'terminal';
  return 'unmapped';
}

/** True when a Stage counts as "started" under R21.1(b): active, testing or terminal. */
function isStartedStage(stage: Stage): boolean {
  return stage === 'active' || stage === 'testing' || stage === 'terminal';
}

/**
 * The item's initial status over the whole history: the `from` side of the
 * first `status_change` Flow_Event, or the current source status when the item
 * never changed status (mirrors the as-of replay seeding, R9.7).
 */
function initialStatus(item: WorkItem, events: FlowEvent[]): string {
  const firstStatusChange = events.find((e) => e.type === 'status_change');
  return firstStatusChange?.from ?? item.currentStatusId;
}

/**
 * The statuses visited from creation up to and including `evalAt`: the initial
 * status followed by every `status_change.to` at or before `evalAt` (R21.1(b),
 * R21.5). Events strictly after the evaluation instant are ignored.
 */
function visitedStatuses(item: WorkItem, events: FlowEvent[], evalAt: number): string[] {
  const visited = [initialStatus(item, events)];
  for (const e of events) {
    if (e.type !== 'status_change') continue;
    if (e.at.utcMs > evalAt) continue;
    if (e.to !== null) visited.push(e.to);
  }
  return visited;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Computes the never-started tri-state for one Iteration_Member (R21.1–R21.6).
 *
 * Steps:
 * 1. Choose the evaluation instant (R21.6): the As_Of_Time, or `removedBeforeAsOf`
 *    when the item left the Iteration before the As_Of_Time. When the membership
 *    marker is itself `unknown` (insufficient Iteration history), that unknown is
 *    returned directly.
 * 2. Resolve the status at the evaluation instant via `reconstructAsOf`, which
 *    yields `unknown('PARTIAL_HISTORY')` for non-Full_History (R21.2 / R9.8).
 * 3. Map every visited status (initial plus each `status_change.to` ≤ evalAt)
 *    to a Stage. If the status at the evaluation instant is `unmapped`, or an
 *    `unmapped` status appears in history while nothing entered a mapped active,
 *    testing or terminal Stage, return `unknown('UNMAPPED_STATUS')` (R21.5).
 * 4. `true` iff the status at the evaluation instant is not-started and no
 *    visited status reached active, testing or terminal (R21.1, blocked-only
 *    does not count, R21.4); otherwise `false` (R21.4).
 */
export function computeNeverStarted(input: NeverStartedInput): NeverStartedResult {
  const { item, events, config, historyState, membership } = input;

  // R21.6: pick the evaluation instant. For members removed before the
  // As_Of_Time, evaluate at the instant they last left the Iteration.
  const removedMarker = membership.removedBeforeAsOf;
  if (!removedMarker.known) {
    // Iteration history is insufficient to place the item; propagate the unknown.
    return { neverStarted: unknown(removedMarker.reason), evaluatedAt: null, removedBeforeAsOf: false };
  }
  const removedInstant = removedMarker.value;
  const removedBeforeAsOf = removedInstant !== null;
  const evalAt = removedBeforeAsOf ? removedInstant : input.asOf;

  // R21.2: without Full_History the decision is unknown, with no creation-time
  // fall-back. reconstructAsOf enforces this for every scalar attribute (R9.8).
  const asOfState = reconstructAsOf({
    item,
    events,
    asOf: evalAt,
    iterationId: input.iterationId,
    iterationStart: input.iterationStart,
    config,
    capabilities: input.capabilities,
    historyState,
  });

  if (!asOfState.status.known) {
    return {
      neverStarted: unknown(asOfState.status.reason),
      evaluatedAt: evalAt,
      removedBeforeAsOf,
    };
  }

  const statusAt = asOfState.status.value;
  const stageAt = stageForStatus(statusAt, config.sets);

  // Visited statuses from creation up to the evaluation instant (R21.1(b)).
  const visitedStages = visitedStatuses(item, events, evalAt).map((s) =>
    stageForStatus(s, config.sets),
  );
  const enteredWork = visitedStages.some(isStartedStage);

  // R21.5: unmapped status at the evaluation instant, or an unmapped status in
  // history with no mapped active/testing/terminal entry, is unknown.
  if (stageAt === 'unmapped' || (visitedStages.includes('unmapped') && !enteredWork)) {
    return { neverStarted: unknown('UNMAPPED_STATUS'), evaluatedAt: evalAt, removedBeforeAsOf };
  }

  // R21.1 / R21.4: true iff still not-started and work was never entered.
  const result = config.sets.not_started.includes(statusAt) && !enteredWork;
  return { neverStarted: known(result), evaluatedAt: evalAt, removedBeforeAsOf };
}

export type { MembershipResult } from '../membership';
