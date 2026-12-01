/**
 * Export rows and the CSV writer (flow-experiment-support R19, R20) —
 * `core/exportRows.ts`.
 *
 * Pure. Rows come from stored Measures only, so an export holds no assignee,
 * account reference, Work_Item key, title, label, component, priority or other
 * source free text (R19.2). The Iteration name is the one name R19.1 requires.
 *
 * An unknown value is an EMPTY value plus a reason code in `unknown_reason`;
 * it is never written as 0 (R19.1).
 *
 * The CSV writer neutralises formula injection (R19.3): a cell that begins with
 * `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading single quote,
 * and a cell containing a comma, quote, newline or carriage return is wrapped
 * in double quotes with embedded quotes doubled.
 */
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import type { ComparisonColumnInput, ComparisonResult } from './comparison';
import type { Measure } from './types';

/** Column order of the CSV and key order of each JSON row (R19.1). */
export const EXPORT_COLUMNS = [
  'experiment_id',
  'period',
  'iteration_id',
  'iteration_name',
  'iteration_start',
  'iteration_end',
  'measure_id',
  'value',
  'q1',
  'q3',
  'p85',
  'unit',
  'numerator',
  'denominator',
  'sample_size',
  'excluded_unknown',
  'confidence',
  'quality_state',
  'measure_set_version',
  'definition_hash',
  'snapshot_revision',
  'as_of_utc',
  'unknown_reason',
  'comparable',
  'in_progress',
  'blocking_signal',
] as const;

export type ExportColumn = (typeof EXPORT_COLUMNS)[number];
export type ExportCell = string | number | boolean | null;
export type ExportRow = Record<ExportColumn, ExportCell>;

export interface ExportDocument {
  /** The fixed statement, also carried in the page (R20.4). */
  statement: string;
  experimentId: string;
  columns: readonly ExportColumn[];
  rows: ExportRow[];
}

const finite = (n: number | undefined): number | null => (n !== undefined && Number.isFinite(n) ? n : null);

function baseRow(experimentId: string, column: ComparisonColumnInput, comparable: boolean): ExportRow {
  const snapshot = column.snapshot;
  return {
    experiment_id: experimentId,
    period: column.period,
    iteration_id: column.iterationId,
    iteration_name: column.iterationName,
    iteration_start: column.startTime,
    iteration_end: column.endTime,
    measure_id: null,
    value: null,
    q1: null,
    q3: null,
    p85: null,
    unit: null,
    numerator: null,
    denominator: null,
    sample_size: null,
    excluded_unknown: null,
    confidence: null,
    quality_state: snapshot?.qualityState ?? null,
    measure_set_version: snapshot?.measureSetVersion ?? null,
    definition_hash: snapshot?.definitionHash ?? null,
    snapshot_revision: snapshot?.revision ?? null,
    as_of_utc: snapshot?.asOf ?? null,
    unknown_reason: null,
    comparable,
    in_progress: snapshot?.inProgress ?? false,
    blocking_signal: snapshot?.blockingSignal ?? null,
  };
}

function measureRow(base: ExportRow, measure: Measure): ExportRow {
  const row: ExportRow = {
    ...base,
    measure_id: measure.id,
    unit: measure.unit,
    sample_size: measure.sampleSize,
    excluded_unknown: measure.excludedUnknown,
    confidence: measure.confidence,
    quality_state: measure.qualityState,
    numerator: measure.numerator.known ? measure.numerator.value : null,
    denominator: measure.denominator.known ? measure.denominator.value : null,
  };
  if (!measure.value.known) {
    // Empty value, reason in its own column: never 0 (R19.1).
    row.unknown_reason = measure.value.reason;
    return row;
  }
  const value = measure.value.value;
  if (typeof value === 'number') {
    row.value = finite(value);
  } else {
    row.value = finite(value.median);
    row.q1 = finite(value.q1);
    row.q3 = finite(value.q3);
  }
  row.p85 = finite(measure.percentiles?.p85 ?? undefined);
  return row;
}

/**
 * One row per Measure per Iteration that has a Snapshot, and one row with the
 * reason `NO_SNAPSHOT` per Iteration that has none. `comparable` repeats what
 * the Comparison_View decided, so a reader of the file can apply the same rule.
 */
export function buildExportDocument(
  experimentId: string,
  columns: readonly ComparisonColumnInput[],
  comparison: ComparisonResult,
): ExportDocument {
  const comparableByIteration = new Map(comparison.columns.map((c) => [c.iterationId, c.comparable]));
  const ordered = comparison.columns
    .map((c) => columns.find((input) => input.iterationId === c.iterationId))
    .filter((c): c is ComparisonColumnInput => c !== undefined);

  const rows: ExportRow[] = [];
  for (const column of ordered) {
    const comparable = comparableByIteration.get(column.iterationId) ?? false;
    const base = baseRow(experimentId, column, comparable);
    if (column.snapshot === null) {
      rows.push({ ...base, unknown_reason: 'NO_SNAPSHOT' });
      continue;
    }
    for (const measure of column.snapshot.measures) rows.push(measureRow(base, measure));
  }
  return { statement: PHRASES.teamFlowNotIndividual, experimentId, columns: EXPORT_COLUMNS, rows };
}

// ---------------------------------------------------------------------------
// CSV writer (R19.3)
// ---------------------------------------------------------------------------

const FORMULA_LEADERS = ['=', '+', '-', '@', '\t', '\r'] as const;

/**
 * Escapes one cell. Text beginning with a formula leader is prefixed with a
 * single quote first, then quoted if it holds a comma, quote or line break.
 * Numbers and booleans are written as plain digits or words and pass through
 * the same text path, so a negative number such as `-2` is written as `'-2`
 * and a spreadsheet shows it as text rather than evaluating it.
 */
export function csvCell(cell: ExportCell): string {
  if (cell === null) return '';
  let text = typeof cell === 'string' ? cell : String(cell);
  if (text.length > 0 && (FORMULA_LEADERS as readonly string[]).includes(text.charAt(0))) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Renders the document as CSV: a header row, then one line per row, `\r\n` separated. */
export function toCsv(document: ExportDocument): string {
  const lines = [document.columns.join(',')];
  for (const row of document.rows) {
    lines.push(document.columns.map((column) => csvCell(row[column])).join(','));
  }
  // The footer statement is a final line so a spreadsheet reader sees it too (R20.4).
  lines.push(csvCell(document.statement));
  return `${lines.join('\r\n')}\r\n`;
}
