/**
 * Property FX-P14: no exported CSV cell begins with a formula character
 * (flow-experiment-support task 21.2; R19.3). Synthetic data only.
 *
 * An independent RFC 4180 reader parses the writer's output; every parsed cell
 * must either not start with `=`, `+`, `-`, `@`, tab or carriage return, or
 * be the original text behind a single leading quote.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { EXPORT_COLUMNS, csvCell, toCsv, type ExportDocument, type ExportRow } from '@/lib/diagnostics/core/exportRows';

const NUM_RUNS = 200;

/** Minimal RFC 4180 reader (quoted cells, doubled quotes, CRLF or LF rows). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch === '"' && text.charAt(i + 1) === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text.charAt(i + 1) === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const FORMULA = ['=', '+', '-', '@', '\t', '\r'];

const textArb = fc.oneof(
  fc.string({ maxLength: 20 }),
  fc.tuple(fc.constantFrom(...FORMULA), fc.string({ maxLength: 12 })).map(([lead, rest]) => `${lead}${rest}`),
  fc.constantFrom('=1+1', '+SUM(A1)', '-2', '@A1', '\tcmd', '\rcmd', 'a,b', 'say "hi"', 'line\nbreak', "'=x"),
);

const emptyRow = (): ExportRow =>
  Object.fromEntries(EXPORT_COLUMNS.map((c) => [c, null])) as unknown as ExportRow;

describe('Property FX-P14: CSV safety (R19.3)', () => {
  it('no parsed cell starts with a formula character, and the original text survives behind one quote', () => {
    fc.assert(
      fc.property(fc.array(textArb, { minLength: 1, maxLength: 8 }), (names) => {
        const rows = names.map((name) => ({ ...emptyRow(), iteration_name: name, iteration_id: name }));
        const doc: ExportDocument = { statement: 'This comparison describes team flow, not individual performance', experimentId: 'x', columns: EXPORT_COLUMNS, rows };
        const parsed = parseCsv(toCsv(doc));
        // Header, one row per input, then the statement line.
        expect(parsed).toHaveLength(rows.length + 2);
        const nameIndex = EXPORT_COLUMNS.indexOf('iteration_name');
        parsed.slice(1, -1).forEach((cells, i) => {
          expect(cells).toHaveLength(EXPORT_COLUMNS.length);
          for (const cell of cells) {
            if (cell.length > 0) expect(FORMULA).not.toContain(cell.charAt(0));
          }
          const original = names[i] as string;
          const expected = original.length > 0 && FORMULA.includes(original.charAt(0)) ? `'${original}` : original;
          expect(cells[nameIndex]).toBe(expected);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('writes unknown as empty, numbers as plain digits and null as nothing', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(true)).toBe('true');
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    // A leading carriage return is prefixed and then quoted.
    expect(csvCell('\rx')).toBe("\"'\rx\"");
  });
});
