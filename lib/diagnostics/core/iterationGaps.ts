/**
 * Iteration gaps in a Snapshot series (R28.7). Pure and derived on read: a gap
 * is never stored on a Snapshot.
 *
 * The series is the published Snapshots of one Connection_Scope, one entry per
 * Iteration (extra revisions of the same Iteration collapse), ordered by
 * Iteration start. A gap exists between two consecutive entries when one or
 * more closed Iterations start strictly between their starts and have no
 * published Snapshot.
 */

export interface SeriesSnapshot {
  iterationId: string;
  /** Iteration start, UTC ms. Entries without a start cannot be placed in the series. */
  startMs: number | null;
}

export interface ClosedIteration {
  id: string;
  name: string;
  startMs: number | null;
}

export interface IterationGap {
  /** The later entry of the consecutive pair; the gap lies before it. */
  beforeIterationId: string;
  /** Closed Iterations with no published Snapshot, ascending by start. */
  missing: { id: string; name: string }[];
}

export function deriveIterationGaps(
  snapshots: readonly SeriesSnapshot[],
  closedIterations: readonly ClosedIteration[],
): IterationGap[] {
  const published = new Set(snapshots.map((s) => s.iterationId));

  const seen = new Set<string>();
  const series: { iterationId: string; startMs: number }[] = [];
  for (const s of snapshots) {
    if (s.startMs === null || !Number.isFinite(s.startMs) || seen.has(s.iterationId)) continue;
    seen.add(s.iterationId);
    series.push({ iterationId: s.iterationId, startMs: s.startMs });
  }
  series.sort((a, b) => a.startMs - b.startMs || a.iterationId.localeCompare(b.iterationId));

  const unpublished = closedIterations
    .filter(
      (c): c is ClosedIteration & { startMs: number } =>
        c.startMs !== null && Number.isFinite(c.startMs) && !published.has(c.id),
    )
    .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));

  const gaps: IterationGap[] = [];
  for (let i = 1; i < series.length; i += 1) {
    const earlier = series[i - 1]!.startMs;
    const later = series[i]!.startMs;
    const missing = unpublished
      .filter((c) => c.startMs > earlier && c.startMs < later)
      .map((c) => ({ id: c.id, name: c.name }));
    if (missing.length > 0) gaps.push({ beforeIterationId: series[i]!.iterationId, missing });
  }
  return gaps;
}
