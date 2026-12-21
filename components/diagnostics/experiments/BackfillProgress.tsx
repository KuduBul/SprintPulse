'use client';

/**
 * Backfill progress screen (flow-experiment-support task 15.3; R16.2, R16.4, R16.5).
 *
 * Drives one Backfill_Run from the browser, the same way `JobProgress` drives a
 * single job: it calls `POST /api/diagnostics/backfills/{id}/step` and schedules
 * the next call after 250 ms, or at the job's `resumeAt` while a rate-limit wait
 * is in force (never sooner than 1 s, so the endpoint is not hammered). The run
 * is persisted on the server, so closing the tab only pauses it; reopening the
 * page resumes from the first Iteration that is not finished.
 *
 * Accessibility: state, phase, request counts and the wait countdown are text;
 * a polite live region announces each Iteration's outcome and the final state;
 * Cancel is a keyboard-operable button. Timers are cleared on unmount, and a
 * late response after unmount sets no state.
 *
 * API routes called:
 * - GET  /api/diagnostics/backfills/{id}
 * - POST /api/diagnostics/backfills/{id}/step
 * - POST /api/diagnostics/backfills/{id}/cancel
 * - GET  /api/diagnostics/connection-scopes/{scopeId}/iterations  (names only)
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import { Breadcrumbs, DIAGNOSTICS_HOME, EXPERIMENTS_CRUMB } from '@/components/diagnostics/Breadcrumbs';
import type { Crumb } from '@/components/diagnostics/Breadcrumbs';
import type { IterationSummary } from '@/lib/diagnostics/core/types';
import type { BackfillDTO } from '@/lib/services';
import type { BackfillEntry } from '@/lib/diagnostics/core/backfillPlan';

export interface BackfillProgressProps {
  backfillId: string;
  /** Experiment the run was started from (query string); null when unknown. */
  experimentId?: string | null;
}

/** 250 ms between steps, matching the single-job step loop. */
const STEP_DELAY_MS = 250;
/** A rate-limit wait never schedules sooner than this. */
const MIN_WAIT_MS = 1_000;
/** Retry delay after a failed step call. */
const RETRY_DELAY_MS = 3_000;
const COUNTDOWN_TICK_MS = 1_000;

const RUN_STATUS_LABEL: Record<BackfillDTO['status'], string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

const ENTRY_STATE_LABEL: Record<BackfillEntry['state'], string> = {
  pending: 'Waiting',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const PHASE_LABEL: Record<string, string> = {
  DISCOVER: 'Discovering scope and iteration',
  SEARCH: 'Searching for work items',
  SUPPLEMENTARY: 'Finding removed items',
  HISTORY: 'Retrieving item history',
  NORMALIZE: 'Normalising records',
  CALCULATE: 'Calculating evidence',
  PUBLISH: 'Publishing snapshot',
};

function isActive(status: BackfillDTO['status']): boolean {
  return status === 'queued' || status === 'running';
}

function secondsUntil(iso: string | null, nowMs: number): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : Math.max(0, Math.ceil((ms - nowMs) / 1000));
}

/** Links offered once a run has stopped, or when it cannot be loaded. */
function BackfillNextSteps({
  experimentId,
  scopeId,
}: {
  experimentId: string | null;
  scopeId: string | null;
}) {
  return (
    <div className="diag-next-steps">
      {experimentId ? (
        <Link href={`/admin/diagnostics/experiments/${experimentId}`} className="diag-btn diag-btn--primary">
          Back to experiment
        </Link>
      ) : (
        <Link href="/admin/diagnostics/experiments" className="diag-btn diag-btn--primary">
          Back to experiments
        </Link>
      )}
      {scopeId && (
        <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
          Back to board
        </Link>
      )}
    </div>
  );
}

export function BackfillProgress({ backfillId, experimentId = null }: BackfillProgressProps) {
  const trail: Crumb[] = [
    DIAGNOSTICS_HOME,
    EXPERIMENTS_CRUMB,
    ...(experimentId
      ? [{ label: 'Experiment', href: `/admin/diagnostics/experiments/${experimentId}/signals` } as Crumb]
      : []),
    { label: 'Backfill' },
  ];
  const { get, post } = useApi();

  const [run, setRun] = useState<BackfillDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stepError, setStepError] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [announcement, setAnnouncement] = useState('');
  const [waitSeconds, setWaitSeconds] = useState(0);
  const [cancelling, setCancelling] = useState(false);

  const aliveRef = useRef(true);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const stepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const steppingRef = useRef(false);
  const lastEntryStatesRef = useRef<Map<string, string>>(new Map());
  const announcedFinalRef = useRef(false);
  const namesLoadedForRef = useRef<string | null>(null);

  const clearStepTimer = useCallback(() => {
    if (stepTimerRef.current !== null) {
      clearTimeout(stepTimerRef.current);
      stepTimerRef.current = null;
    }
  }, []);

  /** Folds a fresh run into state and announces Iteration and final outcomes. */
  const applyRun = useCallback(
    (dto: BackfillDTO) => {
      if (!aliveRef.current) return;
      setRun(dto);
      setLoadError(null);

      const messages: string[] = [];
      dto.entries.forEach((entry, index) => {
        const previous = lastEntryStatesRef.current.get(entry.iterationId);
        if (previous !== undefined && previous !== entry.state) {
          if (entry.state === 'completed') {
            messages.push(`Iteration ${index + 1} of ${dto.total} completed.`);
          } else if (entry.state === 'failed') {
            messages.push(
              `Iteration ${index + 1} of ${dto.total} failed${entry.reasonCode ? ` (${entry.reasonCode})` : ''}. The backfill continues.`,
            );
          }
        }
        lastEntryStatesRef.current.set(entry.iterationId, entry.state);
      });
      if (!isActive(dto.status) && !announcedFinalRef.current) {
        announcedFinalRef.current = true;
        const done = dto.entries.filter((e) => e.state === 'completed').length;
        messages.push(
          dto.status === 'cancelled'
            ? 'The backfill was cancelled.'
            : `The backfill finished: ${done} of ${dto.total} Iterations completed.`,
        );
      }
      if (messages.length > 0) setAnnouncement(messages.join(' '));
    },
    [],
  );

  const runStepRef = useRef<() => Promise<void>>(async () => undefined);

  const scheduleNext = useCallback(
    (delayMs: number) => {
      if (!aliveRef.current) return;
      clearStepTimer();
      stepTimerRef.current = setTimeout(() => {
        void runStepRef.current();
      }, delayMs);
    },
    [clearStepTimer],
  );

  const runStep = useCallback(async () => {
    if (!aliveRef.current || steppingRef.current) return;
    steppingRef.current = true;
    try {
      const res = await post<BackfillDTO>(`/api/diagnostics/backfills/${backfillId}/step`);
      if (!aliveRef.current) return;
      if (res.error || !res.data) {
        // Transient: say so, then try again. A missing run surfaces through the load error.
        setStepError(res.error?.message || 'A step failed. Trying again shortly.');
        scheduleNext(RETRY_DELAY_MS);
        return;
      }
      setStepError(null);
      applyRun(res.data);
      if (!isActive(res.data.status)) {
        clearStepTimer();
        return;
      }
      const current = res.data.current;
      if (current && current.state === 'waiting_rate_limit' && current.resumeAt) {
        const untilMs = Date.parse(current.resumeAt) - Date.now();
        scheduleNext(Number.isNaN(untilMs) ? STEP_DELAY_MS : Math.max(MIN_WAIT_MS, untilMs));
      } else {
        scheduleNext(STEP_DELAY_MS);
      }
    } finally {
      steppingRef.current = false;
    }
  }, [backfillId, post, applyRun, clearStepTimer, scheduleNext]);

  useEffect(() => {
    runStepRef.current = runStep;
  }, [runStep]);

  // Mount: read the run, then start stepping while it is active.
  useEffect(() => {
    aliveRef.current = true;
    void (async () => {
      const res = await get<BackfillDTO>(`/api/diagnostics/backfills/${backfillId}`);
      if (!aliveRef.current) return;
      if (res.error || !res.data) {
        setLoadError(res.error?.message || 'The backfill could not be loaded.');
        return;
      }
      applyRun(res.data);
      if (isActive(res.data.status)) void runStepRef.current();
    })();
    return () => {
      aliveRef.current = false;
      clearStepTimer();
    };
    // Once per backfill; the callbacks are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backfillId]);

  // Iteration names for the table: one read per board, never blocks the run.
  const scopeId = run?.connectionScopeId ?? null;
  useEffect(() => {
    if (!scopeId || namesLoadedForRef.current === scopeId) return;
    namesLoadedForRef.current = scopeId;
    void (async () => {
      const res = await get<IterationSummary[]>(
        `/api/diagnostics/connection-scopes/${scopeId}/iterations`,
      );
      if (!aliveRef.current || res.error || !res.data) return;
      setNames(Object.fromEntries(res.data.map((it) => [it.id, it.name])));
    })();
  }, [scopeId, get]);

  // Rate-wait countdown, once per second while the current job is waiting.
  const resumeAt = run?.current?.state === 'waiting_rate_limit' ? run.current.resumeAt : null;
  useEffect(() => {
    if (!resumeAt) {
      setWaitSeconds(0);
      return;
    }
    setWaitSeconds(secondsUntil(resumeAt, Date.now()));
    const timer = setInterval(
      () => setWaitSeconds(secondsUntil(resumeAt, Date.now())),
      COUNTDOWN_TICK_MS,
    );
    return () => clearInterval(timer);
  }, [resumeAt]);

  async function onCancel() {
    if (!run || !isActive(run.status) || cancelling) return;
    setCancelling(true);
    clearStepTimer();
    const res = await post<BackfillDTO>(`/api/diagnostics/backfills/${backfillId}/cancel`);
    if (!aliveRef.current) return;
    setCancelling(false);
    if (res.error || !res.data) {
      setAnnouncement(`Cancel failed: ${res.error?.message ?? 'unknown error'}`);
      // Resume stepping: the run is still active.
      scheduleNext(STEP_DELAY_MS);
      return;
    }
    applyRun(res.data);
    // The cancel button leaves the page with the run; keep focus on the screen.
    headingRef.current?.focus();
  }

  // --- Render --------------------------------------------------------------
  if (loadError && !run) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-labelledby="diag-backfill-heading">
          <h2 id="diag-backfill-heading" className="diag-section__heading">
            Backfill
          </h2>
          <p role="alert" className="diag-alert diag-alert--error">
            {loadError}
          </p>
          <BackfillNextSteps experimentId={experimentId} scopeId={null} />
        </section>
      </>
    );
  }
  if (!run) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-labelledby="diag-backfill-heading">
          <h2 id="diag-backfill-heading" className="diag-section__heading">
            Backfill
          </h2>
          <p className="diag-section__body">Loading the backfill…</p>
          <p className="diag-sr-live" role="status" aria-live="polite">
            {announcement}
          </p>
        </section>
      </>
    );
  }

  const active = isActive(run.status);
  const current = run.current;
  const totalRequests = run.entries.reduce((sum, e) => sum + (e.requests ?? 0), 0);
  const currentEntry = run.entries[run.currentIndex];

  return (
    <>
      <Breadcrumbs items={trail} />
      <p className="diag-sr-live" role="status" aria-live="polite">
        {announcement}
      </p>

      <section className="diag-section" aria-labelledby="diag-backfill-heading">
        <div className="diag-section__header-row">
          <h2
            id="diag-backfill-heading"
            ref={headingRef}
            tabIndex={-1}
            className="diag-section__heading"
          >
            Backfill
          </h2>
          {active && (
            <button
              type="button"
              className="diag-btn diag-btn--danger"
              onClick={() => void onCancel()}
              disabled={cancelling}
            >
              {cancelling ? 'Cancelling…' : 'Cancel backfill'}
            </button>
          )}
        </div>

        {run.entries.some((e) => e.retroPoint !== undefined) && (
          <p className="diag-section__body">This backfill measures each Sprint at its retro point.</p>
        )}
        <dl className="diag-job-stats">
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">State</dt>
            <dd className="diag-job-stats__val">{RUN_STATUS_LABEL[run.status]}</dd>
          </div>
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">Iterations</dt>
            <dd className="diag-job-stats__val">
              {active && currentEntry
                ? `Working on ${Math.min(run.currentIndex + 1, run.total)} of ${run.total}`
                : `${run.entries.filter((e) => e.state === 'completed').length} of ${run.total} completed`}
            </dd>
          </div>
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">Source requests so far</dt>
            <dd className="diag-job-stats__val">
              {totalRequests + (current?.requestCounts.total ?? 0)}
            </dd>
          </div>
        </dl>

        {active && current && (
          <dl className="diag-job-stats">
            <div className="diag-job-stats__row">
              <dt className="diag-job-stats__key">Current phase</dt>
              <dd className="diag-job-stats__val">
                {PHASE_LABEL[current.phase] ?? current.phase}{' '}
                <code className="diag-code">{current.phase}</code>
              </dd>
            </div>
            <div className="diag-job-stats__row">
              <dt className="diag-job-stats__key">Pages completed</dt>
              <dd className="diag-job-stats__val">{current.pagesCompleted}</dd>
            </div>
            <div className="diag-job-stats__row">
              <dt className="diag-job-stats__key">Items retrieved</dt>
              <dd className="diag-job-stats__val">{current.itemsRetrieved}</dd>
            </div>
          </dl>
        )}

        {resumeAt && (
          <div className="diag-alert diag-alert--warning diag-job-wait">
            {/* One calm announcement; the per-second countdown is hidden from
                assistive technology so it does not chatter. */}
            <p className="diag-sr-live" role="status">
              Jira asked us to wait before the next request
              {current?.waitReason ? `. Wait reason ${current.waitReason}` : ''}.
            </p>
            <p aria-hidden="true">
              Jira asked us to wait. Retrying in {waitSeconds}{' '}
              {waitSeconds === 1 ? 'second' : 'seconds'}
              {current?.waitReason ? ` (reason: ${current.waitReason})` : ''}.
            </p>
          </div>
        )}
        {stepError && active && (
          <p role="alert" className="diag-alert diag-alert--warning">
            {stepError}
          </p>
        )}
        {!active && (
          <BackfillNextSteps experimentId={experimentId} scopeId={run.connectionScopeId} />
        )}
      </section>

      <section className="diag-section" aria-labelledby="diag-backfill-iterations-heading">
        <h2 id="diag-backfill-iterations-heading" className="diag-section__heading">
          Iterations
        </h2>
        <div className="diag-table-wrap">
          <table className="diag-table">
            <caption className="diag-table__caption">
              State of each Iteration in this backfill
            </caption>
            <thead>
              <tr>
                <th scope="col">Iteration</th>
                <th scope="col">State</th>
                <th scope="col">Source requests</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {run.entries.map((entry, index) => (
                <tr key={entry.iterationId}>
                  <th scope="row" className="diag-table__rowhead">
                    {index + 1}. {names[entry.iterationId] ?? `Iteration ${entry.iterationId}`}
                  </th>
                  <td>{ENTRY_STATE_LABEL[entry.state]}</td>
                  <td>{entry.requests ?? '—'}</td>
                  <td>
                    {entry.snapshotId && (
                      <Link href={`/admin/diagnostics/snapshots/${entry.snapshotId}`}>
                        View snapshot
                      </Link>
                    )}
                    {entry.retroPoint && (
                      <span>
                        {entry.retroPoint.used
                          ? 'Measured at the retro point. '
                          : `Retro point not used (${entry.retroPoint.fallbackReason ?? 'fallback'}); measured at the default moment. `}
                      </span>
                    )}
                    {entry.reasonCode && (
                      <span>
                        Reason: <code className="diag-code">{entry.reasonCode}</code>{' '}
                      </span>
                    )}
                    {entry.jobId && !entry.snapshotId && (
                      <Link href={`/admin/diagnostics/jobs/${entry.jobId}`}>Open job</Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="diag-section" aria-labelledby="diag-backfill-note-heading">
        <h2 id="diag-backfill-note-heading" className="diag-section__heading">
          Keep this tab open
        </h2>
        <p className="diag-section__body">
          This page drives the backfill while it is open. If you close it, the backfill pauses
          where it is. Reopen the page to continue: an Iteration that already has a job is never
          started twice.
        </p>
      </section>
    </>
  );
}
