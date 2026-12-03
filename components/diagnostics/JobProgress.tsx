'use client';

/**
 * Job progress page for the Delivery Diagnostics Evidence_View (task 16.5).
 *
 * Drives and displays one Extraction_Job. It is a Client Component because it
 * owns two independent browser timers and makes fetch calls from the browser:
 *
 *  1. STEP DRIVER (R11.6, R29.3): calls `POST /api/diagnostics/jobs/{jobId}/step`
 *     and, on return, schedules the NEXT step:
 *       - after 250 ms while the job is `queued` / `running` (design "Browser
 *         step loop": next call after 250 ms), which keeps the job advancing
 *         well within the 2-second ceiling of R11.6; OR
 *       - at the job's `resumeAt` while it is `waiting_rate_limit`, so the
 *         browser does NOT hammer the step endpoint during a rate-limit wait
 *         (R11.6 — "wait until the recorded earliest resume time"); OR
 *       - not at all once the job reaches a TERMINAL state
 *         (`completed` / `failed` / `cancelled`), where both loops stop (R11.6).
 *
 *  2. POLL (R29.3): calls `GET /api/diagnostics/jobs/{jobId}` every 3 s
 *     (`POLL_INTERVAL_MS`) purely to keep the displayed progress fresh — the
 *     design requires the display to refresh "at least every 5 seconds even
 *     while a step is in flight by polling GET /jobs/:id every 3 s". The poll
 *     is INDEPENDENT of the step driver: even if a step POST is slow, the poll
 *     still updates phase / pages / items on its own cadence.
 *
 * A third 1-second COUNTDOWN timer updates the visible rate-wait remaining
 * seconds while the job is `waiting_rate_limit` (R12.6 — update the remaining
 * seconds at least once per second until it reaches 0).
 *
 * Timer lifecycle (no leaks; safe tab-close — R11.6/R29.3):
 *   - Every timer id is held in a `useRef` and cleared in the `useEffect`
 *     cleanup (matching the polling convention in `RetroFacilitatorControls`,
 *     `ActionItemsPanel`, `ParticipantForm` and `FacilitatorDashboard`).
 *   - An `aliveRef` flag is flipped `false` on unmount so an in-flight
 *     step/poll response that resolves AFTER unmount schedules nothing and sets
 *     no state. Closing or leaving the tab therefore stops stepping cleanly;
 *     the server lease (R11.4/R11.5) makes an abandoned step safe to re-claim,
 *     so reopening the page simply resumes stepping where it left off.
 *   - On reaching a terminal state both loops are torn down immediately.
 *
 * Accessibility (R29.3, R29.9, R29.12):
 *   - A polite `aria-live` region (`.diag-sr-live`, `role="status"`) announces
 *     each PHASE CHANGE and the FINAL succeeded / failed / cancelled state as
 *     text (R29.9).
 *   - Phase, pages, items, the wait countdown and the request-count table are
 *     all readable text; the state and failure reason are text, never colour
 *     alone (R29.3, R29.12).
 *   - Cancel is a keyboard-operable `<button>` with the shared focus ring.
 *
 * API routes called:
 *   - POST /api/diagnostics/jobs/{jobId}/step    (JobProgressDTO)
 *   - GET  /api/diagnostics/jobs/{jobId}         (JobProgressDTO)
 *   - POST /api/diagnostics/jobs/{jobId}/cancel  (JobProgressDTO)
 *
 * _Requirements: 11.6, 12.6, 12.13, 29.3, 29.9, 29.12_
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useApi } from '@/lib/hooks/useApi';
import type { JobProgressDTO, RefreshResult } from '@/lib/services';
import { errorText, jobFailureText } from '@/components/diagnostics/errorText';
import {
  Breadcrumbs,
  boardCrumbs,
  DIAGNOSTICS_HOME,
  CONNECTIONS_CRUMB,
} from '@/components/diagnostics/Breadcrumbs';
import type { Crumb } from '@/components/diagnostics/Breadcrumbs';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';

export interface JobProgressProps {
  jobId: string;
}

/**
 * The view model the UI reads: the service DTO. `snapshotId` is set once the
 * job published a snapshot; `connectionScopeId` and `iterationId` identify the
 * board and Sprint so the page can link back and re-pull the same Sprint. The
 * last two are read defensively (an older response may omit them), and the
 * page then falls back to generic links.
 */
type JobProgressView = Omit<JobProgressDTO, 'connectionScopeId' | 'iterationId'> &
  Partial<Pick<JobProgressDTO, 'connectionScopeId' | 'iterationId'>>;

/** 250 ms between steps while queued/running (design "Browser step loop"). */
const STEP_DELAY_MS = 250;
/**
 * Live-progress poll cadence. 3 s matches the design ("polling GET /jobs/:id
 * every 3 s") and the app-wide `POLL_INTERVAL_MS` default (`lib/config.ts`),
 * which stays under the 5 s refresh ceiling of R29.3. Declared locally so this
 * Client Component does not import the server-only config module (matching the
 * `ParticipantForm` polling convention).
 */
const POLL_INTERVAL_MS = 3_000;
/** Countdown tick; R12.6 requires at least once per second. */
const COUNTDOWN_TICK_MS = 1_000;

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

function isTerminal(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

function isWaiting(state: string): boolean {
  return state === 'waiting_rate_limit';
}

/** Human-readable job-state text (colour is never the only signal, R29.3). */
const STATE_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting_rate_limit: 'Waiting on a rate-limit instruction',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state;
}

/** Human-readable phase text. The machine phase is also shown for clarity. */
const PHASE_LABEL: Record<string, string> = {
  DISCOVER: 'Discovering scope and iteration',
  SEARCH: 'Searching for work items',
  SUPPLEMENTARY: 'Finding removed items',
  HISTORY: 'Retrieving item history',
  NORMALIZE: 'Normalising records',
  CALCULATE: 'Calculating evidence',
  PUBLISH: 'Publishing snapshot',
};

function phaseLabel(phase: string): string {
  return PHASE_LABEL[phase] ?? phase;
}

/**
 * Whole seconds remaining until `resumeAt` (never negative). Returns 0 when the
 * resume time is absent or already past.
 */
function secondsUntil(resumeAtIso: string | null, nowMs: number): number {
  if (!resumeAtIso) return 0;
  const ms = Date.parse(resumeAtIso);
  if (Number.isNaN(ms)) return 0;
  return Math.max(0, Math.ceil((ms - nowMs) / 1000));
}

export function JobProgress({ jobId }: JobProgressProps) {
  const router = useRouter();
  const { get, post } = useApi();

  const [progress, setProgress] = useState<JobProgressView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Text spoken by the polite live region (phase changes + final state). */
  const [announcement, setAnnouncement] = useState('');
  /** Visible rate-wait countdown in whole seconds (R12.6). */
  const [waitSeconds, setWaitSeconds] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  /** Try again (re-pull) state: in flight flag and an error to show as text. */
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const scopeId = progress?.connectionScopeId ?? null;
  const board = useBoardContext(scopeId);
  // --- Timer / lifecycle refs ---------------------------------------------
  /** Flipped false on unmount so late responses schedule / set nothing. */
  const aliveRef = useRef(true);
  /** Pending `setTimeout` id for the NEXT step (250 ms or resumeAt). */
  const stepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The 3 s live-progress poll interval id. */
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** The 1 s countdown interval id (only runs while waiting). */
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** True while a step POST is in flight, so we never overlap steps. */
  const steppingRef = useRef(false);
  /** Latest phase/state we announced, to detect changes without re-announcing. */
  const lastPhaseRef = useRef<string | null>(null);
  const announcedTerminalRef = useRef(false);

  /** Clear the pending step timeout (used before scheduling a new one / on stop). */
  const clearStepTimer = useCallback(() => {
    if (stepTimerRef.current !== null) {
      clearTimeout(stepTimerRef.current);
      stepTimerRef.current = null;
    }
  }, []);

  /**
   * Fold a fresh DTO into state and emit polite announcements. Announces a
   * phase change whenever the phase differs from the last one seen, and the
   * final state exactly once when the job first becomes terminal (R29.9).
   */
  const applyProgress = useCallback((dto: JobProgressView) => {
    if (!aliveRef.current) return;
    setProgress(dto);
    setLoadError(null);

    // Phase-change announcement (R29.9). Skip the very first observation so we
    // do not announce the initial phase as a "change".
    if (lastPhaseRef.current !== null && lastPhaseRef.current !== dto.phase) {
      setAnnouncement(`Phase: ${phaseLabel(dto.phase)}`);
    }
    lastPhaseRef.current = dto.phase;

    // Final-state announcement, once (R29.9).
    if (isTerminal(dto.state) && !announcedTerminalRef.current) {
      announcedTerminalRef.current = true;
      if (dto.state === 'completed') {
        setAnnouncement('The refresh completed successfully.');
      } else if (dto.state === 'failed') {
        setAnnouncement(
          `The refresh failed. ${jobFailureText(dto.failureReason)}`,
        );
      } else {
        setAnnouncement('The refresh was cancelled.');
      }
    }
  }, []);

  /**
   * Schedule the next step. While `waiting_rate_limit`, wait until `resumeAt`
   * (clamped to a 1 s floor so a just-passed resume still yields to the event
   * loop); otherwise use the 250 ms step delay. Never schedules on a terminal
   * state or after unmount. The timer calls the latest step function through a
   * ref, so there is no circular callback dependency.
   */
  const scheduleNextStep = useCallback(
    (resumeAtIso: string | null, state: string) => {
      if (!aliveRef.current || isTerminal(state)) return;
      clearStepTimer();

      let delay = STEP_DELAY_MS;
      if (isWaiting(state) && resumeAtIso) {
        const untilMs = Date.parse(resumeAtIso) - Date.now();
        delay = Number.isNaN(untilMs) ? STEP_DELAY_MS : Math.max(1_000, untilMs);
      }

      stepTimerRef.current = setTimeout(() => {
        void runStepRef.current();
      }, delay);
    },
    [clearStepTimer],
  );

  /**
   * Run exactly one step, then schedule the next one per the step-loop rules.
   * Guards against overlap (`steppingRef`) and against running after unmount or
   * once terminal.
   */
  const runStep = useCallback(async () => {
    if (!aliveRef.current || steppingRef.current) return;
    steppingRef.current = true;
    try {
      const res = await post<JobProgressView>(
        `/api/diagnostics/jobs/${jobId}/step`,
      );
      if (!aliveRef.current) return;

      if (res.error) {
        // A transient step error is not fatal: the 3 s poll keeps the display
        // live and we retry the step after the normal delay. A 404 (missing /
        // cross-tenant) surfaces through the poll's load error instead. We
        // reschedule as `running` so the retry happens after the 250 ms delay.
        scheduleNextStep(null, 'running');
        return;
      }

      const dto = res.data;
      if (!dto) {
        scheduleNextStep(null, 'running');
        return;
      }

      applyProgress(dto);

      if (isTerminal(dto.state)) {
        // Terminal: stop the step driver (the effect cleanup stops the rest).
        clearStepTimer();
        return;
      }
      scheduleNextStep(dto.resumeAt, dto.state);
    } finally {
      steppingRef.current = false;
    }
  }, [jobId, post, applyProgress, clearStepTimer, scheduleNextStep]);

  /** Ref to the latest `runStep`, so a scheduled timer always calls current logic. */
  const runStepRef = useRef(runStep);
  useEffect(() => {
    runStepRef.current = runStep;
  }, [runStep]);

  // --- Mount: initial read, start the step driver and the 3 s poll ---------
  useEffect(() => {
    aliveRef.current = true;

    // Initial progress read so the screen shows something before the first step
    // returns, and so a job that is already terminal never starts stepping.
    (async () => {
      const res = await get<JobProgressView>(`/api/diagnostics/jobs/${jobId}`);
      if (!aliveRef.current) return;
      if (res.error) {
        setLoadError(errorText(res.error, 'Failed to load job progress'));
        return;
      }
      if (res.data) {
        applyProgress(res.data);
        if (!isTerminal(res.data.state)) {
          // Kick off the step driver immediately; it self-schedules thereafter.
          void runStepRef.current();
        }
      }
    })();

    // Independent 3 s poll for live progress (R29.3). Mirrors the polling
    // cleanup pattern used elsewhere (RetroFacilitatorControls / ActionItemsPanel).
    pollTimerRef.current = setInterval(() => {
      void (async () => {
        const res = await get<JobProgressView>(`/api/diagnostics/jobs/${jobId}`);
        if (!aliveRef.current) return;
        if (res.error) {
          setLoadError(errorText(res.error, 'Failed to load job progress'));
          return;
        }
        if (res.data) {
          applyProgress(res.data);
          // Stop both loops once the poll observes a terminal state.
          if (isTerminal(res.data.state)) {
            clearStepTimer();
            if (pollTimerRef.current !== null) {
              clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
            }
          }
        }
      })();
    }, POLL_INTERVAL_MS);

    // Cleanup: flip alive off and tear every timer down so closing / leaving the
    // tab stops stepping and polling with no leak (R11.6 / R29.3).
    return () => {
      aliveRef.current = false;
      clearStepTimer();
      if (pollTimerRef.current !== null) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      if (countdownTimerRef.current !== null) {
        clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = null;
      }
    };
    // Run once per jobId; the callbacks it uses are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  // --- Rate-wait countdown (R12.6) -----------------------------------------
  // Runs a 1 s timer only while waiting_rate_limit, refreshing the visible
  // remaining seconds from the latest resumeAt. Cleared whenever the job stops
  // waiting or the component unmounts (the mount cleanup also clears it).
  const state = progress?.state ?? '';
  const resumeAt = progress?.resumeAt ?? null;
  useEffect(() => {
    if (countdownTimerRef.current !== null) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (!isWaiting(state)) {
      setWaitSeconds(0);
      return;
    }
    // Seed immediately, then tick every second (R12.6).
    setWaitSeconds(secondsUntil(resumeAt, Date.now()));
    countdownTimerRef.current = setInterval(() => {
      setWaitSeconds(secondsUntil(resumeAt, Date.now()));
    }, COUNTDOWN_TICK_MS);

    return () => {
      if (countdownTimerRef.current !== null) {
        clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = null;
      }
    };
  }, [state, resumeAt]);

  // --- Cancel --------------------------------------------------------------
  async function onCancel() {
    if (!progress || isTerminal(progress.state) || cancelling) return;
    setCancelling(true);
    const res = await post<JobProgressView>(
      `/api/diagnostics/jobs/${jobId}/cancel`,
    );
    if (!aliveRef.current) return;
    if (res.error) {
      setAnnouncement(`Cancel failed: ${errorText(res.error, 'unknown error')}`);
    } else if (res.data) {
      applyProgress(res.data);
    }
    setCancelling(false);
  }

  /** Re-read the job after a failed load (the 3 s poll also keeps trying). */
  async function onReload() {
    const res = await get<JobProgressView>(`/api/diagnostics/jobs/${jobId}`);
    if (!aliveRef.current) return;
    if (res.error) {
      setLoadError(errorText(res.error, 'Failed to load job progress'));
      return;
    }
    if (res.data) {
      applyProgress(res.data);
      if (!isTerminal(res.data.state)) void runStepRef.current();
    }
  }
  /**
   * Try again after a failed or cancelled refresh: re-pull the same Sprint with
   * the existing refresh endpoint, then open the new job (or the snapshot the
   * server says already satisfies the request).
   */
  async function onTryAgain() {
    if (!progress?.connectionScopeId || !progress.iterationId || retrying) return;
    setRetrying(true);
    setRetryError(null);
    const res = await post<RefreshResult>(
      `/api/diagnostics/connection-scopes/${progress.connectionScopeId}/refresh`,
      { iterationId: progress.iterationId, repull: true },
    );
    if (!aliveRef.current) return;
    if (res.error) {
      setRetryError(`Could not start a new refresh: ${errorText(res.error, 'unknown error')}`);
      setRetrying(false);
      return;
    }
    const result = res.data;
    if (result && 'jobId' in result) {
      router.push(`/admin/diagnostics/jobs/${result.jobId}`);
      return;
    }
    if (result && 'snapshotId' in result) {
      router.push(`/admin/diagnostics/snapshots/${result.snapshotId}`);
      return;
    }
    setRetryError('Could not start a new refresh: the server returned no job.');
    setRetrying(false);
  }
  // --- Render --------------------------------------------------------------
  const trail: Crumb[] = [
    ...(scopeId ? boardCrumbs(scopeId, board) : [DIAGNOSTICS_HOME, CONNECTIONS_CRUMB]),
    { label: 'Refresh progress' },
  ];
  if (loadError && !progress) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-labelledby="diag-job-heading">
          <h2 id="diag-job-heading" className="diag-section__heading">
            Refresh progress
          </h2>
          <p role="alert" className="diag-alert diag-alert--error">
            {loadError}
          </p>
          <div className="diag-next-steps">
            <button type="button" className="diag-btn" onClick={() => void onReload()}>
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
  if (!progress) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-labelledby="diag-job-heading">
          <h2 id="diag-job-heading" className="diag-section__heading">
            Refresh progress
          </h2>
          <p className="diag-section__body">Loading job progress…</p>
          {/* Polite live region present from first paint so updates are read. */}
          <p className="diag-sr-live" role="status" aria-live="polite">
            {announcement}
          </p>
        </section>
      </>
    );
  }

  const terminal = isTerminal(progress.state);
  const waiting = isWaiting(progress.state);
  const failed = progress.state === 'failed';
  const completed = progress.state === 'completed';
  const cancelled = progress.state === 'cancelled';
  const boardHref = progress.connectionScopeId
    ? (`/admin/diagnostics/scopes/${progress.connectionScopeId}` as const)
    : null;
  const canTryAgain = Boolean(progress.connectionScopeId && progress.iterationId);
  const counts = progress.requestCounts;
  const endpointRows = counts
    ? Object.entries(counts.byEndpoint).sort(([a], [b]) => a.localeCompare(b))
    : [];

  /** Shared next steps for a failed or cancelled job. */
  const nextSteps = (
    <>
      <div className="diag-next-steps">
        {canTryAgain && (
          <button
            type="button"
            className="diag-btn diag-btn--primary"
            onClick={() => void onTryAgain()}
            disabled={retrying}
          >
            {retrying ? 'Starting a new refresh…' : 'Try again'}
          </button>
        )}
        {boardHref ? (
          <Link href={boardHref} className="diag-btn">
            Back to board
          </Link>
        ) : (
          <Link href="/admin/diagnostics/connections" className="diag-btn">
            Back to connections
          </Link>
        )}
      </div>
      {retryError && (
        <p role="alert" className="diag-alert diag-alert--error">
          {retryError}
        </p>
      )}
    </>
  );
  return (
    <>
      <Breadcrumbs items={trail} />
      {/* Polite live region: phase changes + final state (R29.9). */}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {announcement}
      </p>

      <section className="diag-section" aria-labelledby="diag-job-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-job-heading" className="diag-section__heading">
            Refresh progress
          </h2>
          {!terminal && (
            <button
              type="button"
              className="diag-btn diag-btn--danger"
              onClick={onCancel}
              disabled={cancelling || progress.cancelRequested}
            >
              {progress.cancelRequested
                ? 'Cancellation requested…'
                : cancelling
                  ? 'Cancelling…'
                  : 'Cancel refresh'}
            </button>
          )}
        </div>

        {/* State + phase as text (never colour alone — R29.3). */}
        <dl className="diag-job-stats">
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">State</dt>
            <dd className="diag-job-stats__val">
              <span
                className={`diag-label diag-job-state diag-job-state--${progress.state}`}
              >
                <span className="diag-label__value">
                  {stateLabel(progress.state)}
                </span>
              </span>
              {progress.cancelRequested && !terminal && (
                <span className="diag-job-stats__note">
                  {' '}
                  — cancellation requested; the job will stop at the next safe
                  point.
                </span>
              )}
            </dd>
          </div>
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">Phase</dt>
            <dd className="diag-job-stats__val">
              {phaseLabel(progress.phase)}{' '}
              <code className="diag-code">{progress.phase}</code>
            </dd>
          </div>
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">Pages completed</dt>
            <dd className="diag-job-stats__val">{progress.pagesCompleted}</dd>
          </div>
          <div className="diag-job-stats__row">
            <dt className="diag-job-stats__key">Items retrieved</dt>
            <dd className="diag-job-stats__val">{progress.itemsRetrieved}</dd>
          </div>
        </dl>

        {loadError && !terminal && (
          <p role="status" className="diag-alert diag-alert--warning">
            The latest update could not be loaded. This page keeps trying
            automatically.
          </p>
        )}
        {/* Rate-wait countdown (R12.6). role="status" so it is announced. */}
        {waiting && (
          <p
            className="diag-alert diag-alert--warning diag-job-wait"
            role="status"
            aria-live="polite"
          >
            Jira asked us to wait. Retrying in {waitSeconds}{' '}
            {waitSeconds === 1 ? 'second' : 'seconds'}
            {progress.waitReason ? ` (reason: ${progress.waitReason})` : ''}.
          </p>
        )}
      </section>

      {/* Failure state: last phase, pages and the failure reason (R29.12). */}
      {failed && (
        <section className="diag-section" aria-labelledby="diag-job-fail-heading">
          <h2 id="diag-job-fail-heading" className="diag-section__heading">
            This refresh failed
          </h2>
          <p role="alert" className="diag-alert diag-alert--error">
            The refresh failed and no snapshot was published.
          </p>
          <dl className="diag-job-stats">
            <div className="diag-job-stats__row">
              <dt className="diag-job-stats__key">Reason</dt>
              <dd className="diag-job-stats__val">
                {jobFailureText(progress.failureReason)}
              </dd>
            </div>
            <div className="diag-job-stats__row">
              <dt className="diag-job-stats__key">Last phase</dt>
              <dd className="diag-job-stats__val">
                {phaseLabel(progress.phase)}{' '}
                <code className="diag-code">{progress.phase}</code>
              </dd>
            </div>
            <div className="diag-job-stats__row">
              <dt className="diag-job-stats__key">Pages completed</dt>
              <dd className="diag-job-stats__val">{progress.pagesCompleted}</dd>
            </div>
          </dl>
          <p className="diag-section__body">
            Previously published snapshots for this scope stay available.
          </p>
          {nextSteps}
        </section>
      )}
      {/* Cancelled: nothing was published; offer the same next steps. */}
      {cancelled && (
        <section className="diag-section" aria-labelledby="diag-job-cancelled-heading">
          <h2 id="diag-job-cancelled-heading" className="diag-section__heading">
            This refresh was cancelled
          </h2>
          <p className="diag-section__body">
            No snapshot was published. Previously published snapshots for this
            scope stay available.
          </p>
          {nextSteps}
        </section>
      )}

      {/* Completion: link to the published snapshot (design). */}
      {completed && (
        <section className="diag-section" aria-labelledby="diag-job-done-heading">
          <h2 id="diag-job-done-heading" className="diag-section__heading">
            Refresh complete
          </h2>
          {progress.snapshotId ? (
            <p className="diag-section__cta">
              <Link
                href={`/admin/diagnostics/snapshots/${progress.snapshotId}`}
                className="diag-btn diag-btn--primary"
              >
                View snapshot
              </Link>
              {boardHref && (
                <>
                  {' '}
                  <Link href={boardHref} className="diag-btn">
                    Back to board
                  </Link>
                </>
              )}
            </p>
          ) : (
            <>
              <p className="diag-section__body">
                The snapshot is being finalised. Refresh the page in a moment to
                open it.
              </p>
              {boardHref && (
                <p className="diag-section__cta">
                  <Link href={boardHref} className="diag-btn">
                    Back to board
                  </Link>
                </p>
              )}
            </>
          )}
        </section>
      )}

      {/* Source requests by endpoint with a total (R12.13). */}
      <section className="diag-section" aria-labelledby="diag-job-counts-heading">
        <h2 id="diag-job-counts-heading" className="diag-section__heading">
          Source requests
        </h2>
        {endpointRows.length === 0 ? (
          <p className="diag-section__body">
            No source requests have been sent yet.
          </p>
        ) : (
          <div className="diag-table-wrap">
            <table className="diag-table">
              <caption className="diag-table__caption">
                Source requests sent, by endpoint (retries included)
              </caption>
              <thead>
                <tr>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Requests</th>
                </tr>
              </thead>
              <tbody>
                {endpointRows.map(([endpoint, count]) => (
                  <tr key={endpoint}>
                    <th scope="row" className="diag-table__rowhead">
                      <code className="diag-code">{endpoint}</code>
                    </th>
                    <td>{count}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" className="diag-table__rowhead">
                    Total
                  </th>
                  <td>{counts?.total ?? 0}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>

      {/* Closed-tab note (design / R11.6 lease safety). */}
      <section className="diag-section" aria-labelledby="diag-job-note-heading">
        <h2 id="diag-job-note-heading" className="diag-section__heading">
          Keep this tab open
        </h2>
        <p className="diag-section__body">
          This page drives the refresh while it is open. If you close or leave
          this tab, stepping stops. Reopening the progress page resumes it
          automatically — the server holds a short lease on each step, so no
          page is ever requested twice and nothing is lost. A job left closed
          for too long is retried by the daily background sweep, and may be
          marked failed as a timeout if it exceeds its time budget.
        </p>
      </section>
    </>
  );
}
