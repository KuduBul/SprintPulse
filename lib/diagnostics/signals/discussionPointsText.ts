/**
 * Formats the retrospective summary's discussion points for pasting into a
 * retro board as cards: ONE LINE PER POINT, "<Signal>: <Question for the team>".
 *
 * Pure and browser-side. The result goes to the user's clipboard only (the same
 * data policy as the rest of the Discussion signals page: nothing is sent,
 * saved or logged). Evidence is left out on purpose: it is the long, detailed
 * column, and the facilitator keeps it on screen while the team discusses.
 */
import type { SummaryRow } from '@/lib/diagnostics/signals/parseSignalsCsv';
import { MAX_LANES, fitLaneTitle } from '@/lib/utils/retroLanes';

/** A SprintPulse retro card holds at most 500 characters; stay safely under it. */
export const MAX_CARD_CHARACTERS = 480;

export interface DiscussionPointsText {
  /** One point per line, joined with "\n". Empty when there are no points. */
  text: string;
  /** Number of lines written. */
  count: number;
  /** Number of lines shortened to fit a card. */
  shortened: number;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function fit(line: string): { line: string; shortened: boolean } {
  if (line.length <= MAX_CARD_CHARACTERS) return { line, shortened: false };
  // Cut on a word boundary where possible, then mark the cut.
  const cut = line.slice(0, MAX_CARD_CHARACTERS - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace > MAX_CARD_CHARACTERS * 0.6 ? cut.slice(0, lastSpace) : cut;
  return { line: `${base}…`, shortened: true };
}

export function buildDiscussionPointsText(
  rows: readonly Pick<SummaryRow, 'signal' | 'question'>[],
): DiscussionPointsText {
  const lines: string[] = [];
  let shortened = 0;
  for (const row of rows) {
    const signal = oneLine(row.signal);
    const question = oneLine(row.question);
    const joined = signal && question ? `${signal}: ${question}` : signal || question;
    if (joined === '') continue;
    const fitted = fit(joined);
    if (fitted.shortened) shortened += 1;
    lines.push(fitted.line);
  }
  return { text: lines.join('\n'), count: lines.length, shortened };
}

export interface LaneTitlesText {
  /** One lane title per line, joined with "\n". Empty when there are none. */
  text: string;
  /** Number of lane titles written (at most MAX_LANES). */
  count: number;
  /** Titles shortened to fit a lane. */
  shortened: number;
  /** Points left out because a retro has at most MAX_LANES lanes. */
  omitted: number;
}

/**
 * Formats the discussion points as retro LANE TITLES: the short signal name only,
 * one per line, at most 100 characters each and at most 8 lines. The question and
 * the evidence stay on screen for the facilitator. Repeated signals are written once.
 */
export function buildLaneTitlesText(
  rows: readonly Pick<SummaryRow, 'signal' | 'question'>[],
): LaneTitlesText {
  const titles: string[] = [];
  const seen = new Set<string>();
  let shortened = 0;
  let omitted = 0;
  for (const row of rows) {
    const raw = oneLine(row.signal) || oneLine(row.question);
    if (raw === '' || seen.has(raw)) continue;
    seen.add(raw);
    if (titles.length >= MAX_LANES) {
      omitted += 1;
      continue;
    }
    const fitted = fitLaneTitle(raw);
    if (fitted.shortened) shortened += 1;
    titles.push(fitted.title);
  }
  return { text: titles.join('\n'), count: titles.length, shortened, omitted };
}
