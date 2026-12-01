'use client';

/**
 * Offer to set `blockingRecordedSince` when an experiment moves to Running
 * (flow-experiment-support task 14.6; R15.7, FX13).
 *
 * The date is OFFERED and never applied automatically:
 *  - The component reads the current Definitions, works out the default (the
 *    first experiment Iteration's start date in the business timezone) and
 *    skips itself when the saved date is already on or before it.
 *  - Accept saves exactly one new Team_Configuration version through the
 *    existing versioned definitions route (`baseVersion`), which audits it. A
 *    stale `baseVersion` shows the conflict and offers a reload.
 *  - Decline closes the dialog and sends nothing.
 *
 * Accessibility: a modal `role="dialog"` named by its heading and described by
 * the approved phrase; focus moves to the heading on open, Tab and Shift+Tab
 * stay inside, Escape declines, and focus returns to the control that opened
 * it. Outcomes are text, never colour alone.
 *
 * API routes called:
 * - GET /api/diagnostics/connection-scopes/{id}/definitions
 * - PUT /api/diagnostics/connection-scopes/{id}/definitions  ({ baseVersion, definitions })
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { useApi } from '@/lib/hooks/useApi';
import {
  defaultBlockingRecordedSince,
  shouldOfferBlockingRecordedSince,
} from '@/lib/diagnostics/core/blockingOffer';
import type { Definitions } from '@/lib/diagnostics/definitions';

export type OfferOutcome = 'accepted' | 'declined' | 'skipped' | 'error';

export interface BlockingRecordedSinceOfferProps {
  scopeId: string;
  /** Start times (UTC ISO) of the experiment Iterations; the earliest sets the default. */
  experimentStartTimes: readonly (string | undefined)[];
  /** Called once when the offer ends. `message` is plain text for a live region. */
  onClose: (outcome: OfferOutcome, message: string) => void;
}

interface DefinitionsResponse {
  version: number;
  definitions: Definitions;
  timezone: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function BlockingRecordedSinceOffer({
  scopeId,
  experimentStartTimes,
  onClose,
}: BlockingRecordedSinceOfferProps) {
  const { get, request } = useApi();
  const [loaded, setLoaded] = useState<DefinitionsResponse | null>(null);
  const [date, setDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  /** The control focused before the dialog opened; focus returns to it. */
  const openerRef = useRef<HTMLElement | null>(null);
  const closedRef = useRef(false);
  const startTimesRef = useRef(experimentStartTimes);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const finish = useCallback((outcome: OfferOutcome, message: string) => {
    if (closedRef.current) return;
    closedRef.current = true;
    onCloseRef.current(outcome, message);
  }, []);

  const load = useCallback(async () => {
    setError(null);
    setConflict(false);
    const res = await get<DefinitionsResponse>(
      `/api/diagnostics/connection-scopes/${scopeId}/definitions`,
    );
    if (closedRef.current) return;
    if (res.error || !res.data) {
      finish('error', 'Could not check the blocking recorded-since date, so no offer was made.');
      return;
    }
    const proposed = defaultBlockingRecordedSince(startTimesRef.current, res.data.timezone);
    if (!shouldOfferBlockingRecordedSince(res.data.definitions.blockingRecordedSince, proposed)) {
      finish('skipped', '');
      return;
    }
    setLoaded(res.data);
    setDate(proposed ?? '');
  }, [get, scopeId, finish]);

  useEffect(() => {
    // Reset on every mount: React may run this effect twice in development.
    closedRef.current = false;
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void load();
    return () => {
      closedRef.current = true;
      // Return focus to the control that opened the offer.
      openerRef.current?.focus();
    };
  }, [load]);

  // Move focus into the dialog once it is rendered.
  const isOpen = loaded !== null;
  useEffect(() => {
    if (isOpen) headingRef.current?.focus();
  }, [isOpen]);

  function decline() {
    finish('declined', 'No change was made to the blocking recorded-since date.');
  }

  async function accept() {
    if (!loaded || saving) return;
    if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      setError('Enter the date as year-month-day, for example 2030-01-31.');
      return;
    }
    setSaving(true);
    setError(null);
    const res = await request<DefinitionsResponse>(
      `/api/diagnostics/connection-scopes/${scopeId}/definitions`,
      {
        method: 'PUT',
        body: JSON.stringify({
          baseVersion: loaded.version,
          definitions: { ...loaded.definitions, blockingRecordedSince: date },
        }),
      },
    );
    setSaving(false);
    if (res.error) {
      if (res.error.code === 'CONFIG_CONFLICT') {
        setConflict(true);
        setError(
          'The definitions were changed by another save after this page loaded. Nothing was saved. Reload the definitions to see the current version.',
        );
      } else {
        setError(res.error.message || 'The date could not be saved.');
      }
      return;
    }
    finish('accepted', `Blocking is recorded from ${date}. A new definitions version was saved.`);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      decline();
      return;
    }
    if (event.key !== 'Tab') return;
    const nodes = dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
    if (!nodes || nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    // The heading is focusable (tabindex -1) but not in the Tab order, so wrap
    // from it as if it were before the first control.
    if (event.shiftKey && (active === first || active === headingRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  if (!loaded) return null;

  return (
    <div className="diag-dialog-backdrop">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="diag-offer-heading"
        aria-describedby="diag-offer-body"
        className="diag-dialog"
        onKeyDown={onKeyDown}
      >
        <h2
          id="diag-offer-heading"
          ref={headingRef}
          tabIndex={-1}
          className="diag-section__heading"
        >
          Record blocking from a start date?
        </h2>
        <p id="diag-offer-body" className="diag-section__body">
          {PHRASES.blockingRecordedSinceOffer}
        </p>

        <div className="diag-field">
          <label htmlFor="diag-offer-date" className="diag-field__label">
            Blocking recorded since
          </label>
          <input
            id="diag-offer-date"
            type="date"
            className="diag-input"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            aria-describedby={error ? 'diag-offer-error' : 'diag-offer-hint'}
            aria-invalid={error && !conflict ? true : undefined}
          />
          <p id="diag-offer-hint" className="diag-field__hint">
            Default: the start date of the first experiment Iteration in the
            business timezone ({loaded.timezone}). You can change it before
            saving.
          </p>
        </div>

        {error && (
          <p id="diag-offer-error" role="alert" className="diag-alert diag-alert--error">
            {error}
          </p>
        )}

        <div className="diag-dialog__actions">
          <button
            type="button"
            className="diag-btn diag-btn--primary"
            onClick={() => void accept()}
            disabled={saving || conflict}
          >
            {saving ? 'Saving…' : 'Accept and save'}
          </button>
          <button type="button" className="diag-btn" onClick={decline} disabled={saving}>
            Decline
          </button>
          {conflict && (
            <button type="button" className="diag-btn" onClick={() => void load()}>
              Reload definitions
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
