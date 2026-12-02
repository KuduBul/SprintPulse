'use client';

/**
 * Scope → Team link form for the Delivery Diagnostics connection detail page
 * (task 16.3, R7.2).
 *
 * Client component: it lists the scopes a Connection can see, lets the
 * Facilitator pick one, pick a Team (reusing the existing
 * `components/admin/TeamSelector`), and link them. It then lists the existing
 * links for the Connection.
 *
 * It reuses `TeamSelector` exactly as the poll form does — the same dropdown,
 * the same `/api/teams` fetch, the same accessible label/error wiring — so the
 * scope→Team picker matches how Teams are chosen elsewhere in admin.
 *
 * Accessibility (R29.1): the scope picker is a labelled `<select>`; the submit
 * is a keyboard-operable `<button>`; a polite live region announces the link
 * result and any failure as text.
 *
 * Each linked scope links on to its Scope page (Iterations / refresh) and its
 * minimal Mapping page (task 16.4); the ConnectionScope id is the `[id]`/
 * `[scopeId]` path param for both.
 *
 * API routes called:
 * - GET  /api/diagnostics/connections/{id}/scopes        (ScopeSummary[])
 * - GET  /api/diagnostics/connection-scopes?connectionId (ConnectionScopeDTO[])
 * - POST /api/diagnostics/connection-scopes              (link)
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import { TeamSelector } from '@/components/admin/TeamSelector';
import type { ConnectionScopeDTO } from '@/lib/services';
import type { ScopeSummary } from '@/lib/diagnostics/connectors/port';
import { errorText } from '@/components/diagnostics/errorText';

export interface ScopeLinkFormProps {
  connectionId: string;
  /** When false, discovery is unavailable until a healthy health check. */
  canDiscover: boolean;
}

export function ScopeLinkForm({ connectionId, canDiscover }: ScopeLinkFormProps) {
  const { get, post } = useApi();

  const [scopes, setScopes] = useState<ScopeSummary[]>([]);
  const [scopesLoading, setScopesLoading] = useState(canDiscover);
  const [scopesError, setScopesError] = useState<string | null>(null);

  const [links, setLinks] = useState<ConnectionScopeDTO[]>([]);

  const [scopeId, setScopeId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [teamError, setTeamError] = useState<string | undefined>(undefined);
  const [linking, setLinking] = useState(false);
  const [status, setStatus] = useState('');

  const fetchScopes = useCallback(async () => {
    if (!canDiscover) return;
    setScopesLoading(true);
    setScopesError(null);
    const res = await get<ScopeSummary[]>(
      `/api/diagnostics/connections/${connectionId}/scopes`,
    );
    if (res.error) {
      setScopesError(errorText(res.error, 'Failed to load scopes'));
    } else if (res.data) {
      setScopes(res.data);
    }
    setScopesLoading(false);
  }, [get, connectionId, canDiscover]);

  const fetchLinks = useCallback(async () => {
    const res = await get<ConnectionScopeDTO[]>(
      `/api/diagnostics/connection-scopes?connectionId=${connectionId}`,
    );
    if (res.data) setLinks(res.data);
  }, [get, connectionId]);

  useEffect(() => {
    fetchScopes();
    fetchLinks();
  }, [fetchScopes, fetchLinks]);

  async function handleLink(e: React.FormEvent) {
    e.preventDefault();
    setTeamError(undefined);
    if (!scopeId) {
      setStatus('Select a scope to link.');
      return;
    }
    if (!teamId) {
      setTeamError('Select a team to link this scope to.');
      return;
    }
    setLinking(true);
    setStatus('Linking scope to team…');
    const res = await post<ConnectionScopeDTO>('/api/diagnostics/connection-scopes', {
      connectionId,
      scopeId,
      teamId,
    });
    if (res.error) {
      setStatus(`Link failed: ${errorText(res.error, 'unknown error')}`);
      if (res.error.code?.startsWith('SCOPE_LINK_TEAM')) {
        setTeamError(res.error.message);
      }
    } else {
      setStatus('Scope linked to team.');
      setScopeId('');
      setTeamId('');
      await fetchLinks();
    }
    setLinking(false);
  }

  const scopeName = (id: string) => scopes.find((s) => s.id === id)?.name ?? id;

  return (
    <section className="diag-section" aria-labelledby="diag-scope-heading">
      <h2 id="diag-scope-heading" className="diag-section__heading">
        Scopes
      </h2>
      <p className="diag-section__body">
        Link a scope this connection can see to one of your teams.
      </p>

      {!canDiscover ? (
        <p className="diag-alert diag-alert--warning">
          Run a successful health check before discovering scopes. Scope
          discovery is only available while the connection is healthy.
        </p>
      ) : scopesLoading ? (
        <p className="diag-section__body">Loading scopes…</p>
      ) : scopesError ? (
        <div>
          <p role="alert" className="diag-alert diag-alert--error">
            {scopesError}
          </p>
          <button type="button" className="diag-btn" onClick={fetchScopes}>
            Retry
          </button>
        </div>
      ) : (
        <form onSubmit={handleLink} className="diag-form">
          <div className="diag-field">
            <label htmlFor="diag-scope-select" className="diag-field__label">
              Scope <span aria-hidden="true">*</span>
            </label>
            <select
              id="diag-scope-select"
              className="diag-select"
              value={scopeId}
              onChange={(e) => setScopeId(e.target.value)}
              required
              aria-required="true"
            >
              <option value="">Select a scope…</option>
              {scopes.map((scope) => (
                <option key={scope.id} value={scope.id}>
                  {scope.name}
                </option>
              ))}
            </select>
            {scopes.length === 0 && (
              <p className="diag-field__hint">
                No scopes available for this connection.
              </p>
            )}
          </div>

          {/* Reuse the existing admin TeamSelector for the scope → Team picker. */}
          <TeamSelector value={teamId} onChange={setTeamId} required error={teamError} />

          <button
            type="submit"
            className="diag-btn diag-btn--primary"
            disabled={linking || !scopeId}
          >
            {linking ? 'Linking…' : 'Link scope to team'}
          </button>
        </form>
      )}

      {/* Polite live region for the link outcome. */}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {status}
      </p>

      <h3 className="diag-subheading">Linked scopes</h3>
      {links.length === 0 ? (
        <p className="diag-section__body">No scopes are linked yet.</p>
      ) : (
        <ul className="diag-list diag-list--plain" aria-label="Linked scopes">
          {links.map((link) => (
            <li key={link.id} className="diag-link-row">
              <span className="diag-link-row__scope">{link.scopeName || scopeName(link.scopeId)}</span>
              <span className="diag-link-row__sep" aria-hidden="true">→</span>
              <span className="diag-link-row__team">Team {link.teamId}</span>
              <span className="diag-link-row__actions">
                <Link href={`/admin/diagnostics/scopes/${link.id}`} className="diag-btn">
                  Iterations
                </Link>
                <Link
                  href={`/admin/diagnostics/scopes/${link.id}/mapping`}
                  className="diag-btn"
                >
                  Mapping
                </Link>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
