'use client';

/**
 * Connections list for the Delivery Diagnostics Evidence_View (task 16.3).
 *
 * Client component because it creates, revokes and health-checks Connections
 * and must reflect the result immediately. It mirrors the existing admin data
 * pattern (`useApi`, fetch on mount, loading / error states, `confirm()` before
 * a destructive action) used by `app/admin/teams/page.tsx`, but renders with the
 * diagnostics design-token classes from `diagnostics.css` instead of inline
 * styles so the diagnostics area stays visually consistent with its shell.
 *
 * Accessibility (R29.1):
 * - Each row shows status as TEXT via `ConnectionStatusLabel`, never colour
 *   alone, and carries the word "prototype" in its accessible name for
 *   API-token connections (R4.3) through a visible label whose `aria-label`
 *   repeats the phrase.
 * - Create / revoke / health actions are plain keyboard-operable `<button>`s.
 * - A single polite live region announces the outcome of each action so a
 *   screen-reader user hears create / revoke / health results without moving
 *   focus.
 *
 * API routes called:
 * - GET  /api/diagnostics/connections                         (list)
 * - POST /api/diagnostics/connections                         (create, api_token)
 * - POST /api/diagnostics/connections/{id}/health            (health check)
 * - DELETE /api/diagnostics/connections/{id}?remove=false    (revoke)
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type { ConnectionDTO, HealthDTO } from '@/lib/services';
import { ConnectionStatusLabel, HealthStatusLabel, PrototypeBadge } from './connectionLabels';
import {
  OAUTH_RESULT_MESSAGES,
  OAUTH_START_PATH,
  type OAuthResultCode,
} from './oauthResults';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, DIAGNOSTICS_HOME } from '@/components/diagnostics/Breadcrumbs';

export function ConnectionsList({ oauthResult = null }: { oauthResult?: OAuthResultCode | null }) {
  const { get, post, del } = useApi();

  const [connections, setConnections] = useState<ConnectionDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  /** id of the connection a per-row action is running against. */
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Polite announcement for the live region. */
  const [status, setStatus] = useState<string>('');

  const fetchConnections = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<ConnectionDTO[]>('/api/diagnostics/connections');
    if (res.error) {
      setError(errorText(res.error, 'Failed to load connections'));
    } else if (res.data) {
      setConnections(res.data);
    }
    setLoading(false);
  }, [get]);

  useEffect(() => {
    fetchConnections();
  }, [fetchConnections]);

  // Show the OAuth outcome once, then drop `?result=` so a reload or shared URL
  // does not replay it. replaceState avoids a navigation / re-render.
  useEffect(() => {
    if (!oauthResult) return;
    const url = new URL(window.location.href);
    if (url.searchParams.has('result')) {
      url.searchParams.delete('result');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, [oauthResult]);

  const oauthOutcome = oauthResult ? OAUTH_RESULT_MESSAGES[oauthResult] : null;

  async function handleCreate() {
    setCreating(true);
    setCreateError(null);
    setStatus('Creating connection…');
    const res = await post<ConnectionDTO>('/api/diagnostics/connections', {
      authType: 'api_token',
    });
    if (res.error) {
      setCreateError(errorText(res.error, 'Failed to create connection'));
      setStatus('Creating the connection failed.');
    } else {
      setStatus('Prototype connection created.');
      await fetchConnections();
    }
    setCreating(false);
  }

  async function handleHealthCheck(id: string) {
    setBusyId(id);
    setStatus('Running health check…');
    const res = await post<HealthDTO>(`/api/diagnostics/connections/${id}/health`);
    if (res.error) {
      setStatus(`Health check failed: ${errorText(res.error, 'unknown error')}`);
    } else if (res.data) {
      setStatus(`Health check complete: ${res.data.status}. ${res.data.remediation}`);
      await fetchConnections();
    }
    setBusyId(null);
  }

  async function handleRevoke(id: string) {
    if (
      !confirm(
        'Revoke this connection? Its stored credentials are deleted and any ' +
          'non-terminal jobs are cancelled. Existing snapshots are kept.',
      )
    ) {
      return;
    }
    setBusyId(id);
    setStatus('Revoking connection…');
    const res = await del(`/api/diagnostics/connections/${id}?remove=false`);
    if (res.status === 204) {
      setStatus('Connection revoked.');
      setConnections((prev) => prev.filter((c) => c.id !== id));
    } else {
      setStatus(`Revoke failed: ${errorText(res.error, 'unknown error')}`);
    }
    setBusyId(null);
  }

  return (
    <>
    <Breadcrumbs items={[DIAGNOSTICS_HOME, { label: 'Connections' }]} />
    <section className="diag-section" aria-labelledby="diag-connections-heading">
      <div className="diag-section__header-row">
        <h2 id="diag-connections-heading" className="diag-section__heading">
          Connections
        </h2>
        <div className="diag-card__actions">
          {/* Plain anchor: the start route 302s to Atlassian, it is not a page. */}
          <a href={OAUTH_START_PATH} className="diag-btn diag-btn--primary">
            Connect with Atlassian (OAuth)
          </a>
          <button
            type="button"
            className="diag-btn"
            onClick={handleCreate}
            disabled={creating}
          >
            {creating ? 'Creating…' : 'Create API-token connection'}
          </button>
        </div>
      </div>

      {oauthOutcome && (
        <div
          className={`diag-alert ${oauthResult === 'connected' ? '' : 'diag-alert--warning'}`}
          role="status"
          aria-live="polite"
        >
          <p className="diag-section__body">{oauthOutcome.message}</p>
          {oauthOutcome.canRetry && (
            <a href={OAUTH_START_PATH} className="diag-btn">
              Retry
            </a>
          )}
        </div>
      )}

      <p className="diag-section__body">
        API-token connections are prototype connections for local validation.
        Each connection below shows its status and health as text.
      </p>

      {createError && (
        <p role="alert" className="diag-alert diag-alert--error">
          {createError}
        </p>
      )}

      {/* Polite live region: announces the outcome of create/revoke/health. */}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {status}
      </p>

      {loading ? (
        <p className="diag-section__body">Loading connections…</p>
      ) : error ? (
        <div>
          <p role="alert" className="diag-alert diag-alert--error">
            {error}
          </p>
          <div className="diag-next-steps">
            <button type="button" className="diag-btn" onClick={fetchConnections}>
              Retry
            </button>
            <Link href="/admin/diagnostics" className="diag-btn">
              Back to Diagnostics home
            </Link>
          </div>
        </div>
      ) : connections.length === 0 ? (
        <p className="diag-section__body">
          No connections yet. Create an API-token connection to begin.
        </p>
      ) : (
        <ul className="diag-list" aria-label="Connections">
          {connections.map((conn) => (
            <li key={conn.id} className="diag-card">
              <div className="diag-card__head">
                <h3 className="diag-card__title">
                  <Link href={`/admin/diagnostics/connections/${conn.id}`}>
                    {conn.siteName || conn.siteUrl}
                  </Link>
                </h3>
                {conn.isPrototype && (
                  /*
                    Prototype marker on the row. The visible text and the
                    aria-label both contain "prototype", so the prototype status
                    is part of the accessible name and conveyed by text, never
                    colour alone (R4.3, R29.1).
                  */
                  <PrototypeBadge />
                )}
              </div>

              <p className="diag-card__meta">
                <span className="diag-card__url">{conn.siteUrl}</span>
              </p>

              <div className="diag-card__labels">
                <ConnectionStatusLabel status={conn.status} />
                {conn.healthStatus && <HealthStatusLabel status={conn.healthStatus} />}
              </div>

              {conn.healthRemediation && (
                <p className="diag-card__remediation">
                  <span className="diag-health__remediation-key">Remediation:</span>{' '}
                  {conn.healthRemediation}
                </p>
              )}

              <div className="diag-card__actions">
                <Link
                  href={`/admin/diagnostics/connections/${conn.id}`}
                  className="diag-btn"
                >
                  View details
                </Link>
                <button
                  type="button"
                  className="diag-btn"
                  onClick={() => handleHealthCheck(conn.id)}
                  disabled={busyId === conn.id}
                >
                  {busyId === conn.id ? 'Working…' : 'Health check'}
                </button>
                <button
                  type="button"
                  className="diag-btn diag-btn--danger"
                  onClick={() => handleRevoke(conn.id)}
                  disabled={busyId === conn.id}
                >
                  Revoke
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
    </>
  );
}
