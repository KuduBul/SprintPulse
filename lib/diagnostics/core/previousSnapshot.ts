/**
 * Previous_Published_Snapshot selection (R27.13, R28.10, R28.11).
 *
 * Pure. Among the PUBLISHED Evidence_Snapshots of one Connection_Scope, the
 * previous one is the highest-revision Snapshot of the Iteration whose start
 * time is the latest start strictly earlier than the current Iteration's start.
 * The Iteration itself is never its own previous, so every revision created by
 * a re-pull of an Iteration selects the same previous Snapshot.
 */

export interface PublishedSnapshotRef {
  id: string;
  iterationId: string;
  /** Iteration start, UTC ms; `null` when the Iteration has no start. */
  iterationStartMs: number | null;
  /** Published revision (>= 1). */
  revision: number;
}

export function selectPreviousPublishedSnapshot(
  current: { iterationId: string; iterationStartMs: number | null },
  published: readonly PublishedSnapshotRef[],
): PublishedSnapshotRef | null {
  const currentStart = current.iterationStartMs;
  if (currentStart === null || !Number.isFinite(currentStart)) return null;

  let best: PublishedSnapshotRef | null = null;
  for (const candidate of published) {
    const start = candidate.iterationStartMs;
    if (start === null || !Number.isFinite(start) || start >= currentStart) continue;
    if (candidate.iterationId === current.iterationId) continue;
    if (best === null) {
      best = candidate;
      continue;
    }
    const bestStart = best.iterationStartMs as number;
    if (start > bestStart) best = candidate;
    else if (start === bestStart) {
      // Same start for different Iterations: lowest Iteration ID wins (stable),
      // then the highest revision of that Iteration.
      const byIteration = candidate.iterationId.localeCompare(best.iterationId);
      if (byIteration < 0 || (byIteration === 0 && candidate.revision > best.revision)) best = candidate;
    }
  }
  return best;
}
