/**
 * Pure reader for the "Discussion signals" CSV (flow-experiment-support R22).
 *
 * Runs in the browser on text read with the File API. It performs no I/O, keeps
 * nothing between calls, and never puts file content in an error message.
 * Columns other than the six required ones are dropped as each row is built;
 * only their NAMES are returned, so the page can say what it ignored.
 */
import { SIGNAL_CATEGORIES, matchCategory, type SignalCategory } from './categories';

export const REQUIRED_COLUMNS = [
  'Ticket key',
  'Signal category',
  'Factual observation',
  'Discussion question',
  'Evidence fields or values',
  'Uncertainty or data gap',
] as const;

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_DATA_ROWS = 2000;
export const MAX_FIELD_CHARS = 4000;

export interface SignalRow {
  /** 1-based data row number (the header is not counted). */
  rowNumber: number;
  ticketKey: string;
  /** The category text exactly as written in the file. */
  categoryRaw: string;
  /** Matched category, or "Other" when the value is not in the fixed list. */
  category: SignalCategory;
  isKnownCategory: boolean;
  observation: string;
  question: string;
  evidence: string;
  gap: string;
}

export type SignalsParseErrorCode =
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'TOO_MANY_ROWS'
  | 'FIELD_TOO_LONG'
  | 'UNTERMINATED_QUOTE'
  | 'MISSING_COLUMN';

export interface SignalsParseError {
  code: SignalsParseErrorCode;
  /** Names limits, columns and row numbers only. Never quotes file content. */
  message: string;
  /** For MISSING_COLUMN: the required column names that were not found. */
  missingColumns?: string[];
}

export type SignalsParseResult =
  | { ok: true; rows: SignalRow[]; ignoredColumns: string[] }
  | { ok: false; error: SignalsParseError };

// ---------------------------------------------------------------------------
// RFC 4180 records
// ---------------------------------------------------------------------------

export interface CsvLimits {
  maxRecords: number;
  maxFieldChars: number;
}

export type CsvRecordsResult =
  | { ok: true; records: string[][] }
  | {
      ok: false;
      code: 'TOO_MANY_ROWS' | 'FIELD_TOO_LONG' | 'UNTERMINATED_QUOTE';
      /** 1-based record number where the problem was found. */
      record: number;
    };

/**
 * Splits CSV text into records of fields.
 *
 * - Quoted fields may hold commas, CR, LF and doubled quotes.
 * - Records end at CRLF, LF or a lone CR outside quotes.
 * - A completely empty unquoted line is skipped; a quoted empty field is kept.
 * - A quote in the middle of an unquoted field, or text after a closing quote,
 *   is kept literally (lenient on input).
 * - `maxRecords` counts all records including the header.
 */
export function parseCsvRecords(text: string, limits: CsvLimits): CsvRecordsResult {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  /** True once the current record has any character, so empty lines can be skipped. */
  let recordStarted = false;
  let i = 0;
  const n = text.length;

  const fieldTooLong = (): CsvRecordsResult => ({
    ok: false,
    code: 'FIELD_TOO_LONG',
    record: records.length + 1,
  });

  const endRecord = (): CsvRecordsResult | null => {
    if (recordStarted) {
      record.push(field);
      records.push(record);
      if (records.length > limits.maxRecords) {
        return { ok: false, code: 'TOO_MANY_ROWS', record: records.length };
      }
    }
    record = [];
    field = '';
    recordStarted = false;
    return null;
  };

  while (i < n) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      if (field.length > limits.maxFieldChars) return fieldTooLong();
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      recordStarted = true;
      i += 1;
    } else if (ch === ',') {
      record.push(field);
      field = '';
      recordStarted = true;
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text.charAt(i + 1) === '\n') i += 1;
      i += 1;
      const stop = endRecord();
      if (stop) return stop;
    } else {
      field += ch;
      recordStarted = true;
      i += 1;
      if (field.length > limits.maxFieldChars) return fieldTooLong();
    }
  }
  if (inQuotes) return { ok: false, code: 'UNTERMINATED_QUOTE', record: records.length + 1 };
  const stop = endRecord();
  if (stop) return stop;
  return { ok: true, records };
}

/** Writes records with every field quoted and `"` doubled. Used by tests and exports. */
export function writeCsvRecords(records: readonly (readonly string[])[], eol = '\r\n'): string {
  return records
    .map((r) => r.map((f) => `"${f.replace(/"/g, '""')}"`).join(','))
    .join(eol);
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

function fail(error: SignalsParseError): SignalsParseResult {
  return { ok: false, error };
}

function normaliseHeader(cell: string): string {
  return cell.replace(/^\uFEFF/, '').trim().toLowerCase();
}

/**
 * Parses the Discussion signals CSV text.
 *
 * `byteLength` is the file size from the File API; when absent, the text length
 * (a lower bound of the byte size) is checked instead.
 */
export function parseSignalsCsv(text: string, options: { byteLength?: number } = {}): SignalsParseResult {
  const size = options.byteLength ?? text.length;
  if (size > MAX_FILE_BYTES) {
    return fail({ code: 'FILE_TOO_LARGE', message: 'The file is larger than 2 MB. Open a smaller file.' });
  }
  const parsed = parseCsvRecords(text.replace(/^\uFEFF/, ''), {
    // One more than the data-row limit: the header is a record too.
    maxRecords: MAX_DATA_ROWS + 1,
    maxFieldChars: MAX_FIELD_CHARS,
  });
  if (!parsed.ok) {
    switch (parsed.code) {
      case 'TOO_MANY_ROWS':
        return fail({
          code: 'TOO_MANY_ROWS',
          message: 'The file has more than 2,000 data rows. Open a smaller file.',
        });
      case 'FIELD_TOO_LONG':
        return fail({
          code: 'FIELD_TOO_LONG',
          message: `A field in ${
            parsed.record <= 1 ? 'the header row' : `data row ${parsed.record - 1}`
          } is longer than 4,000 characters.`,
        });
      case 'UNTERMINATED_QUOTE':
        return fail({
          code: 'UNTERMINATED_QUOTE',
          message: 'A quoted field is never closed. Check the file is a valid CSV.',
        });
    }
  }

  const [header, ...dataRecords] = parsed.records;
  if (!header) return fail({ code: 'EMPTY_FILE', message: 'The file is empty.' });

  const columnIndex = new Map<string, number>();
  header.forEach((cell, index) => {
    const key = normaliseHeader(cell);
    if (!columnIndex.has(key)) columnIndex.set(key, index);
  });
  const missing = REQUIRED_COLUMNS.filter((name) => !columnIndex.has(name.toLowerCase()));
  if (missing.length > 0) {
    return fail({
      code: 'MISSING_COLUMN',
      message: `The file is missing ${missing.length === 1 ? 'a required column' : 'required columns'}: ${missing
        .map((m) => `"${m}"`)
        .join(', ')}.`,
      missingColumns: [...missing],
    });
  }

  const required = new Set(REQUIRED_COLUMNS.map((c) => c.toLowerCase()));
  const ignoredColumns = [
    ...new Set(
      header
        .map((cell) => cell.replace(/^\uFEFF/, '').trim())
        .filter((name) => name.length > 0 && !required.has(normaliseHeader(name))),
    ),
  ];

  const at = (rec: string[], name: (typeof REQUIRED_COLUMNS)[number]): string => {
    const index = columnIndex.get(name.toLowerCase());
    return index === undefined ? '' : (rec[index] ?? '');
  };

  const rows: SignalRow[] = [];
  dataRecords.forEach((rec, i) => {
    const row = {
      ticketKey: at(rec, 'Ticket key').trim(),
      categoryRaw: at(rec, 'Signal category').trim(),
      observation: at(rec, 'Factual observation'),
      question: at(rec, 'Discussion question'),
      evidence: at(rec, 'Evidence fields or values'),
      gap: at(rec, 'Uncertainty or data gap'),
    };
    if (Object.values(row).every((v) => v.trim() === '')) return;
    const matched = matchCategory(row.categoryRaw);
    rows.push({
      rowNumber: i + 1,
      ...row,
      category: matched ?? 'Other',
      isKnownCategory: matched !== null,
    });
  });

  return { ok: true, rows, ignoredColumns };
}

/** Category order helper for grouping. */
export const CATEGORY_ORDER: readonly SignalCategory[] = SIGNAL_CATEGORIES;
