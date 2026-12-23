/**
 * Pure pagination helpers for the Extraction_Job: page-union with cursor-loop
 * detection, deterministic changelog batching, and Full_History / partial
 * classification from Page_Ledger states (R7.1, R7.3, R10.1, R10.2, R10.3,
 * R10.7, R10.8, R10.9, R10.11).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 * - no source-system vocabulary, no I/O, no clock reads, no randomness;
 * - no database client, framework or connector module imports.
 *
 * The caller (the Extraction_Job_Runner / adapter) supplies already-fetched
 * pages and recorded ledger states; these functions decide only what to keep,
 * how to batch, and how to classify. Timestamps, cursors and IDs are opaque
 * strings with no connector meaning attached here.
 */
import type { HistoryState } from './types';

// ---------------------------------------------------------------------------
// Page-union with cursor-loop detection (R7.1, R7.3, R10.1, R10.3, R10.8, R10.9)
// ---------------------------------------------------------------------------

/**
 * One retrieved page in a continuation sequence. Mirrors the connector
 * `Page<T>` shape without importing it (the core must not depend on
 * connectors): `items` are the page's rows, `nextCursor` is the continuation
 * token or `null` on the last page, and `requestCursor` is the cursor that was
 * sent to obtain this page (`null` for the first request).
 */
export interface SequencePage<T> {
  items: readonly T[];
  /** `null` = last page; non-null = continuation cursor for the next request. */
  nextCursor: string | null;
  /** Cursor sent to obtain this page; `null` for the first page. */
  requestCursor: string | null;
}

/** Why a union stopped. `completed` = reached a page with no continuation. */
export type UnionTermination = 'completed' | 'cursor_loop';

export interface UnionResult<T> {
  /** Union of every accepted page's items, in page order, each kept once. */
  items: T[];
  /** How the sequence ended; `cursor_loop` marks a Page_Ledger failure (R10.9). */
  termination: UnionTermination;
  /**
   * The repeated continuation cursor that triggered loop detection, else null.
   * This is the cursor whose re-use the runner records as `failed`/`CURSOR_LOOP`.
   */
  loopCursor: string | null;
  /** Number of pages accepted into the union (the loop page is not accepted). */
  pagesAccepted: number;
}

/**
 * Identity by which items are de-duplicated across pages. Defaults to the item
 * itself (reference / value identity), matching a source that never repeats a
 * row. Supply a key extractor (e.g. a source ID) when overlap is possible.
 */
export type ItemKey<T> = (item: T) => string;

/**
 * Fold a continuation sequence into the union of its items, stopping on the
 * first page with no continuation cursor, and terminating as a failure if a
 * continuation cursor repeats within the sequence.
 *
 * Union semantics (R7.1, R7.3, R10.1, R10.3, R10.8):
 * - pages are consumed in order; items are appended in page order;
 * - each distinct item (by {@link ItemKey}) is kept exactly once — a later
 *   page repeating an earlier item does not duplicate it;
 * - an empty first page with `nextCursor: null` yields an empty union and
 *   `completed` (the zero-items, no-token first response of R10.1).
 *
 * Cursor-loop detection (R10.9): before accepting a page, its `requestCursor`
 * (the cursor that was *used* to fetch it) is checked against the set of
 * continuation cursors already seen leading into earlier pages. A continuation
 * cursor that the sequence has already followed is a loop: the function stops
 * without accepting that page, reports `termination: 'cursor_loop'` and names
 * the offending cursor in `loopCursor`. The runner records that page as
 * `failed` with `CURSOR_LOOP` and applies failure handling (R10.10/R10.11).
 *
 * A sequence that ends naturally (a page whose `nextCursor` is `null`) returns
 * `termination: 'completed'`.
 *
 * This function is total and order-faithful: the same pages in the same order
 * always produce the same union and termination (R10.8, D1).
 *
 * @param pages - Retrieved pages in request order.
 * @param key - Optional item identity for de-duplication; defaults to identity.
 * @returns The de-duplicated union, how it terminated, and any loop cursor.
 */
export function unionPages<T>(
  pages: readonly SequencePage<T>[],
  key?: ItemKey<T>,
): UnionResult<T> {
  const items: T[] = [];
  const seenItemKeys = new Set<string>();
  // Continuation cursors the sequence has already followed into a page.
  const followedCursors = new Set<string>();

  const keyOf: ItemKey<T> =
    key ?? ((item) => (typeof item === 'string' ? item : JSON.stringify(item)));

  let pagesAccepted = 0;

  for (const page of pages) {
    // R10.9: the cursor used to fetch this page was already followed earlier in
    // the sequence — a loop. Stop before accepting it; the runner marks it failed.
    if (page.requestCursor !== null && followedCursors.has(page.requestCursor)) {
      return {
        items,
        termination: 'cursor_loop',
        loopCursor: page.requestCursor,
        pagesAccepted,
      };
    }

    // Accept the page: append its not-yet-seen items exactly once (R10.8).
    for (const item of page.items) {
      const k = keyOf(item);
      if (seenItemKeys.has(k)) continue;
      seenItemKeys.add(k);
      items.push(item);
    }
    pagesAccepted += 1;

    // R10.1/R10.3: a page with no continuation cursor is the last page.
    if (page.nextCursor === null) {
      return { items, termination: 'completed', loopCursor: null, pagesAccepted };
    }

    // Record the continuation we are about to follow, to detect a later repeat.
    followedCursors.add(page.nextCursor);
  }

  // Ran out of supplied pages without a terminal (null-cursor) page. Treated as
  // completed over the pages given; the runner drives further requests upstream.
  return { items, termination: 'completed', loopCursor: null, pagesAccepted };
}

// ---------------------------------------------------------------------------
// Deterministic changelog batching (R10.2)
// ---------------------------------------------------------------------------

/**
 * Inclusive bounds on a changelog batch size (R10.2).
 *
 * The default is deliberately small: one bulk changelog request for a busy
 * board's 500 tickets can take Jira longer than the 60 s serverless function
 * limit, and a request that never fits is retried with the same batch forever.
 * 50 keeps each request well inside the limit; replay determinism is unchanged.
 */
export const MIN_BATCH_SIZE = 25;
export const MAX_BATCH_SIZE = 500;
export const DEFAULT_BATCH_SIZE = 50;

/**
 * Split Work_Item source IDs into deterministic changelog batches (R10.2).
 *
 * The IDs are de-duplicated and sorted ascending first, so the same input set
 * in any order always yields the same batches — a replay rebuilds identical
 * `hist:bulk:{batchNo}` sequences (design "Page plan and ledger", R11.10).
 *
 * Batch size is clamped to `[MIN_BATCH_SIZE, MAX_BATCH_SIZE]` (default 50).
 * Each batch except possibly the last holds exactly `size` IDs; the final
 * batch holds the remainder, so 1–50 IDs produce a single batch by default (R10.2). An
 * empty ID set yields no batches.
 *
 * @param ids - Work_Item source IDs (any order, duplicates tolerated).
 * @param size - Desired batch size; clamped to [25, 500]. Defaults to 50.
 * @returns Batches of sorted IDs, in order; every batch has 1..size IDs.
 */
export function batchChangelogIds(
  ids: readonly string[],
  size: number = DEFAULT_BATCH_SIZE,
): string[][] {
  const batchSize = clampBatchSize(size);

  // De-duplicate then sort ascending for a stable, replay-identical plan.
  const sorted = Array.from(new Set(ids)).sort(compareIds);

  const batches: string[][] = [];
  for (let i = 0; i < sorted.length; i += batchSize) {
    batches.push(sorted.slice(i, i + batchSize));
  }
  return batches;
}

/** Clamp a requested batch size into the configured [25, 500] window (R10.2). */
export function clampBatchSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_BATCH_SIZE;
  const floored = Math.floor(size);
  if (floored < MIN_BATCH_SIZE) return MIN_BATCH_SIZE;
  if (floored > MAX_BATCH_SIZE) return MAX_BATCH_SIZE;
  return floored;
}

/** Total order on ID strings used for batch determinism (lexicographic). */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// History classification from ledger states (R7.3, R10.7, R10.11)
// ---------------------------------------------------------------------------

/** Completion status recorded on a Page_Ledger entry (R10.6). */
export type LedgerPageStatus = 'pending' | 'completed' | 'failed';

/**
 * The slice of a Page_Ledger entry that history classification reads. One entry
 * per changelog page for a single Work_Item, in request order.
 */
export interface LedgerPageState {
  /** Completion status recorded for the page (R10.6). */
  status: LedgerPageStatus;
  /**
   * Response continuation cursor for the page: `null` when the source reported
   * no further pages. Only meaningful for `completed` pages (R10.7).
   */
  responseCursor: string | null;
}

/** How a Work_Item's changelog history classifies, with the deciding reason. */
export interface HistoryClassification {
  /** Full_History (`full`) only when every page completed and the last closed. */
  state: HistoryState;
  /**
   * Set only when `state` is `partial` or the item is excluded: the first
   * ledger condition that prevented Full_History.
   */
  reason?: HistoryClassificationReason;
  /**
   * True when no page completed (or the item's identity was never retrieved):
   * the caller counts this as `excluded_error`, never as history (R10.11).
   */
  excludedError: boolean;
}

export type HistoryClassificationReason =
  /** No changelog page completed for the Work_Item (R10.11 → excluded_error). */
  | 'NO_COMPLETED_PAGE'
  /** A failed (or still pending) page follows at least one completed page (R10.11). */
  | 'FAILED_AFTER_COMPLETE'
  /** Every page completed but the last still carries a response cursor (R10.7). */
  | 'OPEN_LAST_CURSOR';

/**
 * Classify one Work_Item's changelog history from its Page_Ledger pages, in
 * request order (R7.3, R10.7, R10.11).
 *
 * Full_History (`full`) requires BOTH conditions of R10.7:
 * 1. every changelog page for the Work_Item is recorded `completed`; and
 * 2. the last of those pages has no response cursor (the sequence closed).
 *
 * Otherwise the result is `partial` or an `excluded_error`, decided in this
 * precedence so the reason reported is the earliest blocking condition:
 *
 * - **No completed page** (`NO_COMPLETED_PAGE`): if no page completed — because
 *   every page failed/pended, or the ledger is empty (the item's identity was
 *   never retrieved) — the item is `excluded_error`, never history (R10.11).
 * - **Failed pages after complete pages** (`FAILED_AFTER_COMPLETE`): if at
 *   least one page completed but a later page is `failed` (or still `pending`),
 *   the history is `partial`, not full (R10.11). This is the explicit
 *   "failed pages after complete pages" rule: a trailing failure downgrades an
 *   otherwise-complete prefix to partial rather than letting it pass as full.
 * - **Open last cursor** (`OPEN_LAST_CURSOR`): if every page completed but the
 *   last completed page still carries a `responseCursor`, pagination never
 *   reached the end, so the history is `partial` (R10.7).
 *
 * The function is pure and deterministic over the page list (D1).
 *
 * @param pages - This Work_Item's ledger pages, in request order.
 * @returns The history classification and the deciding reason.
 */
export function classifyHistory(
  pages: readonly LedgerPageState[],
): HistoryClassification {
  const completedCount = pages.reduce(
    (n, p) => (p.status === 'completed' ? n + 1 : n),
    0,
  );

  // R10.11: no completed page at all (including an empty ledger) → excluded_error.
  if (completedCount === 0) {
    return { state: 'partial', reason: 'NO_COMPLETED_PAGE', excludedError: true };
  }

  // R10.11: any non-completed page that falls *after* a completed page makes the
  // history partial — the "failed pages after complete pages" rule. A pending
  // page in that position is likewise not-yet-complete, so it downgrades too.
  let sawCompleted = false;
  for (const page of pages) {
    if (page.status === 'completed') {
      sawCompleted = true;
      continue;
    }
    if (sawCompleted) {
      return { state: 'partial', reason: 'FAILED_AFTER_COMPLETE', excludedError: false };
    }
  }

  // Every page completed (no non-completed page followed a completed one, and
  // completedCount > 0 means there are no non-completed pages at all here).
  // R10.7 second condition: the last page must have closed the sequence.
  const last = pages[pages.length - 1];
  if (last !== undefined && last.responseCursor !== null) {
    return { state: 'partial', reason: 'OPEN_LAST_CURSOR', excludedError: false };
  }

  // Both R10.7 conditions hold: Full_History.
  return { state: 'full', excludedError: false };
}

/**
 * Convenience predicate: `true` only for Full_History (R7.3, R10.7). Equivalent
 * to `classifyHistory(pages).state === 'full'`.
 */
export function isFullHistory(pages: readonly LedgerPageState[]): boolean {
  return classifyHistory(pages).state === 'full';
}
