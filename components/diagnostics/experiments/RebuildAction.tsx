'use client';

/**
 * "Rebuild with current definitions" action for a published Snapshot
 * (flow-experiment-support task 16.1; R13.5, R14.4).
 *
 * The action first asks for a RESTAGE: the stored source data is evaluated again
 * under the current definitions with no source request, and the result is
 * published as a new revision. When a restage is not possible (the stored data
 * was removed, or a field the definitions need was never retrieved) the server
 * says so and the screen offers a RE-PULL from the source instead, with the
 * reason in plain text. The published Snapshot is never altered.
 *
 * Accessibility: both actions are buttons; the outcome and the reason are text
 * in an alert/status region.
 *
 * API routes called:
 * - POST /api/diagnostics/snapshots/{snapshotId}/restage            ({ jobId })
 * - POST /api/diagnostics/connection-scopes/{scopeId}/refresh       ({ iterationId, repull: true })
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { useApi } from '@/lib/hooks/useApi';

export interface RebuildActionProps {
  snapshotId: string;
  connectionScopeId: string;
  iterationId: string;
}

const REASON_TEXT: Record<string, string> = {
  PAYLOADS_PURGED: 'The stored source data for this snapshot has been removed.',
  FIELD_NOT_RETRIEVED:
    'The current definitions need data that this snapshot never retrieved from the source.',
  NO_SOURCE_JOB: 'The original extraction for this snapshot is not available.',
};

export function RebuildAction({ snapshotId, connectionScopeId, iterationId }: RebuildActionProps) {
  const router = useRouter();
  const { post } = useApi();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [needsRepull, setNeedsRepull] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rebuildRef = useRef<HTMLButtonElement>(null);
  const repullRef = useRef<HTMLButtonElement>(null);
  const [returnFocus, setReturnFocus] = useState<'rebuild' | 'repull' | null>(null);

  // A disabled button cannot keep focus, so put it back once the request ends.
  useEffect(() => {
    if (busy || returnFocus === null) return;
    (returnFocus === 'repull' && needsRepull ? repullRef : rebuildRef).current?.focus();
    setReturnFocus(null);
  }, [busy, returnFocus, needsRepull]);

  async function rebuild() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNeedsRepull(null);
    setStatus('Rebuilding from the stored data…');
    const res = await post<{ jobId: string }>(`/api/diagnostics/snapshots/${snapshotId}/restage`);
    if (res.data) {
      setStatus('Rebuild started. Opening the progress page…');
      router.push(`/admin/diagnostics/jobs/${res.data.jobId}`);
      return;
    }
    setBusy(false);
    setStatus('');
    setReturnFocus(res.error?.code === 'RESTAGE_UNAVAILABLE' ? 'repull' : 'rebuild');
    if (res.error?.code === 'RESTAGE_UNAVAILABLE') {
      const reason = (res.error.details as { reason?: string } | undefined)?.reason;
      setNeedsRepull(
        `${(reason && REASON_TEXT[reason]) || res.error.message} A re-pull from the source is required.`,
      );
      return;
    }
    setError(res.error?.message || 'The rebuild could not be started.');
  }

  async function repull() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('Requesting a re-pull from the source…');
    const res = await post<{ jobId: string } | { snapshotId: string }>(
      `/api/diagnostics/connection-scopes/${connectionScopeId}/refresh`,
      { iterationId, repull: true },
    );
    if (res.data && 'jobId' in res.data) {
      router.push(`/admin/diagnostics/jobs/${res.data.jobId}`);
      return;
    }
    setBusy(false);
    setStatus('');
    setReturnFocus('repull');
    setError(res.error?.message || 'The re-pull could not be started.');
  }

  return (
    <div>
      <p className="diag-section__cta">
        <button
          type="button"
          ref={rebuildRef}
          className="diag-btn"
          onClick={() => void rebuild()}
          disabled={busy}
          aria-describedby="diag-rebuild-hint"
        >
          {PHRASES.rebuildWithCurrentDefinitions}
        </button>
      </p>
      <p id="diag-rebuild-hint" className="diag-field__hint">
        Evaluates the stored source data again under the current definitions and publishes a new
        revision. No request is sent to the source, and this snapshot is not changed.
      </p>

      {needsRepull && (
        <div role="alert" className="diag-alert diag-alert--warning">
          <p>{needsRepull}</p>
          <button
            type="button"
            ref={repullRef}
            className="diag-btn"
            onClick={() => void repull()}
            disabled={busy}
          >
            Re-pull from the source
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="diag-alert diag-alert--error">
          {error}
        </p>
      )}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {status}
      </p>
    </div>
  );
}
