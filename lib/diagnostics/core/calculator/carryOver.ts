/**
 * Carry-over calculation (R17.1–R17.8) — `calculator/carryOver.ts`.
 *
 * Determines, for one Iteration_Member, whether the Work_Item was present in an
 * EARLIER Iteration of the SAME Scope as the selected Iteration, and counts how
 * many distinct such earlier Iterations have positive membership evidence.
 *
 * Earlier Iteration (R17.1): belongs to the same Scope as the selected
 * Iteration, is not the selected Iteration, and has an end time strictly before
 * the selected Iteration's start time. Future Iterations and Iterations with no
 * end time are never earlier Iterations. Iterations of any other Scope are
 * excluded from both the result and the count (R17.7).
 *
 * Positive membership evidence (R17.2): either (a) an Iteration membership
 * Flow_Event that places the Work_Item in that earlier Iteration — captured by
 * the event's `added` / `removed` ID arrays, each of which proves the item was
 * in that Iteration at some point — or (b) that earlier Iteration appearing in
 * the Work_Item's current Iteration field (`currentIterationIds`). This holds
 * whatever the Work_Item's Full_History or ITERATION_HISTORY status.
 *
 * Tri-state result (R17.8): carry-over is exactly one of `true`, `false` or
 * `unknown`. It is `true` when at least one earlier same-Scope Iteration has
 * positive evidence; `false` only when there is no evidence and the history is
 * Full_History with ITERATION_HISTORY supported (R17.3); otherwise `unknown`
 * (R17.4). Adding evidence never changes a `true` result (monotonicity).
 *
 * Count (R17.5, R17.6): the number of distinct earlier same-Scope Iterations
 * with positive evidence — 1 or more when `true`, 0 when `false`, absent when
 * `unknown`. Each earlier Iteration counts once regardless of how many events
 * reference it. When `true` but the history is not Full_History or
 * ITERATION_HISTORY is partial, the count carries Quality_State `partial`,
 * because further earlier Iterations may exist without evidence.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const res = computeCarryOver({
 *     item,                              // currentIterationIds: ['IT-3']
 *     events,                            // iteration_change adding 'IT-1'
 *     earlierIterations: [it1, it2],     // same Scope, ended before IT-3 start
 *     historyState: 'full',
 *     capabilities,                      // ITERATION_HISTORY: supported
 *   });
 *   res.value;        // { known: true, value: true }
 *   res.count;        // 1
 *   res.countQuality; // undefined
 */
import type {
  CapabilityReport,
  FlowEvent,
  HistoryState,
  IterationSummary,
  QualityState,
  Tri,
  WorkItem,
} from '../types';
import { known, unknown } from '../types';

// ---------------------------------------------------------------------------
// Input and output shapes
// ---------------------------------------------------------------------------

/** Input for carry-over of one Work_Item against the selected Iteration. */
export interface CarryOverInput {
  /** The Iteration_Member being evaluated. */
  item: WorkItem;
  /**
   * The Work_Item's Flow_Events. Only `iteration_change` events are read; their
   * `added` / `removed` ID arrays carry every earlier Iteration the item was
   * placed into or out of. The array may contain other event types.
   */
  events: FlowEvent[];
  /**
   * Candidate earlier Iterations. Only those in the SAME Scope as the selected
   * Iteration and ending strictly before its start should be passed; the caller
   * (Snapshot_Service) resolves `EvidenceInput.earlierIterations` per R17.1.
   * Any Iteration from another Scope present here is still excluded by ID.
   */
  earlierIterations: IterationSummary[];
  /** Whether the Work_Item has Full_History; anything but `'full'` gates `false` (R17.3). */
  historyState: HistoryState;
  /** Capability report; ITERATION_HISTORY support gates `false` (R17.3) and `partial` count (R17.6). */
  capabilities: CapabilityReport;
}

/**
 * Carry-over result for one Work_Item.
 *
 * - `value`: tri-state carry-over (R17.8);
 * - `count`: distinct earlier same-Scope Iterations with evidence; present only
 *   when `value` is known (1+ when `true`, 0 when `false`), absent when
 *   `unknown` (R17.5);
 * - `countQuality`: `'partial'` when `value` is `true` but history is not
 *   Full_History or ITERATION_HISTORY is partial (R17.6); otherwise absent.
 */
export interface CarryOverResult {
  value: Tri<boolean>;
  count?: number;
  countQuality?: Extract<QualityState, 'partial'>;
}

// ---------------------------------------------------------------------------
// Capability helper
// ---------------------------------------------------------------------------

/** Support level reported for ITERATION_HISTORY, defaulting to `unsupported`. */
function iterationHistoryLevel(capabilities: CapabilityReport): 'supported' | 'partial' | 'unsupported' {
  return (
    capabilities.entries.find((e) => e.capability === 'ITERATION_HISTORY')?.level ?? 'unsupported'
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Computes carry-over for one Iteration_Member (R17.1–R17.8).
 *
 * Steps:
 * - restrict the candidate earlier Iterations to a set of IDs (same Scope only,
 *   per R17.1/R17.7 — the caller supplies the same-Scope, strictly-earlier set);
 * - collect positive evidence: every earlier-Iteration ID appearing in any
 *   `iteration_change` event's `added` or `removed` arrays (either side proves
 *   membership at some point), plus every earlier ID in `currentIterationIds`
 *   (R17.2). This ignores Full_History / capability status for `true` (R17.2);
 * - `true` with `count = evidence.size` (≥ 1) when evidence exists; the count is
 *   `partial` when history is not full or the capability is partial (R17.6);
 * - `false` with `count = 0` only when no evidence AND Full_History AND
 *   ITERATION_HISTORY supported (R17.3);
 * - otherwise `unknown('INSUFFICIENT_ITERATION_HISTORY')` with no count (R17.4).
 */
export function computeCarryOver(input: CarryOverInput): CarryOverResult {
  const { item, events, earlierIterations, historyState } = input;

  // Same-Scope earlier Iterations as a set of IDs; any other-Scope Iteration is
  // excluded simply by not being in this set (R17.1, R17.7).
  const earlierIds = new Set(earlierIterations.map((it) => it.id));

  // Distinct earlier Iterations with positive membership evidence (R17.2, R17.5).
  const evidence = new Set<string>();

  for (const e of events) {
    if (e.type !== 'iteration_change') continue;
    // An earlier-Iteration ID in either the added or removed list is positive
    // evidence: both prove the item was in that Iteration at some point.
    for (const id of e.added ?? []) if (earlierIds.has(id)) evidence.add(id);
    for (const id of e.removed ?? []) if (earlierIds.has(id)) evidence.add(id);
  }
  // (b) earlier Iteration in the current Iteration field value (R17.2).
  for (const id of item.currentIterationIds) if (earlierIds.has(id)) evidence.add(id);

  const fullHistory = historyState === 'full';
  const historyLevel = iterationHistoryLevel(input.capabilities);

  if (evidence.size > 0) {
    // R17.2: `true` regardless of Full_History / capability status.
    // R17.6: count is `partial` when history is not full or capability partial.
    const partialCount = !fullHistory || historyLevel === 'partial';
    return partialCount
      ? { value: known(true), count: evidence.size, countQuality: 'partial' }
      : { value: known(true), count: evidence.size };
  }

  // No evidence: `false` only with Full_History and ITERATION_HISTORY supported
  // (R17.3); otherwise `unknown` and never `false` (R17.4).
  if (fullHistory && historyLevel === 'supported') {
    return { value: known(false), count: 0 };
  }

  return { value: unknown('INSUFFICIENT_ITERATION_HISTORY') };
}
