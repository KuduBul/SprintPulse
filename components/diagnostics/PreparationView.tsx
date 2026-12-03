'use client';

/**
 * Preparation_View for a Snapshot (task 21.6, R26.4, R26.5, R26.7).
 *
 * People are hidden by default: no assignee or actor name is in the page or in
 * any accessible name until the Facilitator activates "Show assignee" on one
 * Work_Item. That fetches the single item with `?prepare=true` and keeps the
 * result in that row's component state ONLY: nothing goes to storage, the URL
 * or a shared store, so a reload or leaving the page hides it again. Only
 * display names are shown, never the pseudonymous reference.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type { ItemDetailDTO } from '@/lib/services';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, boardCrumbs, DIAGNOSTICS_HOME, CONNECTIONS_CRUMB } from '@/components/diagnostics/Breadcrumbs';
import type { Crumb } from '@/components/diagnostics/Breadcrumbs';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';

interface PrepareWorkItem {
  sourceId: string;
  data: { key?: string; title?: string };
}

interface PrepareSnapshot {
  id: string;
  connectionScopeId?: string;
  iteration?: { name?: string };
  workItems: PrepareWorkItem[];
}

export interface PreparationViewProps {
  snapshotId: string;
}

function eventLabel(data: Record<string, unknown>): string {
  const type = typeof data.type === 'string' ? data.type.replace(/_/g, ' ') : 'event';
  const utcMs = (data.at as { utcMs?: unknown } | undefined)?.utcMs;
  const when =
    typeof utcMs === 'number' && Number.isFinite(utcMs) ? new Date(utcMs).toISOString() : null;
  return when ? `${type} at ${when}` : type;
}

export function PreparationItem({ snapshotId, item }: { snapshotId: string; item: PrepareWorkItem }) {
  const { get } = useApi();
  const panelId = useId();
  // Component state only: lost when this row unmounts or the page reloads.
  const [detail, setDetail] = useState<ItemDetailDTO | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = item.data.key || item.sourceId;

  async function toggle() {
    if (revealed) {
      setRevealed(false);
      setDetail(null);
      return;
    }
    setLoading(true);
    setError(null);
    const res = await get<ItemDetailDTO>(
      `/api/diagnostics/snapshots/${snapshotId}/items/${encodeURIComponent(item.sourceId)}?prepare=true`,
    );
    setLoading(false);
    if (res.error || !res.data) {
      setError(errorText(res.error, 'Could not load this work item.'));
      return;
    }
    setDetail(res.data);
    setRevealed(true);
  }

  const actorsByEvent = new Map((detail?.people?.actors ?? []).map((a) => [a.eventId, a.displayName]));

  return (
    <li className="diag-prepare-item">
      <div className="diag-section__header-row">
        <span>
          <strong>{label}</strong>
          {item.data.title ? <> — {item.data.title}</> : null}
        </span>
        <button
          type="button"
          className="diag-btn"
          aria-expanded={revealed}
          aria-controls={panelId}
          aria-label={`${revealed ? 'Hide' : 'Show'} assignee for ${label}`}
          onClick={toggle}
          disabled={loading}
        >
          {loading ? 'Loading…' : revealed ? 'Hide assignee' : 'Show assignee'}
        </button>
      </div>
      <div id={panelId} className="diag-prepare-item__people" aria-live="polite">
        {error && (
          <p role="alert" className="diag-alert diag-alert--error">
            {error}
          </p>
        )}
        {revealed && detail && (
          <>
            <p>
              <span className="diag-muted">Assignee:</span>{' '}
              {detail.people?.assignee?.displayName ?? 'No assignee recorded'}
            </p>
            {detail.events.length > 0 && (
              <ol className="diag-timeline" aria-label={`Changes for ${label}`}>
                {detail.events.map((ev) => (
                  <li key={ev.eventId} className="diag-timeline__item">
                    <span className="diag-timeline__type">{eventLabel(ev.data)}</span>
                    <span className="diag-timeline__change">
                      {actorsByEvent.get(ev.eventId) ?? 'No person recorded'}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </li>
  );
}

export function PreparationView({ snapshotId }: PreparationViewProps) {
  const { get } = useApi();
  const [snapshot, setSnapshot] = useState<PrepareSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<PrepareSnapshot>(`/api/diagnostics/snapshots/${snapshotId}`);
    if (res.error) setError(errorText(res.error, 'Failed to load the snapshot.'));
    else if (res.data) setSnapshot(res.data);
    setLoading(false);
  }, [get, snapshotId]);

  useEffect(() => {
    load();
  }, [load]);

  const scopeId = snapshot?.connectionScopeId ?? null;
  const board = useBoardContext(scopeId);
  const snapshotCrumb = {
    label: snapshot?.iteration?.name || 'Snapshot',
    href: `/admin/diagnostics/snapshots/${snapshotId}`,
  } as const;
  const trail: Crumb[] = [
    ...(scopeId ? boardCrumbs(scopeId, board) : [DIAGNOSTICS_HOME, CONNECTIONS_CRUMB]),
    snapshotCrumb,
    { label: 'Preparation view' },
  ];
  return (
    <>
    <Breadcrumbs items={trail} />
    <section className="diag-section" aria-labelledby="diag-prepare-heading">
      <div className="diag-section__header-row">
        <h2 id="diag-prepare-heading" className="diag-section__heading">
          Preparation view
        </h2>
        <Link href={`/admin/diagnostics/snapshots/${snapshotId}`} className="diag-btn">
          Back to snapshot
        </Link>
      </div>
      <p className="diag-section__body">
        Names are hidden. Use “Show assignee” on one work item to reveal its assignee and the people
        behind its changes. Revealed names are cleared when you reload or leave this page.
      </p>
      {loading ? (
        <p className="diag-section__body">Loading work items…</p>
      ) : error || !snapshot ? (
        <div>
          <p role="alert" className="diag-alert diag-alert--error">
            {error ?? 'This snapshot could not be found.'}
          </p>
          <div className="diag-next-steps">
            <button type="button" className="diag-btn" onClick={load}>
              Retry
            </button>
            <Link href={`/admin/diagnostics/snapshots/${snapshotId}`} className="diag-btn">
              Back to snapshot
            </Link>
          </div>
        </div>
      ) : snapshot.workItems.length === 0 ? (
        <p className="diag-section__body">This snapshot has no work items.</p>
      ) : (
        <ul className="diag-list diag-list--plain" aria-label="Work items">
          {snapshot.workItems.map((item) => (
            <PreparationItem key={item.sourceId} snapshotId={snapshotId} item={item} />
          ))}
        </ul>
      )}
    </section>
    </>
  );
}
