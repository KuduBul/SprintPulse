'use client';
/**
 * "Start retro from these signals" (flow-experiment-support R22).
 *
 * DATA POLICY: the only values sent are validated ticket keys, fixed category
 * names, the Iteration id and the Sprint display name (see buildRetroPayload).
 * The signal text and file name are never read here.
 */
import { useId, useMemo, useState } from 'react';
import { useApi } from '@/lib/hooks/useApi';
import { isRetroEnabled } from '@/lib/featureFlags';
import { buildRetroPayload } from '@/lib/diagnostics/signals/retroPayload';
import type { SignalRow } from '@/lib/diagnostics/signals/parseSignalsCsv';
import { PollUrlDisplay } from '@/components/admin/PollUrlDisplay';
import { QRCodeDisplay } from '@/components/admin/QRCodeDisplay';
import { describeApiError } from './format';

export interface StartRetroFromSignalsProps {
  experimentId: string;
  iterationId: string;
  sprintName: string;
  rows: readonly SignalRow[];
}

interface CreatedRetro {
  pollId: string;
  boardId: string;
  accessToken: string;
  title: string;
  laneCount: number;
  cardCount: number;
}

export function StartRetroFromSignals({ experimentId, iterationId, sprintName, rows }: StartRetroFromSignalsProps) {
  const { post } = useApi();
  const headingId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedRetro | null>(null);

  const payload = useMemo(() => buildRetroPayload(rows), [rows]);

  if (!isRetroEnabled()) return null;

  const facilitatorHref = created ? `/admin/polls/${created.pollId}/facilitate` : null;
  const shareUrl = created ? `${window.location.origin}/poll/${created.accessToken}` : null;

  async function start() {
    if (busy || payload.categories.length === 0 || payload.tooMany) return;
    setBusy(true);
    setError(null);
    // The body is built from the allow-listed payload only.
    const res = await post<CreatedRetro>(`/api/diagnostics/experiments/${experimentId}/discussion-retro`, {
      iterationId,
      sprintName,
      categories: payload.categories,
    });
    setBusy(false);
    if (res.error || !res.data) {
      setError(describeApiError(res.error, 'The retro board could not be created.'));
      return;
    }
    setCreated(res.data);
    // New tab, so this tab and the loaded file stay as they are.
    window.open(`/admin/polls/${res.data.pollId}/facilitate`, '_blank', 'noopener,noreferrer');
  }

  return (
    <section className="diag-section" aria-labelledby={headingId}>
      <h3 id={headingId} className="diag-section__heading">
        Retro from these signals
      </h3>
      <p className="diag-section__body">
        Creates a SprintPulse retro board with one column per category and one card per ticket key. Only ticket
        keys and category names are sent; the signal text stays in this tab.
      </p>
      {payload.categories.length === 0 && (
        <p className="diag-section__body">The file has no valid ticket keys, so there is nothing to start a retro from.</p>
      )}
      {payload.skippedRows > 0 && payload.categories.length > 0 && (
        <p className="diag-section__body">
          {payload.skippedRows} {payload.skippedRows === 1 ? 'row has' : 'rows have'} no valid ticket key and will not
          become cards.
        </p>
      )}
      {payload.tooMany && (
        <p role="alert" className="diag-alert diag-alert--error">
          A retro can start from at most 500 ticket keys; this file has {payload.cardCount}.
        </p>
      )}
      {!created && payload.categories.length > 0 && !payload.tooMany && (
        <div className="diag-next-steps">
          <button type="button" className="diag-btn diag-btn--primary" disabled={busy} onClick={() => void start()}>
            {busy ? 'Starting retro…' : 'Start retro from these signals'}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="diag-alert diag-alert--error">
          {error}
        </p>
      )}
      {created && facilitatorHref && shareUrl && (
        <div role="status" aria-live="polite">
          <p className="diag-section__body">
            Retro board created: {created.laneCount} {created.laneCount === 1 ? 'column' : 'columns'},{' '}
            {created.cardCount} {created.cardCount === 1 ? 'card' : 'cards'}. It opened in a new tab.
          </p>
          <div className="diag-next-steps">
            <a href={facilitatorHref} target="_blank" rel="noopener noreferrer" className="diag-btn">
              Open the retro board<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </div>
          <p className="diag-section__body">Share this link or QR code with participants:</p>
          <PollUrlDisplay url={shareUrl} />
          <QRCodeDisplay url={shareUrl} />
        </div>
      )}
    </section>
  );
}
