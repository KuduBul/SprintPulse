/**
 * As-of reconstruction (R9) — `asOfReconstructor.ts`.
 *
 * Two pure entry points:
 *
 *  - `selectAsOfTime(input)` chooses the As_Of_Time for a Snapshot request
 *    (R9.1, R9.2, R9.3, R9.9, R9.11). It returns either the selected instant
 *    (with an optional Quality_Issue note when the planned end time stood in
 *    for a missing completion time) or a typed, discriminated error naming the
 *    bound that was violated. No clock is read: the request receipt time is
 *    supplied by the caller (the Snapshot_Service).
 *
 *  - `reconstructAsOf(input)` replays a Work_Item's Flow_Events to derive its
 *    status, Stage, Iteration membership, blocking flag and assignee context as
 *    of the As_Of_Time (R9.4, R9.5, R9.6). Flow_Events strictly after the
 *    As_Of_Time are ignored; an event whose timestamp equals the As_Of_Time is
 *    included. Membership is delegated to `reconstructMembership`. When the
 *    Work_Item lacks Full_History every derived attribute becomes
 *    `unknown('PARTIAL_HISTORY')`, never the current source value (R9.8).
 *
 * Replay-to-latest reproduces the current source values whenever the changelog
 * is consistent (R9.7): the initial value of each attribute is taken from the
 * `from` side of the first Flow_Event of that type over the whole history (not
 * just the pre-As_Of_Time slice), so applying every event up to the latest one
 * lands on the item's current value.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * Every "now" / As_Of_Time instant is passed in as UTC epoch milliseconds.
 *
 * Example (synthetic data only):
 *   const sel = selectAsOfTime({
 *     iterationState: 'closed',
 *     iterationStart: 1_000,
 *     plannedEnd: 9_000,
 *     completionTime: 8_500,
 *     offsetMinutes: 0,
 *     receivedAt: 20_000,
 *   });
 *   if (sel.ok) sel.asOf;            // 8_500
 *
 *   const state = reconstructAsOf({
 *     item,                           // currentStatusId 'done', currentBlocked false
 *     events,                         // status / iteration / blocking Flow_Events
 *     asOf: sel.ok ? sel.asOf : 0,
 *     iterationId: 'IT-1',
 *     iterationStart: 1_000,
 *     config,
 *     capabilities,
 *     historyState: 'full',
 *   });
 *   state.status.known && state.status.value;   // status ID as of asOf
 */
import {
  type MembershipResult,
  reconstructMembership,
} from './membership';
import type {
  CapabilityReport,
  FlowEvent,
  HistoryState,
  PersonContext,
  Stage,
  TeamConfiguration,
  Tri,
  WorkItem,
} from './types';
import { known, unknown } from './types';

// ---------------------------------------------------------------------------
// As_Of_Time selection (R9.1, R9.2, R9.3, R9.9, R9.11)
// ---------------------------------------------------------------------------

/** Iteration lifecycle states relevant to selection (mirrors IterationSummary.state). */
export type IterationState = 'future' | 'active' | 'closed';

/**
 * Input to {@link selectAsOfTime}. All instants are UTC epoch milliseconds; the
 * caller resolves `IterationSummary.startTime` / `endTime` / `completionTime`
 * ISO strings to ms before calling. `receivedAt` is the UTC request receipt
 * time (supplied, never read from a clock).
 */
export interface AsOfSelectionInput {
  /** Lifecycle state of the requested Iteration. */
  iterationState: IterationState;
  /** Iteration start instant, UTC ms. Lower bound for an explicit As_Of_Time. */
  iterationStart: number;
  /** Planned Iteration end instant, UTC ms. Omitted when the source has none. */
  plannedEnd?: number;
  /** Actual close instant reported by the source, UTC ms. Omitted when absent. */
  completionTime?: number;
  /** Configured fixed offset from close, whole minutes 0..4320 inclusive (R9.2). */
  offsetMinutes: number;
  /** UTC request receipt time, ms. Upper bound for any As_Of_Time (R9.11). */
  receivedAt: number;
  /** Optional explicit As_Of_Time, UTC ms. When present it is validated and used. */
  explicitAsOf?: number;
}

/** Why an As_Of_Time selection was rejected (R9.11). Each names the violated bound. */
export type AsOfSelectionErrorCode =
  | 'FUTURE_ITERATION'
  | 'AS_OF_BEFORE_ITERATION_START'
  | 'AS_OF_AFTER_RECEIPT'
  | 'INVALID_OFFSET';

/** Reason an informational Quality_Issue should be raised for the selection (R9.9). */
export type AsOfSelectionNote = 'PLANNED_END_USED_FOR_COMPLETION';

/** Successful selection: the chosen As_Of_Time plus an optional Quality_Issue note. */
export interface AsOfSelectionOk {
  ok: true;
  /** Selected As_Of_Time, UTC ms. */
  asOf: number;
  /** When the active Iteration default was used, label the Snapshot `as_of_now` (R9.3). */
  asOfNow: boolean;
  /** Present when the planned end time stood in for a missing completion time (R9.9). */
  note?: AsOfSelectionNote;
}

/** Rejected selection: a typed error naming the bound that was violated (R9.11). */
export interface AsOfSelectionError {
  ok: false;
  code: AsOfSelectionErrorCode;
  /** Human-readable explanation naming the violated bound. */
  message: string;
}

export type AsOfSelectionResult = AsOfSelectionOk | AsOfSelectionError;

const MAX_OFFSET_MINUTES = 4_320;
const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;

/** Truncates a UTC ms instant down to the whole second (R9.3). */
function floorToSecond(ms: number): number {
  return Math.floor(ms / MS_PER_SECOND) * MS_PER_SECOND;
}

/**
 * Selects the As_Of_Time for a Snapshot request (R9.1, R9.2, R9.3, R9.9, R9.11).
 *
 * Rules:
 * - future Iteration → reject (`FUTURE_ITERATION`), no Snapshot (R9.11);
 * - explicit As_Of_Time → must satisfy `iterationStart <= asOf <= receivedAt`,
 *   otherwise reject naming the violated bound (R9.11);
 * - closed Iteration, no explicit As_Of_Time → completion time + offset; when
 *   the completion time is absent, planned end + offset with a
 *   `PLANNED_END_USED_FOR_COMPLETION` note for a Quality_Issue (R9.1, R9.2, R9.9);
 * - active Iteration, no explicit As_Of_Time → receipt time truncated to the
 *   whole second, labelled `as_of_now` (R9.3);
 * - a computed As_Of_Time later than the receipt time is rejected
 *   (`AS_OF_AFTER_RECEIPT`) (R9.11);
 * - an offset outside 0..4320 minutes is rejected (`INVALID_OFFSET`) (R9.2).
 */
export function selectAsOfTime(input: AsOfSelectionInput): AsOfSelectionResult {
  const { iterationState, iterationStart, plannedEnd, completionTime, receivedAt } = input;

  if (
    !Number.isInteger(input.offsetMinutes) ||
    input.offsetMinutes < 0 ||
    input.offsetMinutes > MAX_OFFSET_MINUTES
  ) {
    return {
      ok: false,
      code: 'INVALID_OFFSET',
      message: `Fixed offset must be a whole number of minutes from 0 to ${MAX_OFFSET_MINUTES} inclusive.`,
    };
  }
  const offsetMs = input.offsetMinutes * MS_PER_MINUTE;

  // Future Iterations can never be reconstructed (R9.11).
  if (iterationState === 'future') {
    return {
      ok: false,
      code: 'FUTURE_ITERATION',
      message: 'The requested Iteration is in the future; no evidence can be reconstructed.',
    };
  }

  // Explicit As_Of_Time: validate the two bounds (R9.11).
  if (input.explicitAsOf !== undefined) {
    const asOf = input.explicitAsOf;
    if (asOf < iterationStart) {
      return {
        ok: false,
        code: 'AS_OF_BEFORE_ITERATION_START',
        message: 'The explicit As_Of_Time is earlier than the Iteration start time.',
      };
    }
    if (asOf > receivedAt) {
      return {
        ok: false,
        code: 'AS_OF_AFTER_RECEIPT',
        message: 'The explicit As_Of_Time is later than the request receipt time.',
      };
    }
    return { ok: true, asOf, asOfNow: false };
  }

  // Active Iteration default: receipt time truncated to the second (R9.3).
  if (iterationState === 'active') {
    return { ok: true, asOf: floorToSecond(receivedAt), asOfNow: true };
  }

  // Closed Iteration default (R9.1, R9.2, R9.9).
  let note: AsOfSelectionNote | undefined;
  let base: number;
  if (completionTime !== undefined) {
    base = completionTime;
  } else if (plannedEnd !== undefined) {
    base = plannedEnd;
    note = 'PLANNED_END_USED_FOR_COMPLETION';
  } else {
    // No completion time and no planned end: nothing to anchor the As_Of_Time to.
    return {
      ok: false,
      code: 'AS_OF_AFTER_RECEIPT',
      message:
        'The closed Iteration has neither a completion time nor a planned end time to anchor the As_Of_Time.',
    };
  }

  const asOf = base + offsetMs;
  if (asOf > receivedAt) {
    return {
      ok: false,
      code: 'AS_OF_AFTER_RECEIPT',
      message: 'The computed As_Of_Time is later than the request receipt time.',
    };
  }

  return note === undefined
    ? { ok: true, asOf, asOfNow: false }
    : { ok: true, asOf, asOfNow: false, note };
}

// ---------------------------------------------------------------------------
// Replay as of the As_Of_Time (R9.4, R9.5, R9.6, R9.7, R9.8)
// ---------------------------------------------------------------------------

/** Input to {@link reconstructAsOf}. Instants are UTC epoch milliseconds. */
export interface AsOfReconstructionInput {
  /** The Work_Item being reconstructed. */
  item: WorkItem;
  /**
   * The Work_Item's Flow_Events, ordered non-decreasing in time (R13.7). May
   * include events of every type; only this item's events should be passed.
   */
  events: FlowEvent[];
  /** As_Of_Time, UTC ms. Events strictly after this are ignored (R9.4, R9.5). */
  asOf: number;
  /** The Iteration whose membership is reconstructed. */
  iterationId: string;
  /** Iteration start instant, UTC ms (for membership classification). */
  iterationStart: number;
  /** Carries the status→Stage sets for mapping the as-of status to a Stage. */
  config: Pick<TeamConfiguration, 'sets'>;
  /** Capability report; ITERATION_HISTORY support gates membership (R8.7). */
  capabilities: CapabilityReport;
  /** Whether the Work_Item has Full_History; anything but `'full'` → unknown (R9.8). */
  historyState: HistoryState;
}

/**
 * Reconstructed as-of state. Every attribute is tri-state: a `full`-history
 * item resolves to a known value, a `partial`-history item resolves every
 * attribute to `unknown('PARTIAL_HISTORY')` (R9.8). Membership attributes carry
 * their own unknown reason (`ITERATION_HISTORY`) from `reconstructMembership`.
 */
export interface AsOfState {
  /** Status ID as of the As_Of_Time. */
  status: Tri<string>;
  /** Flow Stage of the as-of status. */
  stage: Tri<Stage>;
  /** Blocking flag as of the As_Of_Time. */
  blocked: Tri<boolean>;
  /** Assignee context as of the As_Of_Time; `null` when unassigned. Display only (R26). */
  assignee: Tri<PersonContext | null>;
  /** Full Iteration membership result (intervals, isMember, mid-Iteration markers). */
  membership: MembershipResult;
}

/** Resolves a status ID to its Flow Stage from the configured sets (design). */
export function stageForStatus(statusId: string, sets: TeamConfiguration['sets']): Stage {
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId) || sets.cancelled.includes(statusId)) return 'terminal';
  return 'unmapped';
}

/** First Flow_Event of a given type over the whole history, or undefined. */
function firstOfType(events: FlowEvent[], type: FlowEvent['type']): FlowEvent | undefined {
  return events.find((e) => e.type === type);
}

/** True when the connector reports ITERATION_HISTORY as fully supported (R8.7). */
function iterationHistorySupported(capabilities: CapabilityReport): boolean {
  return (
    capabilities.entries.find((e) => e.capability === 'ITERATION_HISTORY')?.level === 'supported'
  );
}

/**
 * Replays a Work_Item's Flow_Events to derive its state as of the As_Of_Time.
 *
 * Derivation (R9.4–R9.8):
 * - initial values come from the `from` side of the first Flow_Event of each
 *   type over the whole history; when no such event exists, from the item's
 *   current source value — so replaying to the latest event reproduces the
 *   current value (R9.7);
 * - events with a timestamp at or before the As_Of_Time are applied in order;
 *   an event whose timestamp equals the As_Of_Time is included; events strictly
 *   after the As_Of_Time are ignored, so appending later events never changes
 *   the result (R9.4, R9.5, R9.6);
 * - the as-of status maps to a Stage via the configured sets;
 * - membership is delegated to `reconstructMembership`, which applies the same
 *   As_Of_Time cut-off and its own `ITERATION_HISTORY` unknown rule (R8);
 * - when `historyState !== 'full'` every scalar attribute resolves to
 *   `unknown('PARTIAL_HISTORY')` and no current-value substitution occurs (R9.8).
 */
export function reconstructAsOf(input: AsOfReconstructionInput): AsOfState {
  const { item, events, asOf, config, historyState } = input;

  // Membership delegates to the dedicated reconstructor. It applies the
  // As_Of_Time cut-off and its own insufficient-history rule (R8.7), so it is
  // computed regardless of scalar-history state and carries its own unknowns.
  const membership = reconstructMembership({
    item,
    events,
    iterationId: input.iterationId,
    iterationStart: input.iterationStart,
    asOf,
    historyState,
    iterationHistorySupported: iterationHistorySupported(input.capabilities),
  });

  // R9.8: partial history yields unknown for every scalar attribute, with no
  // substitution of the current source value or a default.
  if (historyState !== 'full') {
    return {
      status: unknown('PARTIAL_HISTORY'),
      stage: unknown('PARTIAL_HISTORY'),
      blocked: unknown('PARTIAL_HISTORY'),
      assignee: unknown('PARTIAL_HISTORY'),
      membership,
    };
  }

  // Initial values from the first event of each type over the whole history
  // (R9.7); fall back to the current source value when no event of that type
  // exists (the attribute never changed).
  const firstStatus = firstOfType(events, 'status_change');
  const firstIteration = firstOfType(events, 'iteration_change');
  const firstBlocking = firstOfType(events, 'blocking_change');
  const firstAssignee = firstOfType(events, 'field_update');

  let status = firstStatus?.from ?? item.currentStatusId;
  // The pre-first-change blocking state is the negation of the state the first
  // blocking_change set, since that event records the transition into it.
  let blocked =
    firstBlocking?.blocked !== undefined ? !firstBlocking.blocked : item.currentBlocked;
  let assigneeRef: string | null = firstAssignee ? firstAssignee.from : null;
  let assignee: PersonContext | null = firstAssignee
    ? assigneeRef === null
      ? null
      : { ref: assigneeRef, displayName: assigneeRef }
    : item.assignee;
  void firstIteration; // membership owns iteration state; see reconstructMembership.

  // Apply every event at or before the As_Of_Time, in order (R9.4). Events
  // strictly after the As_Of_Time are skipped (R9.5).
  for (const e of events) {
    if (e.at.utcMs > asOf) continue;
    switch (e.type) {
      case 'status_change':
        if (e.to !== null) status = e.to;
        break;
      case 'blocking_change':
        if (e.blocked !== undefined) blocked = e.blocked;
        break;
      case 'field_update':
        assigneeRef = e.to;
        assignee = assigneeRef === null ? null : { ref: assigneeRef, displayName: assigneeRef };
        break;
      case 'iteration_change':
        // Iteration membership is reconstructed by reconstructMembership above.
        break;
    }
  }

  return {
    status: known(status),
    stage: known(stageForStatus(status, config.sets)),
    blocked: known(blocked),
    assignee: known(assignee),
    membership,
  };
}

// ---------------------------------------------------------------------------
// Combined entry point
// ---------------------------------------------------------------------------

/** Input to {@link reconstruct}: a selection request plus the per-item replay inputs. */
export interface ReconstructInput {
  selection: AsOfSelectionInput;
  /** Per-item replay inputs, excluding the As_Of_Time (filled in from the selection). */
  items: Omit<AsOfReconstructionInput, 'asOf'>[];
}

/** Output of {@link reconstruct}: the selection result and, when selected, per-item states. */
export type ReconstructResult =
  | { ok: false; error: AsOfSelectionError }
  | {
      ok: true;
      selection: AsOfSelectionOk;
      /** One as-of state per input item, in the same order. */
      states: AsOfState[];
    };

/**
 * Convenience entry point that selects the As_Of_Time once (R9.1–R9.3, R9.9,
 * R9.11) and, when selection succeeds, reconstructs every item at that instant
 * (R9.4–R9.8). On a selection error it returns the typed error and reconstructs
 * nothing, mirroring "create no Extraction_Job and no Snapshot" (R9.11).
 */
export function reconstruct(input: ReconstructInput): ReconstructResult {
  const selection = selectAsOfTime(input.selection);
  if (!selection.ok) return { ok: false, error: selection };

  const states = input.items.map((item) =>
    reconstructAsOf({ ...item, asOf: selection.asOf }),
  );
  return { ok: true, selection, states };
}

export type { MembershipResult } from './membership';
