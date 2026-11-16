/**
 * Health status + remediation panel for the Delivery Diagnostics Connection
 * screens.
 *
 * Shows the last health status as text (R5.1, R29.1) with its remediation text
 * (R5.7) and the UTC time it was checked. Presentational and server-renderable
 * (no `'use client'`): it takes already-fetched values. The client pages that
 * run a health check pass the fresh `HealthDTO` back into this same panel.
 */
import type { HealthDTO } from '@/lib/services';
import { HealthStatusLabel } from './connectionLabels';

export interface HealthPanelProps {
  status: HealthDTO['status'] | null;
  remediation: string | null;
  /** UTC ISO string, or null when no check has run. */
  checkedAt: string | null;
}

/**
 * Renders the stored health result. When no check has run yet, prompts the
 * Facilitator to run one. The remediation is always shown as plain text so the
 * guidance never depends on colour (R5.7, R29.1).
 */
export function HealthPanel({ status, remediation, checkedAt }: HealthPanelProps) {
  if (!status) {
    return (
      <p className="diag-section__body">
        No health check has run yet. Run a health check to see the current status
        and any remediation steps.
      </p>
    );
  }

  return (
    <div className="diag-health">
      <p className="diag-health__row">
        <HealthStatusLabel status={status} />
        {checkedAt && (
          <span className="diag-health__time">
            Checked{' '}
            <time dateTime={checkedAt}>{new Date(checkedAt).toLocaleString()}</time>
          </span>
        )}
      </p>
      {remediation && (
        <p className="diag-health__remediation">
          <span className="diag-health__remediation-key">Remediation:</span> {remediation}
        </p>
      )}
    </div>
  );
}
