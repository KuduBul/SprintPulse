'use client';

/**
 * Scope page for the Delivery Diagnostics Evidence_View (task 16.4).
 *
 * Lists every Iteration for a Connection_Scope and lets the Facilitator request
 * an evidence refresh for one of them. It is a Client Component because the
 * refresh buttons kick off a job and must route to the progress page
 * immediately, and because the As_Of override and per-row busy state are
 * interactive.
 *
 * Behaviour:
 * - Iterations come from `GET .../iterations` (`IterationSummary[]`, already
 *   ordered start-time descending by the service). MULTIPLE active Iterations
 *   are rendered as SEPARATE rows — they are never merged into one — so a scope
 *   running two sprints at once shows both, each refreshable on its own (R7.8).
 * - An optional As_Of override (`datetime-local`) applies to the next refresh.
 *   When it is blank, the server resolves the As_Of_Time itself (closed
 *   Iteration → completion time; R9) so the Facilitator does not have to supply
 *   one. The local value is converted to a UTC ISO string with offset for the
 *   `refreshSchema` (`asOf: z.iso.datetime({ offset: true })`).
 * - Refresh and Re-pull both POST `.../refresh` with
 *   `{ iterationId, asOf?, repull? }`. Refresh omits `repull`; Re-pull sends
 *   `repull: true` to force a fresh job even when a published Snapshot already
 *   satisfies the request (R27.8/R27.9).
 *
 * Navigation on the refresh result:
 * - `{ jobId }` (202): a job was enqueued → route to the job progress page at
 *   `/admin/diagnostics/jobs/{jobId}` (task 16.5 builds that page).
 * - `{ snapshotId }` (200): a published Snapshot already satisfies the request
 *   (only possible without re-pull) → route to the snapshot detail page at
 *   `/admin/diagnostics/snapshots/{snapshotId}` (task 16.6 builds that page).
 *
 * A 400 AS_OF_OUT_OF_RANGE (the override fell outside the permitted range,
 * R9.11) is shown as text naming the violated bound; no job is created.
 *
 * Accessibility (R29.1): the Iteration list is a labelled list; each row shows
 * the Iteration state as text; the As_Of field has a visible label and a hint;
 * Refresh / Re-pull are keyboard-operable `<button>`s; a polite live region
 * announces the refresh outcome and any failure as text.
 *
 * API routes called:
 * - GET  /api/diagnostics/connection-scopes/{id}/iterations  (IterationSummary[])
 * - POST /api/diagnostics/connection-scopes/{id}/refresh      ({ jobId } | { snapshotId })
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { EXPERIMENTS_NAV_ENABLED } from '@/lib/diagnostics/flag';
import { useApi } from '@/lib/hooks/useApi';
import type { IterationSummary } from '@/lib/diagnostics/core/types';
import type { RefreshResult } from '@/lib/services';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, boardCrumbs } from '@/components/diagnostics/Breadcrumbs';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';

export interface ScopeIterationsProps {
  scopeId: string;
}

/** Human-readable Iteration state text (colour is never the only signal). */
const STATE_LABEL: Record<IterationSummary['state'], string> = {
  active: 'Active',
  future: 'Future',
  closed: 'Closed',
};

/** Render a UTC ISO string in the browser locale, or a dash when absent. */
function formatInstant(iso: string | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toLocaleString();
}

/**
 * Convert a `datetime-local` value (wall-clock, no zone) into a UTC ISO string
 * with offset, as `refreshSchema.asOf` expects. Returns `undefined` for a blank
 * input so the server resolves the As_Of_Time itself.
 */
function asOfToIso(local: string): string | undefined {
  const trimmed = local.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}

export function ScopeIterations({ scopeId }: ScopeIterationsProps) {
  const router = useRouter();
  const { get, post } = useApi();
  const board = useBoardContext(scopeId);

  const [iterations, setIterations] = useState<IterationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /** Optional As_Of override as a `datetime-local` wall-clock value. */
  const [asOf, setAsOf] = useState('');
  /** `${iterationId}:${mode}` of the row action currently running. */
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [status, setStatus] = useState('');

  const fetchIterations = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<IterationSummary[]>(
      `/api/diagnostics/connection-scopes/${scopeId}/iterations`,
    );
    if (res.error) {
      setError(errorText(res.error, 'Failed to load iterations'));
    } else if (res.data) {
      setIterations(res.data);
    }
    setLoading(false);
  }, [get, scopeId]);

  useEffect(() => {
    fetchIterations();
  }, [fetchIterations]);

  async function runRefresh(iterationId: string, repull: boolean) {
    const key = `${iterationId}:${repull ? 'repull' : 'refresh'}`;
    setBusyKey(key);
    setStatus(repull ? 'Re-pulling evidence…' : 'Requesting a refresh…');

    const asOfIso = asOfToIso(asOf);
    const body: { iterationId: string; asOf?: string; repull?: boolean } = {
      iterationId,
    };
    if (asOfIso !== undefined) body.asOf = asOfIso;
    if (repull) body.repull = true;

    const res = await post<RefreshResult>(
      `/api/diagnostics/connection-scopes/${scopeId}/refresh`,
      body,
    );

    if (res.error) {
      if (res.error.code === 'AS_OF_OUT_OF_RANGE') {
        const details = res.error.details as { bound?: string } | undefined;
        setStatus(
          `The As_Of time is out of range${
            details?.bound ? ` (${details.bound} bound)` : ''
          }. No refresh was started. Clear or adjust the As_Of override and try again.`,
        );
      } else {
        setStatus(`Refresh failed: ${errorText(res.error, 'unknown error')}`);
      }
      setBusyKey(null);
      return;
    }

    const result = res.data;
    if (result && 'jobId' in result) {
      setStatus('Refresh started. Opening the progress page…');
      // 16.5 builds the job progress page; route to it with the returned jobId.
      router.push(`/admin/diagnostics/jobs/${result.jobId}`);
      return;
    }
    if (result && 'snapshotId' in result) {
      setStatus('A published snapshot already exists. Opening it…');
      // 16.6 builds the snapshot detail page; route to it.
      router.push(`/admin/diagnostics/snapshots/${result.snapshotId}`);
      return;
    }

    setStatus('Refresh returned no job or snapshot.');
    setBusyKey(null);
  }

  const trail = boardCrumbs(scopeId, board).map((c, i, all) =>
    i === all.length - 1 ? { label: c.label } : c,
  );
  return (
    <>
      <Breadcrumbs items={trail} />
      <section className="diag-section" aria-labelledby="diag-scope-page-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-scope-page-heading" className="diag-section__heading">
            Iterations
          </h2>
          <Link
            href={`/admin/diagnostics/scopes/${scopeId}/mapping`}
            className="diag-btn"
          >
            Mapping
          </Link>
          {EXPERIMENTS_NAV_ENABLED && (
            <Link
              href={`/admin/diagnostics/scopes/${scopeId}/definitions`}
              className="diag-btn"
            >
              Definitions
            </Link>
          )}
        </div>

        <p className="diag-section__body">
          Pick an Iteration to refresh. When several Iterations are active at
          once, each is listed and refreshed separately. An optional As_Of
          override applies to your next refresh; leave it blank to let the server
          choose the As_Of time (for a closed Iteration that is its completion
          time).
        </p>

        <div className="diag-form">
          <div className="diag-field">
            <label htmlFor="diag-asof" className="diag-field__label">
              As_Of override (optional)
            </label>
            <input
              id="diag-asof"
              type="datetime-local"
              className="diag-input"
              value={asOf}
              onChange={(e) => setAsOf(e.target.value)}
            />
            <p id="diag-asof-hint" className="diag-field__hint">
              Leave blank to let the server resolve the As_Of time. The time you
              enter is read in your browser timezone and sent as UTC.
            </p>
            {asOf.trim() !== '' && (
              <p className="diag-field__hint">
                <button
                  type="button"
                  className="diag-btn"
                  onClick={() => setAsOf('')}
                >
                  Clear As_Of override
                </button>
              </p>
            )}
          </div>
        </div>

        {/* Polite live region for the refresh outcome. */}
        <p className="diag-sr-live" role="status" aria-live="polite">
          {status}
        </p>
      </section>

      <section className="diag-section" aria-labelledby="diag-iterations-heading">
        <h2 id="diag-iterations-heading" className="diag-section__heading">
          Iteration list
        </h2>

        {loading ? (
          <p className="diag-section__body">Loading iterations…</p>
        ) : error ? (
          <div>
            <p role="alert" className="diag-alert diag-alert--error">
              {error}
            </p>
            <div className="diag-next-steps">
              <button type="button" className="diag-btn" onClick={fetchIterations}>
                Retry
              </button>
              <Link
                href={
                  board.connectionId
                    ? `/admin/diagnostics/connections/${board.connectionId}`
                    : '/admin/diagnostics/connections'
                }
                className="diag-btn"
              >
                {board.connectionId ? 'Back to connection' : 'Back to connections'}
              </Link>
            </div>
          </div>
        ) : iterations.length === 0 ? (
          <p className="diag-section__body">
            No iterations are available for this scope.
          </p>
        ) : (
          <ul className="diag-list" aria-label="Iterations">
            {iterations.map((it) => {
              const refreshKey = `${it.id}:refresh`;
              const repullKey = `${it.id}:repull`;
              const rowBusy = busyKey === refreshKey || busyKey === repullKey;
              return (
                <li key={it.id} className="diag-card">
                  <div className="diag-card__head">
                    <h3 className="diag-card__title">{it.name}</h3>
                    <span
                      className={`diag-badge diag-iter-state diag-iter-state--${it.state}`}
                    >
                      {STATE_LABEL[it.state]}
                    </span>
                  </div>

                  <dl className="diag-iter-meta">
                    <div className="diag-iter-meta__row">
                      <dt className="diag-iter-meta__key">Start</dt>
                      <dd className="diag-iter-meta__val">
                        {formatInstant(it.startTime)}
                      </dd>
                    </div>
                    <div className="diag-iter-meta__row">
                      <dt className="diag-iter-meta__key">Planned end</dt>
                      <dd className="diag-iter-meta__val">
                        {formatInstant(it.endTime)}
                      </dd>
                    </div>
                    <div className="diag-iter-meta__row">
                      <dt className="diag-iter-meta__key">Completed</dt>
                      <dd className="diag-iter-meta__val">
                        {formatInstant(it.completionTime)}
                      </dd>
                    </div>
                  </dl>

                  {it.goal && (
                    <p className="diag-card__remediation">
                      <span className="diag-health__remediation-key">Goal:</span>{' '}
                      {it.goal}
                    </p>
                  )}

                  <div className="diag-card__actions">
                    <button
                      type="button"
                      className="diag-btn diag-btn--primary"
                      onClick={() => runRefresh(it.id, false)}
                      disabled={rowBusy}
                    >
                      {busyKey === refreshKey ? 'Refreshing…' : 'Refresh'}
                    </button>
                    <button
                      type="button"
                      className="diag-btn"
                      onClick={() => runRefresh(it.id, true)}
                      disabled={rowBusy}
                    >
                      {busyKey === repullKey ? 'Re-pulling…' : 'Re-pull'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
