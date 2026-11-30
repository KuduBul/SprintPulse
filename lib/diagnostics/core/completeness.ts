/**
 * Completeness reconciliation and reason-code classification (R14, R15.1–R15.5)
 * — `completeness.ts`.
 *
 * Builds the Completeness_Record for a Snapshot from the referenced Work_Items:
 * their history state, membership state and (optional) reason code. The record
 * answers "how far can this evidence be trusted" with a reconciled, bounded,
 * monotone completeness ratio.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * The `asOf` timestamp is always supplied by the caller (the As_Of_Time chosen
 * by the As_Of_Reconstructor), never read from a clock.
 *
 * Example (synthetic data only):
 *   const record = reconcileCompleteness({
 *     asOf: 1_000,
 *     invalidSnapshot: false,
 *     items: [
 *       { sourceId: 'TST-1', historyState: 'full',    membership: 'member',  reasonCode: null },
 *       { sourceId: 'TST-2', historyState: 'partial', membership: 'unknown', reasonCode: null },
 *       { sourceId: 'TST-3', historyState: 'partial', membership: 'member',  reasonCode: 'DELETED_OR_MOVED' },
 *     ],
 *   });
 *   record.itemsTotal;          // 3
 *   record.itemsWithFullHistory; // 1
 *   record.completenessRatio;    // 0.3333…
 */
import type { CompletenessRecord, HistoryState, ReasonCode } from './types';

// ---------------------------------------------------------------------------
// Reason-code classification (R14.1–R14.4)
// ---------------------------------------------------------------------------

/** Membership classification of a referenced Work_Item, from the Reconstructor. */
export type MembershipState = 'member' | 'unknown';

/** Health status at the time the final retrieval attempt failed (R14.3, R14.4). */
export type ConnectionHealth = 'healthy' | 'degraded' | 'reauthorization_required' | 'unreachable';

/**
 * The raw outcome of the final retrieval attempt for one referenced Work_Item,
 * as observed by the Extraction_Job. `classifyReasonCode` maps this to the
 * stored Reason_Code so the rule lives in one pure place (R14.1–R14.4).
 */
export interface RetrievalOutcome {
  /** HTTP status of the final attempt, or null for a non-HTTP transport error. */
  httpStatus: number | null;
  /** True when the item was retrieved but its current project left the Scope. */
  movedOutOfScope: boolean;
  /** True when the Rate_Limiter's maximum attempt count was exhausted (R14.4). */
  attemptsExhausted: boolean;
  /** Health reported by the Connection health check at failure time (R14.3, R14.4). */
  health: ConnectionHealth;
}

/**
 * Classifies the final retrieval outcome of a referenced Work_Item into a
 * Reason_Code, or `null` when the item was retrieved and stayed in Scope
 * (R14.1–R14.4). The rule order matters:
 *
 * - HTTP 404 (item or any changelog page) → `DELETED_OR_MOVED`: deleted, moved
 *   somewhere unreadable, or not visible. The source returns 404 in all three
 *   cases, so the code does not separate them (R14.1).
 * - retrieved but current project outside the Scope → `MOVED_OUT_OF_SCOPE`;
 *   the item keeps its membership and history state and is still counted by
 *   history under R15.3 (`categorize` falls through for this code), and its
 *   item quality state is `degraded` (R14.2).
 * - HTTP 403 with a `healthy` Connection → `EXCLUDED_PERMISSION` (R14.3).
 * - anything else that still could not be retrieved — attempts exhausted on a
 *   non-404/403 response, or 403 while the Connection is not `healthy` —
 *   → `EXCLUDED_ERROR` (R14.4).
 */
export function classifyReasonCode(outcome: RetrievalOutcome): ReasonCode | null {
  if (outcome.httpStatus === 404) return 'DELETED_OR_MOVED';

  if (outcome.httpStatus === 403) {
    return outcome.health === 'healthy' ? 'EXCLUDED_PERMISSION' : 'EXCLUDED_ERROR';
  }

  // Retrieved successfully but left the Scope: not an exclusion. Counted by its
  // history state (R14.2, R15.3), so `categorize` treats the code like null.
  if (outcome.movedOutOfScope && outcome.httpStatus !== null && outcome.httpStatus < 400) {
    return 'MOVED_OUT_OF_SCOPE';
  }

  // Still unretrievable after the retry limit on a non-404/403 response (R14.4).
  if (outcome.attemptsExhausted) return 'EXCLUDED_ERROR';

  // A clean retrieval with no reason: full participation in the Completeness_Record.
  return null;
}

// ---------------------------------------------------------------------------
// Completeness category assignment (R15.3)
// ---------------------------------------------------------------------------

/** One referenced Work_Item's inputs to the Completeness_Record (R15.1, R15.3). */
export interface ReferencedItem {
  /** Stable source ID; distinctness is enforced on this (R15.1). */
  sourceId: string;
  historyState: HistoryState;
  /** Membership as resolved by the As_Of_Reconstructor (R8.7). */
  membership: MembershipState;
  /** Reason_Code from the final retrieval attempt, or null (R14.5). */
  reasonCode: ReasonCode | null;
}

/** The five mutually exclusive Completeness_Record categories (R15.3). */
export type CompletenessCategory =
  | 'items_excluded_permission'
  | 'items_excluded_error'
  | 'items_deleted_or_moved'
  | 'items_with_full_history'
  | 'items_with_partial_history';

/**
 * Assigns a referenced Work_Item to exactly one category, using the first rule
 * that matches in the fixed R15.3 order:
 *   1. `EXCLUDED_PERMISSION` → `items_excluded_permission`
 *   2. `EXCLUDED_ERROR`      → `items_excluded_error`
 *   3. `DELETED_OR_MOVED`    → `items_deleted_or_moved`
 *   4. Full_History          → `items_with_full_history`
 *   5. anything else         → `items_with_partial_history`
 *
 * A Work_Item with membership `unknown`, or with reason code
 * `MOVED_OUT_OF_SCOPE`, falls through to rules 4/5 and is categorised by its
 * history state. Because every item maps to exactly one category, the five
 * category counts sum to `items_total` by construction (R15.3 invariant).
 */
export function categorize(item: ReferencedItem): CompletenessCategory {
  switch (item.reasonCode) {
    case 'EXCLUDED_PERMISSION':
      return 'items_excluded_permission';
    case 'EXCLUDED_ERROR':
      return 'items_excluded_error';
    case 'DELETED_OR_MOVED':
      return 'items_deleted_or_moved';
    // 'MOVED_OUT_OF_SCOPE' and null both fall through to history-state rules.
    default:
      return item.historyState === 'full'
        ? 'items_with_full_history'
        : 'items_with_partial_history';
  }
}

// ---------------------------------------------------------------------------
// Reconciliation (R15.1–R15.5)
// ---------------------------------------------------------------------------

/** Inputs to `reconcileCompleteness`. The caller supplies only referenced items. */
export interface CompletenessInput {
  /**
   * Referenced Work_Items only (R14.6): every item whose source ID is in the
   * current Page_Ledger or in the most recent published Snapshot for the same
   * Connection_Scope and Iteration. Items not referenced by the evidence must
   * be left out by the caller; this function counts whatever it is given.
   */
  items: ReferencedItem[];
  /** As_Of_Time, UTC epoch milliseconds (never a clock read). */
  asOf: number;
  /**
   * True when the Snapshot meets an R15.6 `invalid` condition (iteration
   * metadata missing, configuration invalid, or ledger integrity failed). When
   * the referenced set is empty, an invalid Snapshot pins the ratio to 0 while
   * a valid one pins it to 1 (R15.6, R15.13). Defaults to false.
   */
  invalidSnapshot?: boolean;
  /** Whether the record is frozen with a published Snapshot. Defaults to false. */
  frozen?: boolean;
}

/** Number of decimal places the ratio is stored with (R15.2: at least 4). */
const RATIO_DECIMALS = 10;

/** Rounds to a fixed number of places without a locale, staying within [0, 1]. */
function roundRatio(value: number): number {
  const factor = 10 ** RATIO_DECIMALS;
  return Math.round(value * factor) / factor;
}

/**
 * Reconciles the Completeness_Record for a Snapshot from its referenced
 * Work_Items (R14.6, R15.1–R15.5).
 *
 * Reconciliation guarantees, all by construction:
 * - `itemsTotal` = count of distinct source IDs across the referenced set; a
 *   repeated source ID is counted once even if it appears in several input
 *   rows, matching the union-of-sets definition (R15.1). The first occurrence
 *   of a source ID wins.
 * - every counted item lands in exactly one of the five categories via
 *   `categorize`, so the five counts sum to `itemsTotal` (R15.3 invariant).
 * - `completenessRatio = itemsWithFullHistory / itemsTotal` when
 *   `itemsTotal > 0`; otherwise 1 for a valid Snapshot and 0 for an invalid one
 *   (R15.2, R15.6, R15.13). The stored value is rounded to >= 4 decimals; the
 *   caller compares the record's own value against `minCompleteness`.
 * - the ratio always lies in [0, 1]: the numerator is one of the five category
 *   counts and never exceeds the denominator (R15.4).
 * - the ratio is monotone: for a fixed `itemsTotal > 0`, moving one item into
 *   `items_with_full_history` from any other category raises the numerator by
 *   1 and leaves the denominator unchanged, so the ratio cannot decrease
 *   (R15.5).
 */
export function reconcileCompleteness(input: CompletenessInput): CompletenessRecord {
  const { items, asOf, invalidSnapshot = false, frozen = false } = input;

  // Distinct by source ID: the union-of-sets definition counts each Work_Item
  // once even when it belongs to several of the R15.1 input sets. First wins.
  const distinct = new Map<string, ReferencedItem>();
  for (const item of items) {
    if (!distinct.has(item.sourceId)) distinct.set(item.sourceId, item);
  }

  let itemsWithFullHistory = 0;
  let itemsWithPartialHistory = 0;
  let itemsExcludedPermission = 0;
  let itemsExcludedError = 0;
  let itemsDeletedOrMoved = 0;

  for (const item of distinct.values()) {
    switch (categorize(item)) {
      case 'items_with_full_history':
        itemsWithFullHistory += 1;
        break;
      case 'items_with_partial_history':
        itemsWithPartialHistory += 1;
        break;
      case 'items_excluded_permission':
        itemsExcludedPermission += 1;
        break;
      case 'items_excluded_error':
        itemsExcludedError += 1;
        break;
      case 'items_deleted_or_moved':
        itemsDeletedOrMoved += 1;
        break;
    }
  }

  const itemsTotal = distinct.size;

  // R15.2 / R15.6 / R15.13: an empty referenced set is "fully complete" (1) for
  // a valid Snapshot and pinned to 0 for an invalid one.
  const completenessRatio =
    itemsTotal > 0
      ? roundRatio(itemsWithFullHistory / itemsTotal)
      : invalidSnapshot
        ? 0
        : 1;

  return {
    itemsTotal,
    itemsWithFullHistory,
    itemsWithPartialHistory,
    itemsExcludedPermission,
    itemsExcludedError,
    itemsDeletedOrMoved,
    completenessRatio,
    asOf,
    frozen,
  };
}

// ---------------------------------------------------------------------------
// Reconciliation check (R15.3 invariant; used by the publish precondition)
// ---------------------------------------------------------------------------

/**
 * Verifies that a Completeness_Record reconciles: the five category counts sum
 * to `itemsTotal` and the ratio stays within [0, 1] (R15.3, R15.4). Used by the
 * publish precondition (design: PUBLISH checks the Completeness_Record
 * reconciles and equals the staged distinct Work_Item count).
 */
export function reconciles(record: CompletenessRecord): boolean {
  const sum =
    record.itemsWithFullHistory +
    record.itemsWithPartialHistory +
    record.itemsExcludedPermission +
    record.itemsExcludedError +
    record.itemsDeletedOrMoved;
  return (
    sum === record.itemsTotal &&
    record.completenessRatio >= 0 &&
    record.completenessRatio <= 1
  );
}
