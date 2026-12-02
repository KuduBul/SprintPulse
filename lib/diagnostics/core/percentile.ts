/**
 * Nearest-rank percentile and time-in-Stage sample collection for the
 * `team_percentile` Threshold_Source (R23.3, R23.4, R23.11–R23.13).
 *
 * This is the THRESHOLD percentile (nearest rank). It is deliberately separate
 * from the Measure percentiles of the flow-experiment spec, which use linear
 * interpolation (see `measures.ts`). Do not share code between the two.
 *
 * Pure: no clock, no I/O, no framework imports.
 */
import { workingDays, type WorkingCalendar } from './workingDays';
import type { FlowEvent, Stage } from './types';

/**
 * Nearest-rank percentile: the sample at rank ⌈P/100 × n⌉ of the ascending
 * order (R23.4). `null` for an empty sample. P is clamped to (0, 100] so the
 * rank always lies in 1..n.
 */
export function nearestRankPercentile(samples: readonly number[], percentile: number): number | null {
  const n = samples.length;
  if (n === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  // Guard float noise (e.g. 0.07 * 100 = 7.000000000000001) before the ceiling.
  const raw = (percentile / 100) * n;
  const rank = Math.ceil(Math.round(raw * 1e9) / 1e9);
  const index = Math.min(n, Math.max(1, rank)) - 1;
  return sorted[index] ?? null;
}

/** The minimal event shape sample collection reads. */
export type StageVisitEvent = Pick<
  FlowEvent,
  'workItemId' | 'type' | 'at' | 'position' | 'fromStage' | 'toStage'
>;

/**
 * Completed time-in-Stage visits, in Working_Days, one sample per visit (R23.3).
 *
 * A visit is completed only when it has both an entering and a leaving
 * `status_change` event. A status change that stays inside the Stage (Stage
 * unchanged) neither enters nor leaves. A visit still open at the end of the
 * events (open at the Snapshot's As_Of_Time) is excluded, as is an initial
 * placement with no entering event. Repeat visits by one Work_Item each count.
 * Only Work_Items in `fullHistoryItemIds` contribute (R23.2). A visit whose
 * duration cannot be computed (invalid calendar) is skipped, never zero.
 */
export function collectStageVisitSamples(
  events: readonly StageVisitEvent[],
  stage: Stage,
  calendar: WorkingCalendar,
  fullHistoryItemIds: ReadonlySet<string>,
): number[] {
  const byItem = new Map<string, StageVisitEvent[]>();
  for (const event of events) {
    if (event.type !== 'status_change') continue;
    if (!fullHistoryItemIds.has(event.workItemId)) continue;
    const list = byItem.get(event.workItemId);
    if (list) list.push(event);
    else byItem.set(event.workItemId, [event]);
  }

  const samples: number[] = [];
  for (const itemEvents of byItem.values()) {
    const ordered = itemEvents
      .map((event, index) => ({ event, index }))
      .sort((a, b) => a.event.at.utcMs - b.event.at.utcMs || a.event.position - b.event.position || a.index - b.index)
      .map(({ event }) => event);

    let enteredAt: number | null = null;
    for (const event of ordered) {
      const entering = event.toStage === stage && event.fromStage !== stage;
      const leaving = event.fromStage === stage && event.toStage !== stage;
      if (entering) {
        enteredAt = event.at.utcMs;
      } else if (leaving && enteredAt !== null) {
        const days = workingDays(enteredAt, Math.max(enteredAt, event.at.utcMs), calendar);
        if (days.known) samples.push(days.value);
        enteredAt = null;
      }
    }
  }
  return samples;
}
