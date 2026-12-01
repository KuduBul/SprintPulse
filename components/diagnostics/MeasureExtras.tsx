/**
 * Evidence_View additions for Measure_Set_Version 2 (flow-experiment-support
 * R2.5, R3.4, R5, R6, R7.4, R12). Presentational only: no hooks, no browser
 * APIs, no person data.
 *
 *  - {@link PopulationPanel}: Item_Population counts and the rule in words;
 *  - {@link BlockingNotRecordedNotice}: the fixed phrase when the Blocking_Signal
 *    is absent, so a missing signal never reads as "no blockers";
 *  - {@link MeasureExtraDetail}: breakdown table, p85, and the WIP series as a
 *    chart with a data table and a text alternative (colour is never the signal).
 *
 * Fixed wording comes from `experiments/phrases.ts` exactly.
 */
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import type { Measure } from '@/lib/diagnostics/core/types';

export interface PopulationInfoView {
  size: number;
  excludedByType: number;
  excludedAsClone: number;
  itemTypeMissing: number;
}

export interface PopulationPanelProps {
  info: PopulationInfoView;
  ruleText: string;
  /** Count of cloned items when bulk cloning was detected, else null. */
  clonedItems: number | null;
  cloneRemediation: string | null;
}

export function PopulationPanel({ info, ruleText, clonedItems, cloneRemediation }: PopulationPanelProps) {
  return (
    <div className="diag-population" role="group" aria-label="Item population">
      <h3 className="diag-obs__heading">Item population</h3>
      <p className="diag-section__body">{ruleText}</p>
      <dl className="diag-kv">
        <div className="diag-kv__row">
          <dt className="diag-kv__key">Items counted</dt>
          <dd className="diag-kv__val">{info.size}</dd>
        </div>
        <div className="diag-kv__row">
          <dt className="diag-kv__key">Left out by item type</dt>
          <dd className="diag-kv__val">{info.excludedByType}</dd>
        </div>
        <div className="diag-kv__row">
          <dt className="diag-kv__key">Left out as cloned</dt>
          <dd className="diag-kv__val">{info.excludedAsClone}</dd>
        </div>
        {info.itemTypeMissing > 0 && (
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Left out with no item type</dt>
            <dd className="diag-kv__val">{info.itemTypeMissing}</dd>
          </div>
        )}
      </dl>
      {clonedItems !== null && (
        <p className="diag-section__body" role="note">
          <strong>Cloned items:</strong> {clonedItems} items look like clones.
          {cloneRemediation ? ` ${cloneRemediation}` : ''}
        </p>
      )}
    </div>
  );
}

/** Shown when the Blocking_Signal is `absent` (R7.4). */
export function BlockingNotRecordedNotice() {
  return (
    <p className="diag-section__body" role="note">
      <strong>{PHRASES.blockingNotRecorded}</strong>
    </p>
  );
}

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));

function formatPoint(utcMs: number, timezone: string | undefined): string {
  const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: timezone || 'UTC' }).format(new Date(utcMs));
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(utcMs));
  }
}

function SeriesChart({ measure, timezone }: { measure: Measure; timezone: string | undefined }) {
  const points = measure.series ?? [];
  if (points.length === 0) return null;
  const width = 320;
  const height = 80;
  const max = Math.max(1, ...points.map((p) => p.value));
  const x = (i: number): number => (points.length === 1 ? width / 2 : (i / (points.length - 1)) * width);
  const y = (v: number): number => height - (v / max) * height;
  const polyline = points.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const first = points[0];
  const last = points[points.length - 1];
  const alt = `${measure.id}: ${points.length} points, from ${fmt(first?.value ?? 0)} to ${fmt(last?.value ?? 0)}, highest ${fmt(max)}. The same values are in the table below.`;
  return (
    <div>
      <svg
        role="img"
        aria-label={alt}
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        preserveAspectRatio="none"
      >
        <polyline points={polyline} fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
      <div className="diag-table-wrap">
        <table className="diag-table">
          <caption className="diag-table__caption">{measure.id} by day</caption>
          <thead>
            <tr>
              <th scope="col">At</th>
              <th scope="col">Items</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.at.utcMs}>
                <th scope="row" className="diag-table__rowhead">
                  {formatPoint(p.at.utcMs, timezone)}
                </th>
                <td>{p.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Extra expanded content for a Measure: p85, breakdown, series, and the Version 1 label. */
export function MeasureExtraDetail({
  measure,
  timezone,
}: {
  measure: Measure;
  timezone: string | undefined;
}) {
  const p85 = measure.percentiles?.p85;
  const breakdown = measure.breakdown ?? [];
  const isReadiness = measure.id === 'ready_at_commitment_rate';
  if (p85 === undefined && breakdown.length === 0 && !measure.series && !isReadiness) return null;
  return (
    <div>
      {isReadiness && <p className="diag-section__body">{PHRASES.readinessDescription}.</p>}
      {p85 !== undefined && p85 !== null && (
        <p className="diag-section__body">85th percentile: {fmt(p85)} {measure.unit}</p>
      )}
      {breakdown.length > 0 && (
        <div className="diag-table-wrap">
          <table className="diag-table">
            <caption className="diag-table__caption">{measure.id} breakdown</caption>
            <thead>
              <tr>
                <th scope="col">Group</th>
                <th scope="col">{measure.unit}</th>
              </tr>
            </thead>
            <tbody>
              {breakdown.map((entry) => (
                <tr key={entry.key}>
                  <th scope="row" className="diag-table__rowhead">
                    {entry.key}
                  </th>
                  <td>{entry.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <SeriesChart measure={measure} timezone={timezone} />
    </div>
  );
}
