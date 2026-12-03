'use client';

/**
 * Connection detail view for the Delivery Diagnostics Evidence_View (task 16.3).
 *
 * Client component: it reads one Connection, runs health checks, revokes, and
 * hosts the scope → Team link UI. It mirrors the admin data pattern (`useApi`,
 * fetch on mount, loading / error states, `confirm()` before a destructive
 * action) and renders with the diagnostics design-token classes.
 *
 * It shows:
 * - the capability report table with TEXT support levels + request-cost note
 *   (`CapabilityTable`, R5.8, R5.4);
 * - the health status + remediation text (`HealthPanel`, R5.1, R5.7);
 * - revoke;
 * - the scope-link UI (`ScopeLinkForm`, reuses `TeamSelector`, R7.2).
 *
 * Accessibility (R29.1): status and health render as text via the shared
 * labels; a polite live region announces health / revoke outcomes; all actions
 * are keyboard-operable buttons; the page uses a heading hierarchy under the
 * shell's `<h1>`.
 *
 * API routes called:
 * - GET    /api/diagnostics/connections/{id}                (ConnectionDTO)
 * - POST   /api/diagnostics/connections/{id}/health         (HealthDTO)
 * - DELETE /api/diagnostics/connections/{id}?remove=false   (revoke)
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type { CapabilityReportDTO, ConnectionDTO, HealthDTO } from '@/lib/services';
import { ConnectionStatusLabel, PrototypeBadge } from './connectionLabels';
import { CapabilityTable } from './CapabilityTable';
import { HealthPanel } from './HealthPanel';
import { ScopeLinkForm } from './ScopeLinkForm';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, DIAGNOSTICS_HOME, CONNECTIONS_CRUMB } from '@/components/diagnostics/Breadcrumbs';

export interface ConnectionDetailProps {
  connectionId: string;
}

export function ConnectionDetail({ connectionId }: ConnectionDetailProps) {
  const router = useRouter();
  const { get, post, del } = useApi();

  const [connection, setConnection] = useState<ConnectionDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  // Health values shown may be fresher than the row (after a manual check).
  const [health, setHealth] = useState<{
    status: HealthDTO['status'] | null;
    remediation: string | null;
    checkedAt: string | null;
  } | null>(null);
  const [report, setReport] = useState<CapabilityReportDTO | null>(null);

  const fetchConnection = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<ConnectionDTO>(`/api/diagnostics/connections/${connectionId}`);
    if (res.error) {
      setError(errorText(res.error, 'Failed to load connection'));
    } else if (res.data) {
      setConnection(res.data);
      setHealth({
        status: res.data.healthStatus,
        remediation: res.data.healthRemediation,
        checkedAt: res.data.healthCheckedAt,
      });
      setReport(res.data.capabilityReport);
    }
    setLoading(false);
  }, [get, connectionId]);

  useEffect(() => {
    fetchConnection();
  }, [fetchConnection]);

  async function handleHealthCheck() {
    setBusy(true);
    setStatus('Running health check…');
    const res = await post<HealthDTO>(`/api/diagnostics/connections/${connectionId}/health`);
    if (res.error) {
      setStatus(`Health check failed: ${errorText(res.error, 'unknown error')}`);
    } else if (res.data) {
      setHealth({
        status: res.data.status,
        remediation: res.data.remediation,
        checkedAt: res.data.checkedAt,
      });
      if (res.data.capabilityReport) setReport(res.data.capabilityReport);
      setStatus(`Health check complete: ${res.data.status}. ${res.data.remediation}`);
      // Refresh the row so the status label reflects any flip to
      // reauthorization_required.
      await fetchConnection();
    }
    setBusy(false);
  }

  async function handleRevoke() {
    if (
      !confirm(
        'Revoke this connection? Its stored credentials are deleted and any ' +
          'non-terminal jobs are cancelled. Existing snapshots are kept.',
      )
    ) {
      return;
    }
    setBusy(true);
    setStatus('Revoking connection…');
    const res = await del(`/api/diagnostics/connections/${connectionId}?remove=false`);
    if (res.status === 204) {
      setStatus('Connection revoked.');
      router.push('/admin/diagnostics/connections');
    } else {
      setStatus(`Revoke failed: ${errorText(res.error, 'unknown error')}`);
      setBusy(false);
    }
  }

  const trail = [
    DIAGNOSTICS_HOME,
    CONNECTIONS_CRUMB,
    { label: connection ? connection.siteName || connection.siteUrl : 'Connection' },
  ];
  if (loading) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-label="Loading connection">
          <p className="diag-section__body">Loading connection…</p>
        </section>
      </>
    );
  }
  if (error || !connection) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-label="Connection error">
          <p role="alert" className="diag-alert diag-alert--error">
            {error ?? 'Connection not found.'}
          </p>
          <div className="diag-next-steps">
            <button type="button" className="diag-btn" onClick={fetchConnection}>
              Retry
            </button>
            <Link href="/admin/diagnostics/connections" className="diag-btn">
              Back to connections
            </Link>
          </div>
        </section>
      </>
    );
  }

  const canDiscover = (health?.status ?? connection.healthStatus) === 'healthy';

  return (
    <>
      <Breadcrumbs items={trail} />
      <section className="diag-section" aria-labelledby="diag-detail-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-detail-heading" className="diag-section__heading">
            {connection.siteName || connection.siteUrl}
          </h2>
          {connection.isPrototype && (
            /*
              Prototype marker. Visible text and aria-label both contain
              "prototype", so the prototype status is part of the accessible
              name and conveyed by text, not colour (R4.3, R29.1).
            */
            <PrototypeBadge />
          )}
        </div>

        <p className="diag-card__meta">
          <span className="diag-card__url">{connection.siteUrl}</span>
        </p>

        <div className="diag-card__labels">
          <ConnectionStatusLabel status={connection.status} />
        </div>

        {/* Polite live region for health / revoke outcomes. */}
        <p className="diag-sr-live" role="status" aria-live="polite">
          {status}
        </p>

        <div className="diag-card__actions">
          <Link href="/admin/diagnostics/connections" className="diag-btn">
            Back to connections
          </Link>
          <button
            type="button"
            className="diag-btn"
            onClick={handleHealthCheck}
            disabled={busy}
          >
            {busy ? 'Working…' : 'Run health check'}
          </button>
          <button
            type="button"
            className="diag-btn diag-btn--danger"
            onClick={handleRevoke}
            disabled={busy}
          >
            Revoke
          </button>
        </div>
      </section>

      <section className="diag-section" aria-labelledby="diag-health-heading">
        <h2 id="diag-health-heading" className="diag-section__heading">
          Health
        </h2>
        <HealthPanel
          status={health?.status ?? null}
          remediation={health?.remediation ?? null}
          checkedAt={health?.checkedAt ?? null}
        />
      </section>

      <section className="diag-section" aria-labelledby="diag-capability-heading">
        <h2 id="diag-capability-heading" className="diag-section__heading">
          Capabilities
        </h2>
        <CapabilityTable
          report={report}
          captionId="diag-detail-capability"
          checkedAt={connection.capabilityCheckedAt}
        />
      </section>

      <ScopeLinkForm connectionId={connection.id} canDiscover={canDiscover} />
    </>
  );
}
