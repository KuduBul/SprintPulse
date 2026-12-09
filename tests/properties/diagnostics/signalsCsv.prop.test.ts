/**
 * Property tests for the Discussion signals CSV reader (flow-experiment-support R22).
 *
 *  - Property FX-P17: CSV round-trip. Writing any list of records and parsing
 *    the result returns the same records, including quotes, commas, CR and LF.
 *  - Property FX-P18: ignored columns never reach the rows.
 *
 * Reference model: the independent writer `writeCsvRecords` (every field
 * quoted, `"` doubled). Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  REQUIRED_COLUMNS,
  parseCsvRecords,
  parseSignalsCsv,
  writeCsvRecords,
} from '@/lib/diagnostics/signals/parseSignalsCsv';

/** Arbitrary Unicode with a bias toward the characters that matter to CSV. */
const fieldArb = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.stringMatching(/^[a-z"',\r\n =+@-]{0,40}$/),
  fc.constantFrom('', '""', ',', '\r\n', '\n', '\r', '"', '\uFEFF', '=1+1', 'ünḯcödé 日本語 😀'),
);
const recordArb = fc.array(fieldArb, { minLength: 1, maxLength: 6 });
const limits = { maxRecords: 1000, maxFieldChars: 4000 };

describe('FX-P17: CSV round-trip', () => {
  it.each([['CRLF', '\r\n'], ['LF', '\n']])('write then parse returns the same records (%s)', (_name, eol) => {
    fc.assert(
      fc.property(fc.array(recordArb, { minLength: 1, maxLength: 12 }), (records) => {
        const parsed = parseCsvRecords(writeCsvRecords(records, eol), limits);
        expect(parsed).toEqual({ ok: true, records });
      }),
      { numRuns: 300 },
    );
  });

  it('a trailing line end does not add a record', () => {
    fc.assert(
      fc.property(fc.array(recordArb, { minLength: 1, maxLength: 6 }), (records) => {
        const parsed = parseCsvRecords(`${writeCsvRecords(records)}\r\n`, limits);
        expect(parsed).toEqual({ ok: true, records });
      }),
      { numRuns: 100 },
    );
  });
});

describe('FX-P18: ignored columns never reach the rows', () => {
  const SENTINEL = 'IGNORED-VALUE';
  it('keeps required values, drops every other column and lists only its name', () => {
    const signalArb = fc.record({
      key: fieldArb,
      category: fieldArb,
      obs: fieldArb,
      question: fieldArb,
      evidence: fieldArb,
      gap: fieldArb,
    });
    fc.assert(
      fc.property(
        fc.array(signalArb, { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 0, max: 6 }),
        (signals, extraAt) => {
          const header: string[] = [...REQUIRED_COLUMNS];
          header.splice(extraAt, 0, 'Assignee');
          const records = signals.map((s) => {
            const cells = [s.key, s.category, s.obs, s.question, s.evidence, s.gap];
            cells.splice(extraAt, 0, `${SENTINEL}-${cells.length}`);
            return cells;
          });
          const result = parseSignalsCsv(writeCsvRecords([header, ...records]));
          if (!result.ok) throw new Error(result.error.code);
          expect(result.ignoredColumns).toEqual(['Assignee']);
          for (const r of result.rows) expect(JSON.stringify(r)).not.toContain(SENTINEL);
          // Rows that are not entirely blank keep their required values in order.
          const kept = signals.filter((s) =>
            [s.key, s.category, s.obs, s.question, s.evidence, s.gap].some((v) => v.trim() !== ''),
          );
          expect(result.rows.map((r) => [r.observation, r.question, r.evidence, r.gap])).toEqual(
            kept.map((s) => [s.obs, s.question, s.evidence, s.gap]),
          );
        },
      ),
      { numRuns: 200 },
    );
  });
});
