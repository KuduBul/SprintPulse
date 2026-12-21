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
  SUMMARY_COLUMNS,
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
          if (!result.ok || result.kind !== 'tickets') throw new Error('expected tickets');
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

describe('FX-P21: file kinds round-trip', () => {
  it('summary: writing three columns (and an optional blank-header column) then parsing returns the same points', () => {
    const pointArb = fc.record({ signal: fieldArb, evidence: fieldArb, question: fieldArb });
    fc.assert(
      fc.property(fc.array(pointArb, { minLength: 1, maxLength: 10 }), fc.boolean(), (points, withBlankColumn) => {
        const header: string[] = [...SUMMARY_COLUMNS, ...(withBlankColumn ? [''] : [])];
        const records = points.map((p) => [p.signal, p.evidence, p.question, ...(withBlankColumn ? [''] : [])]);
        const result = parseSignalsCsv(writeCsvRecords([header, ...records]));
        if (!result.ok || result.kind !== 'summary') throw new Error('expected summary');
        expect(result.ignoredColumns).toEqual([]);
        const kept = points.filter((p) => [p.signal, p.evidence, p.question].some((v) => v.trim() !== ''));
        expect(result.rows.map((r) => [r.signal, r.evidence, r.question])).toEqual(
          kept.map((p) => [p.signal, p.evidence, p.question]),
        );
      }),
      { numRuns: 200 },
    );
  });

  it('tickets: the title is read when present, absent otherwise, and the kind is never summary', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ key: fieldArb, title: fieldArb, obs: fieldArb }), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        (items, withTitle) => {
          const header = withTitle ? ['Ticket title', ...REQUIRED_COLUMNS] : [...REQUIRED_COLUMNS];
          const records = items.map((i) => [
            ...(withTitle ? [i.title] : []),
            i.key,
            'Carryover',
            i.obs,
            '',
            '',
            '',
          ]);
          const result = parseSignalsCsv(writeCsvRecords([header, ...records]));
          if (!result.ok || result.kind !== 'tickets') throw new Error('expected tickets');
          expect(result.ignoredColumns).toEqual([]);
          // The category cell is never blank, so no row is skipped.
          const kept = items;
          expect(result.rows).toHaveLength(kept.length);
          result.rows.forEach((row, index) => {
            const item = kept[index];
            expect(row.ticketKey).toBe(item?.key.trim());
            expect(row.observation).toBe(item?.obs);
            expect(row.ticketTitle).toBe(withTitle && item && item.title.trim() !== '' ? item.title.trim() : undefined);
          });
        },
      ),
      { numRuns: 200 },
    );
  });
});
