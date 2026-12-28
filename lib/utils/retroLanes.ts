/**
 * Limits and helpers for retro lane titles. A retro lane title holds at most 100
 * characters and a retro has at most 12 lanes (see lib/validators/schemas.ts).
 */
export const MAX_LANE_CHARACTERS = 100;
export const MAX_LANES = 12;

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Cuts a title to the lane limit on a word boundary where possible and marks the cut. */
export function fitLaneTitle(title: string): { title: string; shortened: boolean } {
  if (title.length <= MAX_LANE_CHARACTERS) return { title, shortened: false };
  const cut = title.slice(0, MAX_LANE_CHARACTERS - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > MAX_LANE_CHARACTERS * 0.6 ? cut.slice(0, lastSpace) : cut;
  return { title: `${base}…`, shortened: true };
}

/**
 * Splits pasted text into lane titles: one per non-empty line, each cut to the lane
 * limit, at most MAX_LANES. Used when several lines are pasted into one lane field.
 */
export function splitPastedLaneTitles(pasted: string): string[] {
  return pasted
    .split(/\r?\n/)
    .map((line) => oneLine(line))
    .filter((line) => line !== '')
    .slice(0, MAX_LANES)
    .map((line) => fitLaneTitle(line).title);
}
