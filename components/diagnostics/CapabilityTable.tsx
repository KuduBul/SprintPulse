/**
 * Capability report table for the Delivery Diagnostics Connection screens.
 *
 * Renders one row per capability in the report's fixed order (R5.3), showing
 * the support level as TEXT (R5.8) and its reason. The report's request-cost
 * note (R5.4) is rendered beneath the table as a caption-style note.
 *
 * Presentational and server-renderable (no `'use client'`): it takes the stored
 * `CapabilityReportDTO` the service already derived — it never talks to a source
 * or holds state.
 */
import type { CapabilityReportDTO } from '@/lib/services';
import { CAPABILITY_TEXT, SupportLevelLabel } from './connectionLabels';

export interface CapabilityTableProps {
  report: CapabilityReportDTO | null;
  /** Used for the caption's accessible name so multiple tables stay distinct. */
  captionId?: string;
  /** UTC time the report was last produced (R5.7); shown so a kept report is dated. */
  checkedAt?: string | null;
}

/**
 * Accessible capability report. The table has a visible caption and column
 * headers; the support level is conveyed by text, never colour alone (R29.1,
 * R5.8). The request-cost note sits in an associated `<p>` so a screen reader
 * reaches it after the table.
 */
export function CapabilityTable({ report, captionId = 'diag-capability-caption', checkedAt = null }: CapabilityTableProps) {
  if (!report || report.entries.length === 0) {
    return (
      <p className="diag-section__body">
        No capability report yet. Run a health check to populate it.
      </p>
    );
  }

  return (
    <div className="diag-table-wrap">
      <table className="diag-table" aria-describedby={report.requestCostNote ? `${captionId}-cost` : undefined}>
        <caption id={captionId} className="diag-table__caption">
          Capability support
        </caption>
        <thead>
          <tr>
            <th scope="col">Capability</th>
            <th scope="col">Support</th>
            <th scope="col">Reason</th>
          </tr>
        </thead>
        <tbody>
          {report.entries.map((entry) => (
            <tr key={entry.capability}>
              <th scope="row" className="diag-table__rowhead">
                {CAPABILITY_TEXT[entry.capability] ?? entry.capability}
              </th>
              <td>
                <SupportLevelLabel level={entry.level} />
              </td>
              <td className="diag-table__reason">
                {entry.reason ? entry.reason : <span className="diag-muted">—</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {checkedAt && (
        <p className="diag-table__note">
          <span className="diag-table__note-key">Report from:</span> {checkedAt}
        </p>
      )}
      {report.requestCostNote && (
        <p id={`${captionId}-cost`} className="diag-table__note">
          <span className="diag-table__note-key">Request cost:</span> {report.requestCostNote}
        </p>
      )}
    </div>
  );
}
