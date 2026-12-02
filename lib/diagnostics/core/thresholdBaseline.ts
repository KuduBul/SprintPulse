/**
 * Baseline Iteration selection for `team_percentile` (R23.2, R23.5).
 *
 * Pure. The caller supplies the Iterations of the SAME Scope and the set of Iterations
 * that have a published Evidence_Snapshot; this module only decides which
 * Iterations form the baseline.
 */
import type { IterationSummary } from './types';

function parseMs(iso: string | undefined): number | null {
  if (iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export interface BaselineSelection {
  /** The last N qualifying closed Iterations, newest first. */
  qualifying: IterationSummary[];
  /** The qualifying Iterations that have a published Snapshot, newest first. */
  used: IterationSummary[];
}

/**
 * Select the baseline: closed Iterations of the same Scope whose end time is at
 * or before the selected Iteration's start (R23.5), never the selected
 * Iteration itself. The newest N of them are taken first; those without a
 * published Snapshot are then skipped WITHOUT reaching back to older ones.
 */
export function selectBaselineIterations(
  selected: Pick<IterationSummary, 'id' | 'startTime'>,
  candidates: readonly IterationSummary[],
  count: number,
  publishedIterationIds: ReadonlySet<string>,
): BaselineSelection {
  const selectedStart = parseMs(selected.startTime);
  if (selectedStart === null) return { qualifying: [], used: [] };

  const eligible = candidates
    .filter((it) => it.id !== selected.id && it.state === 'closed')
    .map((it) => ({ it, start: parseMs(it.startTime), end: parseMs(it.endTime) }))
    .filter(
      (c): c is { it: IterationSummary; start: number; end: number } =>
        c.start !== null && c.end !== null && c.end <= selectedStart,
    )
    // Newest first: by end, then start, then id for a total, deterministic order.
    .sort((a, b) => b.end - a.end || b.start - a.start || a.it.id.localeCompare(b.it.id));

  const seen = new Set<string>();
  const unique = eligible.filter((c) => (seen.has(c.it.id) ? false : (seen.add(c.it.id), true)));

  const qualifying = unique.slice(0, Math.max(0, count)).map((c) => c.it);
  return { qualifying, used: qualifying.filter((it) => publishedIterationIds.has(it.id)) };
}
