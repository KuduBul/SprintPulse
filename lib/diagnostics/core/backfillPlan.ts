/**
 * Backfill_Run step planning (flow-experiment-support R16.2, R16.3).
 *
 * Pure: the service persists `entries` and asks this module what to do next, so
 * the decision is the same after any interruption. The rules:
 *  - Iterations are processed in order, one at a time.
 *  - The first entry that is not terminal is the current one.
 *  - A current entry that already names a job is driven, never started again.
 *  - A current entry with no job is started through the refresh operation, which
 *    collapses concurrent or repeated requests to one open job.
 */

export type BackfillEntryState = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface BackfillEntry {
  iterationId: string;
  state: BackfillEntryState;
  jobId?: string;
  snapshotId?: string;
  /** Machine reason code when the Iteration failed or was cancelled. */
  reasonCode?: string;
  /** Source requests the Iteration's job sent, once it is terminal. */
  requests?: number;
  /**
   * Present only when the board has a retro point rule: whether this Iteration
   * is measured at it, or the default moment applied (with the reason).
   */
  retroPoint?: { used: boolean; fallbackReason?: string };
  /** Pull fresh from the source even when a matching published Snapshot exists. */
  repull?: boolean;
}

export type BackfillAction =
  | { kind: 'finish' }
  | { kind: 'start'; index: number }
  | { kind: 'drive'; index: number; jobId: string };

const TERMINAL: ReadonlySet<BackfillEntryState> = new Set(['completed', 'failed', 'cancelled']);

export function isTerminalEntry(entry: BackfillEntry): boolean {
  return TERMINAL.has(entry.state);
}

/** Index of the first entry that is not terminal, or `entries.length` when none. */
export function firstOpenIndex(entries: readonly BackfillEntry[]): number {
  const index = entries.findIndex((e) => !isTerminalEntry(e));
  return index === -1 ? entries.length : index;
}

/** What to do next for a run with these persisted entries. */
export function nextBackfillAction(entries: readonly BackfillEntry[]): BackfillAction {
  const index = firstOpenIndex(entries);
  const entry = entries[index];
  if (!entry) return { kind: 'finish' };
  if (entry.jobId !== undefined) return { kind: 'drive', index, jobId: entry.jobId };
  return { kind: 'start', index };
}

/** Run status once every entry is terminal: `failed` only when none completed. */
export function finalRunStatus(entries: readonly BackfillEntry[]): 'completed' | 'failed' {
  return entries.length > 0 && entries.every((e) => e.state === 'failed') ? 'failed' : 'completed';
}

/** Terminal Extraction_Job states the planner understands. */
export type JobOutcomeState = 'completed' | 'failed' | 'cancelled';

/** Entry fields for a terminal job. */
export function entryFromJobOutcome(
  entry: BackfillEntry,
  outcome: {
    state: JobOutcomeState;
    snapshotId: string | null;
    failureReason: string | null;
    requests: number;
  },
): BackfillEntry {
  const base: BackfillEntry = { ...entry, requests: outcome.requests };
  if (outcome.state === 'completed') {
    return {
      ...base,
      state: 'completed',
      ...(outcome.snapshotId !== null ? { snapshotId: outcome.snapshotId } : {}),
    };
  }
  return {
    ...base,
    state: outcome.state === 'cancelled' ? 'cancelled' : 'failed',
    reasonCode: outcome.failureReason ?? (outcome.state === 'cancelled' ? 'JOB_CANCELLED' : 'JOB_FAILED'),
  };
}
