'use client';
/**
 * Comparison_View (flow-experiment-support tasks 19.2, 19.3; R14, R17, R20).
 *
 * One column per assigned Iteration, grouped under Baseline and Experiment in
 * start order, and one row per Measure in the groups of R17.1. Each cell says
 * the value or "Unknown — reason", the unit, sample size, Confidence and
 * Quality_State as text, and links to the Snapshot. Beside the Iterations sit
 * the two period summaries (median, minimum, maximum, count of known values)
 * and the difference in words: higher, lower or same. Nothing is ranked and
 * no colour or icon signals good or bad.
 *
 * A Snapshot built with other definitions is shown as "Not comparable:
 * definitions changed" with the differing groups. It never enters a summary.
 *
 * Accessibility:
 *  - every value is text; Confidence and Quality_State are words;
 *  - each group is a real table with a caption, `scope` headers and a
 *    horizontally scrollable, keyboard-focusable wrapper;
 *  - per-cell detail (breakdown, quartiles, series) is a native `<details>`,
 *    operable with Enter or Space;
 *  - a series is a small chart with an `img` text alternative AND a table;
 *  - loading and result changes go to one polite live region.
 *
 * API routes called:
 * - GET /api/diagnostics/experiments/{id}/comparison[?includeInProgress=true]
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useApi } from '@/lib/hooks/useApi';
import type { ComparisonDTO } from '@/lib/services';
import type {
  ComparisonCell,
  ComparisonColumn,
  ComparisonRow,
  PeriodSummary,
} from '@/lib/diagnostics/core/comparison';
import { ConfidenceLabel, QualityStateLabel, UnknownValue } from '@/components/diagnostics/labels';
import { RebuildAction } from './RebuildAction';
import { PHRASES } from './phrases';
import { formatInstantInZone } from '@/lib/diagnostics/retroPointFormat';
import { formatUtcDate, describeApiError } from './format';
import {
  GROUP_HELP,
  PERIOD_LABEL,
  formatNumber,
  formatSigned,
  measureLabel,
  unitText,
} from './comparisonLabels';

export interface ComparisonViewProps {
  experimentId: string;
}

// ---------------------------------------------------------------------------
// Series: chart with a text alternative, and the same values as a table
// ---------------------------------------------------------------------------

function formatPoint(utcMs: number): string {
  return `${new Date(utcMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function SeriesDetail({ id, series }: { id: string; series: ComparisonCell['series'] }) {
  if (series.length === 0) return null;
  const width = 240;
  const height = 60;
  const max = Math.max(1, ...series.map((p) => p.value));
  const x = (i: number): number => (series.length === 1 ? width / 2 : (i / (series.length - 1)) * width);
  const y = (v: number): number => height - (v / max) * height;
  const points = series.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const first = series[0];
  const last = series[series.length - 1];
  const alt = `${measureLabel(id)}: ${series.length} points, from ${formatNumber(first?.value ?? 0)} to ${formatNumber(
    last?.value ?? 0,
  )}, highest ${formatNumber(max)}. The same values are in the table.`;
  return (
    <div>
      <svg role="img" aria-label={alt} viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none">
        <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
      <table className="diag-table">
        <caption className="diag-table__caption">{measureLabel(id)} by day</caption>
        <thead>
          <tr>
            <th scope="col">At</th>
            <th scope="col">Items</th>
          </tr>
        </thead>
        <tbody>
          {series.map((p) => (
            <tr key={p.utcMs}>
              <th scope="row" className="diag-table__rowhead">
                {formatPoint(p.utcMs)}
              </th>
              <td>{p.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

function CellDetail({ row, cell }: { row: ComparisonRow; cell: ComparisonCell }) {
  const hasQuartiles = cell.quartiles !== null;
  const hasBreakdown = cell.breakdown.length > 0;
  const hasSeries = cell.series.length > 0;
  const hasRatio = cell.numerator !== null && cell.denominator !== null;
  if (!hasQuartiles && !hasBreakdown && !hasSeries && !hasRatio && cell.p85 === null) return null;
  return (
    <details className="diag-cmp__details">
      <summary>Details</summary>
      {hasRatio && (
        <p className="diag-section__body">
          {cell.numerator} of {cell.denominator}
        </p>
      )}
      {cell.quartiles && (
        <p className="diag-section__body">
          First quartile {formatNumber(cell.quartiles.q1)}, median {formatNumber(cell.quartiles.median)}, third
          quartile {formatNumber(cell.quartiles.q3)}
          {cell.p85 !== null ? `, 85th percentile ${formatNumber(cell.p85)}` : ''}
        </p>
      )}
      {hasBreakdown && (
        <table className="diag-table">
          <caption className="diag-table__caption">{measureLabel(row.id)} breakdown</caption>
          <thead>
            <tr>
              <th scope="col">Group</th>
              <th scope="col">{unitText(cell.unit) || 'Value'}</th>
            </tr>
          </thead>
          <tbody>
            {cell.breakdown.map((b) => (
              <tr key={b.key}>
                <th scope="row" className="diag-table__rowhead">
                  {b.key}
                </th>
                <td>{formatNumber(b.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <SeriesDetail id={row.id} series={cell.series} />
    </details>
  );
}

function RefreshRequest({
  column,
  connectionScopeId,
}: {
  column: ComparisonColumn;
  connectionScopeId: string;
}) {
  const router = useRouter();
  const { post } = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function request() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await post<{ jobId?: string; snapshotId?: string }>(
      `/api/diagnostics/connection-scopes/${connectionScopeId}/refresh`,
      { iterationId: column.iterationId, asOfMode: 'retro_point' },
    );
    if (res.data?.jobId) {
      router.push(`/admin/diagnostics/jobs/${res.data.jobId}`);
      return;
    }
    setBusy(false);
    setError(res.error?.message || 'The snapshot could not be requested.');
  }
  return (
    <>
      <button type="button" className="diag-btn" onClick={() => void request()} disabled={busy}>
        Request a snapshot for {column.iterationName}
      </button>
      {error && (
        <span role="alert" className="diag-alert diag-alert--error">
          {error}
        </span>
      )}
    </>
  );
}

function CellView({
  row,
  cell,
  column,
  connectionScopeId,
}: {
  row: ComparisonRow;
  cell: ComparisonCell;
  column: ComparisonColumn;
  connectionScopeId: string;
}) {
  const snapshotLink =
    column.snapshotId !== null ? (
      <Link href={`/admin/diagnostics/snapshots/${column.snapshotId}`} className="diag-cmp__link">
        Open snapshot<span className="diag-sr-live"> for {column.iterationName}</span>
      </Link>
    ) : null;

  switch (cell.state) {
    case 'no_snapshot':
      return (
        <>
          <p className="diag-section__body">{PHRASES.noSnapshotYet}</p>
          <RefreshRequest column={column} connectionScopeId={connectionScopeId} />
        </>
      );
    case 'not_comparable':
      return (
        <>
          <p className="diag-section__body">
            <strong>{PHRASES.notComparable}</strong>
          </p>
          {cell.differingGroups.length > 0 && (
            <p className="diag-section__body">Differs in: {cell.differingGroups.join(', ')}</p>
          )}
          {snapshotLink}
        </>
      );
    case 'not_in_measure_set':
      return (
        <>
          <p className="diag-section__body">Not computed in this snapshot</p>
          {snapshotLink}
        </>
      );
    case 'unknown':
      return (
        <>
          <p className="diag-section__body">
            <UnknownValue reason={cell.unknownReason ?? 'NO_SAMPLE'} />
          </p>
          {cell.confidence !== null && <ConfidenceLabel confidence={cell.confidence} />}{' '}
          {cell.qualityState !== null && <QualityStateLabel qualityState={cell.qualityState} />}
          {snapshotLink}
        </>
      );
    case 'value':
    default:
      if (row.kind === 'signal') {
        return (
          <>
            <p className="diag-section__body">{cell.text}</p>
            {snapshotLink}
          </>
        );
      }
      return (
        <>
          <p className="diag-cmp__value">
            {cell.value !== null ? formatNumber(cell.value) : '—'}{' '}
            <span className="diag-cmp__unit">{unitText(cell.unit)}</span>
          </p>
          <p className="diag-section__body">
            Sample size {cell.sampleSize}
            {cell.excludedUnknown ? `, ${cell.excludedUnknown} unknown left out` : ''}
          </p>
          {cell.confidence !== null && <ConfidenceLabel confidence={cell.confidence} />}{' '}
          {cell.qualityState !== null && <QualityStateLabel qualityState={cell.qualityState} />}
          {!cell.inSummary && column.notAtRetroPoint && (
            <p className="diag-section__body">{PHRASES.notAtRetroPoint}</p>
          )}
          {!cell.inSummary && !column.notAtRetroPoint && column.inProgress && (
            <p className="diag-section__body">Left out of the period summary while in progress</p>
          )}
          <CellDetail row={row} cell={cell} />
          {snapshotLink}
        </>
      );
  }
}

function SummaryView({ summary }: { summary: PeriodSummary | null }) {
  if (summary === null) return <p className="diag-section__body">No known values</p>;
  return (
    <>
      <p className="diag-cmp__value">{formatNumber(summary.median)}</p>
      <p className="diag-section__body">
        Median of {summary.n} {summary.n === 1 ? 'Sprint' : 'Sprints'}. Lowest {formatNumber(summary.min)}, highest{' '}
        {formatNumber(summary.max)}.
      </p>
      {summary.excludedUnknown > 0 && (
        <p className="diag-section__body">{summary.excludedUnknown} unknown left out</p>
      )}
      {summary.excludedNotComparable > 0 && (
        <p className="diag-section__body">{summary.excludedNotComparable} not comparable left out</p>
      )}
      {summary.excludedInProgress > 0 && (
        <p className="diag-section__body">{summary.excludedInProgress} {PHRASES.inProgress.toLowerCase()} left out</p>
      )}
      {(summary.excludedNotAtRetroPoint ?? 0) > 0 && (
        <p className="diag-section__body">
          {summary.excludedNotAtRetroPoint} {PHRASES.notAtRetroPoint.toLowerCase()} left out
        </p>
      )}
      {summary.note && <p className="diag-section__body">{summary.note}</p>}
    </>
  );
}

// ---------------------------------------------------------------------------
// Group table
// ---------------------------------------------------------------------------

function ColumnHeader({
  column,
  connectionScopeId,
}: {
  column: ComparisonColumn;
  connectionScopeId: string;
}) {
  return (
    <th scope="col" className="diag-cmp__colhead">
      <span className="diag-cmp__colname">{column.iterationName}</span>
      <div className="diag-section__body">
        {formatUtcDate(column.startTime)} to {formatUtcDate(column.endTime)}
      </div>
      {column.inProgress && (
        <div>
          <span className="diag-badge">{PHRASES.inProgress}</span>
        </div>
      )}
      {column.asOf !== null && column.asOfTimezone !== undefined && (
        <div className="diag-section__body">
          Measured {formatInstantInZone(Date.parse(column.asOf), column.asOfTimezone)} ({column.asOfTimezone})
        </div>
      )}
      {column.snapshotId !== null && column.isCurrentDefinition === false && (
        <details className="diag-cmp__details">
          <summary>Built with other definitions</summary>
          <RebuildAction
            snapshotId={column.snapshotId}
            connectionScopeId={connectionScopeId}
            iterationId={column.iterationId}
          />
        </details>
      )}
      {column.snapshotId !== null && column.isCurrentDefinition === true && (
        <div className="diag-section__body">Built with the current definitions</div>
      )}
    </th>
  );
}

function GroupTable({
  group,
  columns,
  connectionScopeId,
}: {
  group: ComparisonDTO['groups'][number];
  columns: ComparisonColumn[];
  connectionScopeId: string;
}) {
  const baselineCount = columns.filter((c) => c.period === 'baseline').length;
  const experimentCount = columns.length - baselineCount;
  const headingId = `diag-cmp-group-${group.id}`;
  return (
    <section className="diag-section" aria-labelledby={headingId}>
      <h3 id={headingId} className="diag-section__heading">
        {group.label}
      </h3>
      <p className="diag-section__body">{GROUP_HELP[group.id]}</p>
      <div className="diag-cmp__scroll" role="region" aria-label={`${group.label} measures`} tabIndex={0}>
        <table className="diag-table diag-cmp__table">
          <caption className="diag-sr-live">{group.label}: one column per Iteration, then period summaries</caption>
          <thead>
            <tr>
              <td />
              {baselineCount > 0 && (
                <th scope="colgroup" colSpan={baselineCount}>
                  {PERIOD_LABEL.baseline}
                </th>
              )}
              {experimentCount > 0 && (
                <th scope="colgroup" colSpan={experimentCount}>
                  {PERIOD_LABEL.experiment}
                </th>
              )}
              <th scope="colgroup" colSpan={3}>
                Periods
              </th>
            </tr>
            <tr>
              <th scope="col">Measure</th>
              {columns.map((c) => (
                <ColumnHeader key={c.iterationId} column={c} connectionScopeId={connectionScopeId} />
              ))}
              <th scope="col">Baseline summary</th>
              <th scope="col">Experiment summary</th>
              <th scope="col">Difference</th>
            </tr>
          </thead>
          <tbody>
            {group.rows.map((row) => (
              <tr key={row.id}>
                <th scope="row" className="diag-table__rowhead">
                  {measureLabel(row.id)}
                  {row.id === 'ready_at_commitment_rate' && (
                    <span className="diag-section__body">{PHRASES.readinessDescription}</span>
                  )}
                </th>
                {row.cells.map((cell, index) => {
                  const column = columns[index];
                  if (!column) return null;
                  return (
                    <td key={cell.iterationId}>
                      <CellView row={row} cell={cell} column={column} connectionScopeId={connectionScopeId} />
                    </td>
                  );
                })}
                {row.kind === 'measure' && row.id !== 'wip_series' ? (
                  <>
                    <td>
                      <SummaryView summary={row.baseline} />
                    </td>
                    <td>
                      <SummaryView summary={row.experiment} />
                    </td>
                    <td>
                      {row.difference ? (
                        <p className="diag-cmp__value">
                          Experiment median: {PHRASES[row.difference.word]} ({formatSigned(row.difference.value)})
                        </p>
                      ) : (
                        <p className="diag-section__body">Not shown: a period has no known value</p>
                      )}
                    </td>
                  </>
                ) : (
                  <td colSpan={3} className="diag-section__body">
                    {row.id === 'wip_series' ? 'See Work in progress for the period summary' : 'No period summary'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

export function ComparisonView({ experimentId }: ComparisonViewProps) {
  const { get } = useApi();
  const [data, setData] = useState<ComparisonDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [includeInProgress, setIncludeInProgress] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const requestId = useRef(0);

  const load = useCallback(
    async (include: boolean) => {
      const current = ++requestId.current;
      setLoading(true);
      setError(null);
      setAnnouncement('Loading the comparison…');
      const query = include ? '?includeInProgress=true' : '';
      const res = await get<ComparisonDTO>(`/api/diagnostics/experiments/${experimentId}/comparison${query}`);
      // A slower earlier response must not overwrite a newer one.
      if (current !== requestId.current) return;
      if (res.error || !res.data) {
        setError(describeApiError(res.error, 'The comparison could not be loaded.'));
        setAnnouncement('The comparison could not be loaded.');
        setLoading(false);
        return;
      }
      setData(res.data);
      setAnnouncement(
        include ? 'Comparison updated. In-progress Sprints are included in period summaries.' : 'Comparison updated.',
      );
      setLoading(false);
    },
    [get, experimentId],
  );

  useEffect(() => {
    void load(includeInProgress);
    // Reload only when the toggle changes; `load` is stable per experiment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, includeInProgress]);

  if (loading && data === null) {
    return (
      <section className="diag-section" aria-labelledby="diag-cmp-heading">
        <h2 id="diag-cmp-heading" className="diag-section__heading">
          Comparison
        </h2>
        <p className="diag-section__body">Loading the comparison…</p>
        <p className="diag-sr-live" role="status" aria-live="polite">
          {announcement}
        </p>
      </section>
    );
  }
  if (error && data === null) {
    return (
      <section className="diag-section" aria-labelledby="diag-cmp-heading">
        <h2 id="diag-cmp-heading" className="diag-section__heading">
          Comparison
        </h2>
        <p role="alert" className="diag-alert diag-alert--error">
          {error}
        </p>
        <div className="diag-next-steps">
          <button type="button" className="diag-btn" onClick={() => void load(includeInProgress)}>
            Retry
          </button>
          <Link href={`/admin/diagnostics/experiments/${experimentId}/signals`} className="diag-btn">
            Back to experiment
          </Link>
        </div>
      </section>
    );
  }
  if (data === null) return null;

  return (
    <>
      <p className="diag-sr-live" role="status" aria-live="polite">
        {announcement}
      </p>
      <section className="diag-section" aria-labelledby="diag-cmp-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-cmp-heading" className="diag-section__heading">
            {data.experimentName}
          </h2>
          <Link href={`/admin/diagnostics/experiments/${experimentId}`} className="diag-btn">
            Experiment setup
          </Link>
          <Link href={`/admin/diagnostics/experiments/${experimentId}/coverage`} className="diag-btn">
            Coverage
          </Link>
          <a className="diag-btn" href={`/api/diagnostics/experiments/${experimentId}/export?format=csv`} download>
            Export CSV
          </a>
          <a className="diag-btn" href={`/api/diagnostics/experiments/${experimentId}/export?format=json`} download>
            Export JSON
          </a>
        </div>
        <p className="diag-section__body">
          Each column is one Iteration. Period summaries are the median of the Iterations with a known value. The
          difference is described in words only.
        </p>
        <label className="diag-field__label">
          <input
            type="checkbox"
            checked={includeInProgress}
            onChange={(event) => setIncludeInProgress(event.target.checked)}
          />{' '}
          Include {PHRASES.inProgress.toLowerCase()} Sprints in period summaries
        </label>
        {error && (
          <p role="alert" className="diag-alert diag-alert--error">
            {error}
          </p>
        )}
        {data.columns.length === 0 && (
          <p className="diag-section__body">
            No Iterations are assigned to this experiment yet. Assign them on the experiment setup page.
          </p>
        )}
      </section>

      {data.columns.length > 0 &&
        data.groups.map((group) => (
          <GroupTable key={group.id} group={group} columns={data.columns} connectionScopeId={data.connectionScopeId} />
        ))}

      <p className="diag-section__body" role="note">
        {data.statement}
      </p>
    </>
  );
}
