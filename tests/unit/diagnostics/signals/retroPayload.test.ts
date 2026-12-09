import { describe, it, expect } from 'vitest';
import { buildRetroPayload, MAX_RETRO_KEYS } from '@/lib/diagnostics/signals/retroPayload';
import type { SignalRow } from '@/lib/diagnostics/signals/parseSignalsCsv';

const row = (ticketKey: string, category: SignalRow['category'] | string, n = 1): SignalRow => ({
  rowNumber: n,
  ticketKey,
  categoryRaw: 'RAW-CATEGORY-TEXT',
  category: category as SignalRow['category'],
  isKnownCategory: true,
  observation: 'SENTINEL-OBS',
  question: 'SENTINEL-Q',
  evidence: 'SENTINEL-EVIDENCE',
  gap: 'SENTINEL-GAP',
});

describe('buildRetroPayload', () => {
  it('groups distinct valid keys by category in the fixed order and ignores all text', () => {
    const result = buildRetroPayload([
      row('TST-3', 'Other'),
      row('TST-1', 'Carryover'),
      row('TST-1', 'Carryover'),
      row('TST-2', 'Carryover'),
      row('TST-1', 'Cancellation'),
    ]);
    expect(result.categories).toEqual([
      { category: 'Carryover', ticketKeys: ['TST-1', 'TST-2'] },
      { category: 'Cancellation', ticketKeys: ['TST-1'] },
      { category: 'Other', ticketKeys: ['TST-3'] },
    ]);
    expect(result.cardCount).toBe(4);
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL|RAW-CATEGORY/);
  });

  it('skips blank and invalid keys and maps an unknown category to Other', () => {
    const result = buildRetroPayload([row('', 'Carryover'), row('not a key', 'Carryover'), row('TST-4', 'invented')]);
    expect(result.skippedRows).toBe(2);
    expect(result.categories).toEqual([{ category: 'Other', ticketKeys: ['TST-4'] }]);
  });

  it('flags more than the server limit', () => {
    const rows = Array.from({ length: MAX_RETRO_KEYS + 1 }, (_, i) => row(`TST-${i + 1}`, 'Carryover', i));
    expect(buildRetroPayload(rows).tooMany).toBe(true);
  });
});
