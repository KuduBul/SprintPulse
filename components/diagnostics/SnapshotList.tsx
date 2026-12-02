'use client';

/**
 * Snapshot list for one Connection_Scope (task 21.3, R28.7, R29.12).
 *
 * Shows the latest revision per Iteration with a link to its detail page. Gaps
 * are derived by the API on read and shown as text markers between entries
 * (newest first, so a marker sits between an entry and the next older one).
 * Earlier Snapshots stay listed whatever a later job did.
 *
 * No people appear here: the list API never returns them.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import { QualityStateLabel } from '@/components/diagnostics/labels';
import type { SnapshotListDTO, SnapshotSummaryDTO } from '@/lib/services';
import type { QualityState } from '@/lib/diagnostics/core/types';
import { errorText } from '@/components/diagnostics/errorText';

export interface SnapshotListProps {
  scopeId: string;
}

function formatUtc(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  return `${new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(ms))} UTC`;
}

function GapMarker({ missing }: { missing: { id: string; name: string }[] }) {
  const names = missing.map((m) => m.name).join(', ');
  return (
    <li className="diag-gap" aria-label="Iteration gap">
      <strong>Gap:</strong> {missing.length} closed{' '}
      {missing.length === 1 ? 'iteration has' : 'iterations have'} no published snapshot
      between this snapshot and the next older one ({names}).
    </li>
  );
}

export function SnapshotList({ scopeId }: SnapshotListProps) {
  const { get } = useApi();
  const [data, setData] = useState<SnapshotListDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<SnapshotListDTO>(
      `/api/diagnostics/connection-scopes/${scopeId}/snapshots`,
    );
    if (res.error) setError(errorText(res.error, 'Failed to load snapshots.'));
    else if (res.data) setData(res.data);
    setLoading(false);
  }, [get, scopeId]);

  useEffect(() => {
    load();
  }, [load]);

  // Newest first; gapBefore on an entry sits between it and the next older one.
  const entries: SnapshotSummaryDTO[] = data ? [...data.snapshots].reverse() : [];

  return (
    <section className="diag-section" aria-labelledby="diag-snapshots-heading">
      <h2 id="diag-snapshots-heading" className="diag-section__heading">
        Published snapshots
      </h2>
      {loading ? (
        <p className="diag-section__body" role="status">
          Loading snapshots…
        </p>
      ) : error ? (
        <div>
          <p role="alert" className="diag-alert diag-alert--error">
            {error}
          </p>
          <button type="button" className="diag-btn" onClick={load}>
            Retry
          </button>
        </div>
      ) : entries.length === 0 ? (
        <p className="diag-section__body">No snapshots have been published for this scope yet.</p>
      ) : (
        <>
          {!data?.gapsAvailable && (
            <p className="diag-alert diag-alert--warning" role="status">
              Iteration gaps could not be checked because the iteration list is unavailable
              right now. The snapshots below are still correct.
            </p>
          )}
          <ul className="diag-list" aria-label="Published snapshots">
            {entries.flatMap((s) => {
              const row = (
                <li key={s.id} className="diag-card">
                  <div className="diag-card__head">
                    <h3 className="diag-card__title">
                      <Link href={`/admin/diagnostics/snapshots/${s.id}`}>{s.iterationName}</Link>
                    </h3>
                  </div>
                  <div className="diag-card__labels">
                    <QualityStateLabel qualityState={s.qualityState as QualityState} />
                  </div>
                  <p className="diag-card__meta">
                    Revision {s.revision ?? '—'} · As of {formatUtc(s.asOf)}
                    {s.continuityFlags.length > 0 && (
                      <> · Continuity flags: {s.continuityFlags.join(', ')}</>
                    )}
                  </p>
                </li>
              );
              return s.gapBefore ? [row, <GapMarker key={`${s.id}-gap`} missing={s.gapBefore} />] : [row];
            })}
          </ul>
        </>
      )}
    </section>
  );
}
