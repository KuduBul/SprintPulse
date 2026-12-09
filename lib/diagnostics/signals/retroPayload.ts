/**
 * Builds the ONLY data that "Start retro from these signals" sends to the server
 * (flow-experiment-support R22): validated ticket keys grouped under the fixed
 * category names. No observation, question, evidence, data gap, raw category
 * text or file name is read here. Pure, no I/O.
 */
import {
  SIGNAL_CATEGORIES,
  TICKET_KEY_PATTERN,
  type SignalCategory,
} from './categories';
import type { SignalRow } from './parseSignalsCsv';

/** Server limit: total ticket keys in one request (mirrors lib/validators/discussionRetro.ts). */
export const MAX_RETRO_KEYS = 500;

export interface RetroCategoryPayload {
  category: SignalCategory;
  ticketKeys: string[];
}

export interface RetroPayloadResult {
  categories: RetroCategoryPayload[];
  /** Distinct (category, key) pairs, i.e. cards to be created. */
  cardCount: number;
  /** Rows skipped because the ticket key was blank or not a valid Jira key. */
  skippedRows: number;
  tooMany: boolean;
}

/** Reads only `ticketKey` and `category` from each row. */
export function buildRetroPayload(rows: readonly Pick<SignalRow, 'ticketKey' | 'category'>[]): RetroPayloadResult {
  const byCategory = new Map<SignalCategory, Set<string>>();
  let skippedRows = 0;
  for (const row of rows) {
    if (!TICKET_KEY_PATTERN.test(row.ticketKey)) {
      skippedRows += 1;
      continue;
    }
    // Never forward a raw value: anything outside the fixed list is "Other".
    const category: SignalCategory = SIGNAL_CATEGORIES.includes(row.category) ? row.category : 'Other';
    const keys = byCategory.get(category) ?? new Set<string>();
    keys.add(row.ticketKey);
    byCategory.set(category, keys);
  }
  const categories = SIGNAL_CATEGORIES.flatMap((category) => {
    const keys = byCategory.get(category);
    return keys ? [{ category, ticketKeys: [...keys] }] : [];
  });
  const cardCount = categories.reduce((n, c) => n + c.ticketKeys.length, 0);
  return { categories, cardCount, skippedRows, tooMany: cardCount > MAX_RETRO_KEYS };
}
