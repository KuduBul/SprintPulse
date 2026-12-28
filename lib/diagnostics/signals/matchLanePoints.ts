/**
 * Matches retro lanes to discussion points (summary rows) by the Signal name.
 *
 * A lane title is the Signal name, cut to 100 characters with a trailing "…" when it
 * was longer. So a title matches a point when the whole text is equal (ignoring case
 * and spacing), or, for a cut title, when the Signal starts with the text before the "…".
 * Pure and browser-side: the points never leave the facilitator's tab.
 */
import type { SummaryRow } from '@/lib/diagnostics/signals/parseSignalsCsv';

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function matchLaneToPoint(
  laneTitle: string,
  points: readonly SummaryRow[],
): SummaryRow | null {
  const title = normalize(laneTitle);
  if (title === '') return null;
  const exact = points.find((point) => normalize(point.signal) === title);
  if (exact) return exact;
  if (title.endsWith('…')) {
    const base = title.slice(0, -1).trim();
    if (base.length >= 10) {
      return points.find((point) => normalize(point.signal).startsWith(base)) ?? null;
    }
  }
  return null;
}
