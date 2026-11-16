/**
 * Rework and backward-transition calculation (R20.1–R20.10) —
 * `core/calculator/rework.ts`.
 *
 * Classifies the backward moves a Work_Item made through the flow during an
 * Iteration: returns from the testing Stage, reopens out of a terminal or
 * cancelled status, and any other drop to a lower-ranked Stage. The entry point
 * {@link computeRework} produces, per Work_Item:
 *   - a tri-state backward-transition `count` (known integer, or `unknown` with
 *     a `lowerBound` kept on the result when an endpoint was `unmapped` or the
 *     history was not Full_History);
 *   - a tri-state `hasRework` flag for the rework-incidence Measure (D10);
 *   - the list of classified transitions with their kind and Flow_Event ID.
 *
 * Reference algorithm (design "Rework with blocked-detour collapse (R20)"):
 * replay the `status_change` Flow_Events in order, collapse each blocked detour
 * (one or more consecutive blocked-Stage statuses) into a single transition
 * from the Stage just before the detour to the Stage just after it (R20.3),
 * then classify the collapsed transition. Classification applies, in order: the
 * cancelled-target exclusion (R20.10), the same-Stage exclusion (R20.2), a
 * matching backward override (R20.1), the `reopen` / `returned_from_testing`
 * labels (R20.4, R20.5) and finally the Stage_Rank comparison (R20.1). An
 * `unmapped` endpoint makes that transition — and the whole count — `unknown`
 * (R20.6).
 *
 * Window (R20.8): only `status_change` events with `start < at <= asOf` are
 * classified, where the collapsed detour is counted on the event that *leaves*
 * the blocked Stage. A detour still open at the As_Of_Time contributes nothing.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * The As_Of_Time and Iteration start are passed in as UTC epoch milliseconds.
 *
 * Example (synthetic data only):
 *   const result = computeRework({
 *     item,                    // currentStatusId maps to a mapped Stage
 *     events,                  // status_change Flow_Events, time-ordered
 *     config,                  // sets, stageRanks, backwardOverrides
 *     window: { start: 1_000, end: 9_000 },
 *     historyState: 'full',
 *   });
 *   result.count;              // known(1) for e.g. testing→active in-window
 *   result.hasRework;          // known(true)
 *   result.transitions[0].kind; // 'returned_from_testing'
 */
import type {
  FlowEvent,
  RankedStage,
  Stage,
  TeamConfiguration,
  Tri,
} from '../types';
import { known, unknown } from '../types';

// ---------------------------------------------------------------------------
// Input and output shapes
// ---------------------------------------------------------------------------

/** The rework window: `status_change` events with `start < at <= end` (R20.8). */
export interface ReworkWindow {
  /** Iteration start instant, UTC ms. Exclusive lower bound. */
  start: number;
  /** As_Of_Time, UTC ms. Inclusive upper bound. */
  end: number;
}

/** The subset of the Team_Configuration the rework calculator reads. */
export type ReworkConfig = Pick<TeamConfiguration, 'sets' | 'stageRanks' | 'backwardOverrides'>;

/** The subset of a Work_Item the calculator needs: its current status as a fallback. */
export interface ReworkItem {
  currentStatusId: string;
}

/** Input to {@link computeRework} for a single Work_Item. */
export interface ReworkInput {
  /** The Work_Item being classified. */
  item: ReworkItem;
  /**
   * The Work_Item's Flow_Events, ordered non-decreasing in time (R13.7). May
   * contain any event type; only `status_change` events are inspected. Only
   * this item's events should be passed.
   */
  events: FlowEvent[];
  /** Carries the status sets, Stage ranks and backward overrides. */
  config: ReworkConfig;
  /** The rework window (Iteration start exclusive, As_Of_Time inclusive). */
  window: ReworkWindow;
  /** Whether the Work_Item has Full_History; anything but `'full'` → unknown (R20.9). */
  historyState: 'full' | 'partial';
}

/** The classification of a single (possibly collapsed) backward transition. */
export type ReworkKind = 'reopen' | 'returned_from_testing' | 'backward';

/** A classified backward transition, attributed to the Flow_Event that produced it. */
export interface ReworkTransition {
  /** The Flow_Event ID that completed the transition (the one leaving blocked for a detour). */
  flowEventId: string;
  /** Which kind of backward move it was. */
  kind: ReworkKind;
}

/**
 * Per-Work_Item rework result.
 *
 * - `count`: `known(n)` only when the history is Full_History and no in-window
 *   transition was `unknown`; otherwise `unknown('UNMAPPED_STATUS')` for an
 *   unmapped endpoint or `unknown('PARTIAL_HISTORY')` for non-Full_History.
 * - `lowerBound`: the number of transitions actually classified backward. Equal
 *   to `count.value` when `count` is known; a true lower bound otherwise
 *   (R20.6, R20.9). Never collapsed into a count of 0 for partial history.
 * - `hasRework` (D10, R22.7): `known(true)` if at least one transition is
 *   classified backward, `known(false)` only when `count` is `known(0)`, and
 *   `unknown` when nothing was classified backward yet an endpoint/history was
 *   unknown.
 * - `transitions`: the classified backward transitions, in Flow_Event order.
 */
export interface ReworkResult {
  count: Tri<number>;
  lowerBound: number;
  hasRework: Tri<boolean>;
  transitions: ReworkTransition[];
}

// ---------------------------------------------------------------------------
// Stage mapping
// ---------------------------------------------------------------------------

/**
 * Resolves a status ID to its Flow Stage from the configured sets. A status in
 * no set is `unmapped`; a cancelled status has Stage `terminal` (design: "Stage
 * of a status = the set it is in; cancelled statuses have Stage `terminal`").
 * Mirrors the mapping in the Normalizer and As-of reconstructor exactly.
 */
function stageForStatus(statusId: string, sets: TeamConfiguration['sets']): Stage {
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId) || sets.cancelled.includes(statusId)) return 'terminal';
  return 'unmapped';
}

/** One endpoint of a (possibly collapsed) transition: its Stage and status ID. */
interface Endpoint {
  stage: Stage;
  statusId: string;
}

/** The target Stages a reopen/return lands in (the "forward" Stages). */
const FORWARD_FROM_REOPEN: readonly Stage[] = ['not_started', 'active', 'testing'];
const FORWARD_FROM_TESTING: readonly Stage[] = ['not_started', 'active'];

// ---------------------------------------------------------------------------
// Classification (R20.1, R20.2, R20.4, R20.5, R20.6, R20.10)
// ---------------------------------------------------------------------------

/**
 * Classifies a single collapsed transition from `src` to `tgt`.
 *
 * Precedence (reference algorithm; order matters):
 *  1. either endpoint `unmapped` → `'unknown'` (R20.6);
 *  2. target status is in the cancelled set → `'not_backward'` (R20.10),
 *     whatever the source Stage_Rank;
 *  3. same Stage on both ends → `'not_backward'` (R20.2), whatever the IDs;
 *  4. compute the natural label (`reopen` / `returned_from_testing` / plain
 *     `backward`) from the Stages (R20.4, R20.5);
 *  5. a backward override naming exactly this `(src, tgt)` status-ID pair wins
 *     over the Stage_Rank comparison: `include` keeps the natural label,
 *     otherwise the transition is `'not_backward'` (R20.1);
 *  6. with no override, a `reopen` or `returned_from_testing` always counts
 *     (R20.4, R20.5); a plain `backward` counts only when the target Stage_Rank
 *     is strictly lower than the source Stage_Rank (R20.1).
 */
function classify(
  src: Endpoint,
  tgt: Endpoint,
  config: ReworkConfig,
): ReworkKind | 'not_backward' | 'unknown' {
  // 1. Unmapped endpoints make the classification unknown (R20.6).
  if (src.stage === 'unmapped' || tgt.stage === 'unmapped') return 'unknown';

  // 2. A move into a cancelled status is never rework (R20.10).
  if (config.sets.cancelled.includes(tgt.statusId)) return 'not_backward';

  // 3. Same Stage on both ends is excluded regardless of status IDs (R20.2).
  if (src.stage === tgt.stage) return 'not_backward';

  // 4. Natural label from the Stages (R20.4, R20.5).
  const fromTerminalOrCancelled =
    src.stage === 'terminal' || config.sets.cancelled.includes(src.statusId);
  const kind: ReworkKind =
    fromTerminalOrCancelled && FORWARD_FROM_REOPEN.includes(tgt.stage)
      ? 'reopen'
      : src.stage === 'testing' && FORWARD_FROM_TESTING.includes(tgt.stage)
        ? 'returned_from_testing'
        : 'backward';

  // 5. A matching override replaces the Stage_Rank comparison (R20.1).
  const override = config.backwardOverrides.find(
    (o) => o.fromStatusId === src.statusId && o.toStatusId === tgt.statusId,
  );
  if (override) return override.include ? kind : 'not_backward';

  // 6. No override: reopen / returned_from_testing always count; a plain
  //    backward counts only on a strictly lower target Stage_Rank (R20.1).
  if (kind !== 'backward') return kind;

  const srcRank = config.stageRanks[src.stage as RankedStage];
  const tgtRank = config.stageRanks[tgt.stage as RankedStage];
  return tgtRank < srcRank ? 'backward' : 'not_backward';
}

// ---------------------------------------------------------------------------
// Entry point (R20.3, R20.7, R20.8, R20.9)
// ---------------------------------------------------------------------------

/**
 * Computes the rework classification for one Work_Item.
 *
 * Walks the `status_change` Flow_Events in order, collapsing blocked detours
 * and classifying each resulting transition:
 *
 * - the initial source status is the `from` of the first `status_change` over
 *   the whole history, or the item's current status when it never changed —
 *   so the walk is consistent with the As-of reconstructor's initial value;
 * - entering the blocked Stage (`fs !== 'blocked'`, `ts === 'blocked'`) opens a
 *   detour, remembering the Stage just before it; `blocked → blocked` moves are
 *   ignored; a detour opened directly from a blocked creation status has no
 *   "Stage before" and yields no classification (R20.3, design decision);
 * - leaving the blocked Stage (`fs === 'blocked'`) closes the detour and
 *   classifies the collapsed transition from the remembered pre-detour Stage to
 *   the Stage left into, counted on the leaving event (R20.3);
 * - a non-blocked transition is classified directly;
 * - the leaving / direct event is only classified when it falls inside the
 *   rework window `start < at <= end`; a detour still open at `end` contributes
 *   nothing (R20.8);
 * - `unmapped` endpoints mark the whole count `unknown('UNMAPPED_STATUS')` while
 *   keeping the classified total as a lower bound (R20.6); a non-Full_History
 *   item yields `unknown('PARTIAL_HISTORY')` with the same lower bound and never
 *   a count of 0 (R20.9).
 *
 * Determinism: the result depends only on the inputs; relabelling statuses
 * within one Stage, or inserting a blocked detour between two same-Stage events,
 * leaves the count unchanged (R20.7).
 */
export function computeRework(input: ReworkInput): ReworkResult {
  const { item, events, config, window, historyState } = input;
  const { sets } = config;

  const statusChanges = events.filter((e) => e.type === 'status_change');

  // State just before the detour, when one is open. `null` means no open detour.
  let detourFrom: Endpoint | null = null;
  let classified = 0;
  let unmappedSeen = false;
  const transitions: ReworkTransition[] = [];

  // Initial status: the `from` of the first status_change over the whole
  // history, else the item's current status (it never changed). Kept for
  // parity with the reconstructor's initial-value rule; the walk itself reads
  // each event's own `from`/`to`.
  const initialStatus = statusChanges[0]?.from ?? item.currentStatusId;
  void initialStatus;

  for (const event of statusChanges) {
    // A status_change always carries both endpoints; guard defensively.
    if (event.from === null || event.to === null) continue;

    const fromStage = stageForStatus(event.from, sets);
    const toStage = stageForStatus(event.to, sets);

    // Entering the blocked Stage from a non-blocked Stage opens a detour,
    // remembering where it came from (R20.3). An unmapped pre-detour Stage is
    // remembered too, so the collapsed transition resolves to `unknown`.
    if (toStage === 'blocked' && fromStage !== 'blocked') {
      detourFrom = { stage: fromStage, statusId: event.from };
      continue;
    }

    // A move that stays within the blocked Stage is excluded entirely (R20.3).
    if (toStage === 'blocked') continue;

    // Default source is this event's own `from`.
    let src: Endpoint = { stage: fromStage, statusId: event.from };

    // Leaving the blocked Stage closes the detour and uses the remembered
    // pre-detour Stage as the source (R20.3). A detour with no "Stage before"
    // (opened from a blocked creation status) yields no classification.
    if (fromStage === 'blocked') {
      if (!detourFrom) continue;
      src = detourFrom;
      detourFrom = null;
    }

    const tgt: Endpoint = { stage: toStage, statusId: event.to };

    // R20.8: the leaving / direct event must fall inside the rework window.
    const at = event.at.utcMs;
    if (!(at > window.start && at <= window.end)) continue;

    const result = classify(src, tgt, config);
    if (result === 'unknown') {
      unmappedSeen = true;
      continue;
    }
    if (result === 'not_backward') continue;

    classified += 1;
    transitions.push({ flowEventId: event.id, kind: result });
  }

  // R20.9: not Full_History → unknown count, lower bound retained, no 0.
  // R20.6: an unmapped endpoint seen in-window → unknown count, lower bound.
  if (historyState !== 'full' || unmappedSeen) {
    const reason = historyState !== 'full' ? 'PARTIAL_HISTORY' : 'UNMAPPED_STATUS';
    return {
      count: unknown(reason),
      lowerBound: classified,
      // D10 / R22.7: a classified backward move makes incidence known-true even
      // when the exact count is unknown; otherwise incidence is unknown.
      hasRework: classified > 0 ? known(true) : unknown(reason),
      transitions,
    };
  }

  return {
    count: known(classified),
    lowerBound: classified,
    hasRework: known(classified > 0),
    transitions,
  };
}
