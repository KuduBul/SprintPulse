/**
 * Pure reader for the "Discussion signals" CSV (flow-experiment-support R22).
 *
 * Runs in the browser on text read with the File API. It performs no I/O, keeps
 * nothing between calls, and never puts file content in an error message.
 * Two file kinds, told apart by the header:
 * - tickets: the six required ticket columns, plus an optional "Ticket title".
 * - summary: "Signal", "Evidence" and "Question for the team" (retrospective summary).
 * Columns outside the kind's own set are dropped as each row is built; only
 * their NAMES are returned, so the page can say what it ignored. A column with
 * a blank header is ignored silently.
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

/** Optional ticket column: the ticket's Jira summary. Older files lack it. */
export const OPTIONAL_COLUMNS = ['Ticket title'] as const;
export const SUMMARY_COLUMNS = ['Signal', 'Evidence', 'Question for the team'] as const;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_DATA_ROWS = 2000;
export const MAX_SUMMARY_ROWS = 200;
export const MAX_FIELD_CHARS = 4000;

export interface SignalRow {
  /** 1-based data row number (the header is not counted). */
  rowNumber: number;
  ticketKey: string;
  /** The ticket's Jira summary; absent when the file has no such column or the cell is blank. */
  ticketTitle?: string;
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

/** One discussion point from a retrospective summary file. */
export interface SummaryRow {
  /** 1-based data row number (the header is not counted). */
  rowNumber: number;
  signal: string;
  evidence: string;
  question: string;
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
  /** For MISSING_COLUMN: the ticket-file column names that were not found. */
  missingColumns?: string[];
  /** For MISSING_COLUMN: the summary-file column names that were not found. */
  missingSummaryColumns?: string[];
}

export type SignalsParseResult =
  | { ok: true; kind: 'tickets'; rows: SignalRow[]; ignoredColumns: string[] }
  | { ok: true; kind: 'summary'; rows: SummaryRow[]; ignoredColumns: string[] }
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
 * Detects the file kind from the header. `byteLength` is the file size from the File API; when absent, the text length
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
  const missingSummary = SUMMARY_COLUMNS.filter((name) => !columnIndex.has(name.toLowerCase()));
  const listNames = (names: readonly string[]): string => names.map((m) => `"${m}"`).join(', ');
  const cleanHeader = header.map((cell) => cell.replace(/^\uFEFF/, '').trim());
  const ignoredFor = (known: readonly string[]): string[] => {
    const knownLower = new Set(known.map((c) => c.toLowerCase()));
    return [...new Set(cleanHeader.filter((name) => name.length > 0 && !knownLower.has(name.toLowerCase())))];
  };
  const cell = (rec: string[], name: string): string => {
    const index = columnIndex.get(name.toLowerCase());
    return index === undefined ? '' : (rec[index] ?? '');
  };

  // A file with every ticket column is a ticket file, even if it also has
  // columns named like the summary ones.
  if (missing.length > 0 && missingSummary.length > 0) {
    return fail({
      code: 'MISSING_COLUMN',
      message: `The file does not match either format. A ticket file is missing: ${listNames(
        missing,
      )}. A summary file is missing: ${listNames(missingSummary)}.`,
      missingColumns: [...missing],
      missingSummaryColumns: [...missingSummary],
    });
  }

  if (missing.length === 0) {
    const rows: SignalRow[] = [];
    dataRecords.forEach((rec, i) => {
      const row = {
        ticketKey: cell(rec, 'Ticket key').trim(),
        categoryRaw: cell(rec, 'Signal category').trim(),
        observation: cell(rec, 'Factual observation'),
        question: cell(rec, 'Discussion question'),
        evidence: cell(rec, 'Evidence fields or values'),
        gap: cell(rec, 'Uncertainty or data gap'),
      };
      const title = cell(rec, 'Ticket title').trim();
      if (title === '' && Object.values(row).every((v) => v.trim() === '')) return;
      const matched = matchCategory(row.categoryRaw);
      rows.push({
        rowNumber: i + 1,
        ...row,
        ...(title === '' ? {} : { ticketTitle: title }),
        category: matched ?? 'Other',
        isKnownCategory: matched !== null,
      });
    });
    return {
      ok: true,
      kind: 'tickets',
      rows,
      ignoredColumns: ignoredFor([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]),
    };
  }

  if (dataRecords.length > MAX_SUMMARY_ROWS) {
    return fail({
      code: 'TOO_MANY_ROWS',
      message: 'The summary file has more than 200 data rows. Open a smaller file.',
    });
  }
  const summaryRows: SummaryRow[] = [];
  dataRecords.forEach((rec, i) => {
    const row = {
      signal: cell(rec, 'Signal'),
      evidence: cell(rec, 'Evidence'),
      question: cell(rec, 'Question for the team'),
    };
    if (Object.values(row).every((v) => v.trim() === '')) return;
    summaryRows.push({ rowNumber: i + 1, ...row });
  });
  return { ok: true, kind: 'summary', rows: summaryRows, ignoredColumns: ignoredFor(SUMMARY_COLUMNS) };
}

/** Category order helper for grouping. */
export const CATEGORY_ORDER: readonly SignalCategory[] = SIGNAL_CATEGORIES;
