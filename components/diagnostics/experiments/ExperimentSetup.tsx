'use client';

/**
 * Experiment setup screen (flow-experiment-support tasks 14.5, 14.6, 15.3;
 * R15.1-15.3, R15.7, R16.1, R16.4).
 *
 * - Edit the name, description and planned count.
 * - Assign each Iteration of the board to Baseline, Experiment or neither. The
 *   server enforces the rules (baseline closed, baselines start before
 *   experiments, each Iteration once); the screen pre-checks the first rule.
 * - Change the status. Moving to Running offers `blockingRecordedSince` in a
 *   dialog (never applied automatically).
 * - Start a backfill for closed Iterations, with a request-cost estimate first.
 *
 * Every state is text; outcomes go to one polite live region.
 *
 * API routes called:
 * - GET/PATCH/DELETE /api/diagnostics/experiments/{id}
 * - PUT  /api/diagnostics/experiments/{id}/iterations
 * - GET  /api/diagnostics/connection-scopes/{scopeId}/iterations
 * - POST /api/diagnostics/backfills/estimate, POST /api/diagnostics/backfills
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useApi } from '@/lib/hooks/useApi';
import type { IterationSummary } from '@/lib/diagnostics/core/types';
import type {
  BackfillDTO,
  BackfillEstimate,
  ExperimentDTO,
  ExperimentDetailDTO,
  ExperimentStatus,
} from '@/lib/services';
import { BlockingRecordedSinceOffer, type OfferOutcome } from './BlockingRecordedSinceOffer';
import {
  EXPERIMENT_STATUS_LABEL,
  describeApiError,
  formatUtcDate,
} from './format';

export interface ExperimentSetupProps {
  experimentId: string;
}

type Choice = 'none' | 'baseline' | 'experiment';

const MAX_BACKFILL = 12;

const STATE_LABEL: Record<IterationSummary['state'], string> = {
  active: 'Active',
  future: 'Future',
  closed: 'Closed',
};

function choicesFrom(experiment: ExperimentDetailDTO): Record<string, Choice> {
  const out: Record<string, Choice> = {};
  for (const row of experiment.iterations) out[row.iterationId] = row.period;
  return out;
}

export function ExperimentSetup({ experimentId }: ExperimentSetupProps) {
  const router = useRouter();
  const { get, post, patch, request } = useApi();

  const [experiment, setExperiment] = useState<ExperimentDetailDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [iterations, setIterations] = useState<IterationSummary[]>([]);
  const [iterationsError, setIterationsError] = useState<string | null>(null);

  // Edit form
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [planned, setPlanned] = useState('3');
  const [savingDetails, setSavingDetails] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  // Status
  const [statusChoice, setStatusChoice] = useState<ExperimentStatus>('draft');
  const [savingStatus, setSavingStatus] = useState(false);
  const [offerOpen, setOfferOpen] = useState(false);

  // Assignments
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [savingAssignments, setSavingAssignments] = useState(false);
  const [assignmentError, setAssignmentError] = useState<string | null>(null);

  // Backfill
  const [backfillIds, setBackfillIds] = useState<string[]>([]);
  const [estimate, setEstimate] = useState<BackfillEstimate | null>(null);
  const [backfillBusy, setBackfillBusy] = useState(false);
  const [backfillError, setBackfillError] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [repull, setRepull] = useState(false);

  // Delete
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const [announcement, setAnnouncement] = useState('');
  /** Focus target after the offer closes: the button is disabled once the status is saved. */
  const statusSelectRef = useRef<HTMLSelectElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const keepButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteFocusPendingRef = useRef<'keep' | 'delete' | null>(null);

  const adopt = useCallback((detail: ExperimentDetailDTO) => {
    setExperiment(detail);
    setName(detail.name);
    setDescription(detail.description ?? '');
    setPlanned(String(detail.plannedIterationCount));
    setStatusChoice(detail.status);
    setChoices(choicesFrom(detail));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await get<ExperimentDetailDTO>(`/api/diagnostics/experiments/${experimentId}`);
    if (res.error || !res.data) {
      setLoadError(res.error?.message || 'The experiment could not be loaded.');
      setLoading(false);
      return;
    }
    adopt(res.data);
    setLoading(false);

    const its = await get<IterationSummary[]>(
      `/api/diagnostics/connection-scopes/${res.data.connectionScopeId}/iterations`,
    );
    if (its.error || !its.data) {
      setIterationsError(
        its.error?.message || 'The Iterations of this board could not be loaded.',
      );
    } else {
      setIterationsError(null);
      setIterations(its.data);
    }
  }, [get, experimentId, adopt]);

  useEffect(() => {
    void load();
  }, [load]);

  const closedIterations = useMemo(
    () => iterations.filter((it) => it.state === 'closed'),
    [iterations],
  );

  // --- Details ------------------------------------------------------------
  async function saveDetails(event: React.FormEvent) {
    event.preventDefault();
    if (!experiment || savingDetails) return;
    setDetailsError(null);
    const count = Number(planned);
    if (name.trim().length === 0) return setDetailsError('Enter a name.');
    if (!Number.isInteger(count) || count < 1 || count > 12) {
      return setDetailsError('Planned experiment Iterations must be a whole number from 1 to 12.');
    }
    setSavingDetails(true);
    const res = await patch<ExperimentDTO>(`/api/diagnostics/experiments/${experiment.id}`, {
      name: name.trim(),
      description: description.trim() === '' ? null : description.trim(),
      plannedIterationCount: count,
    });
    setSavingDetails(false);
    if (res.error) {
      setDetailsError(describeApiError(res.error, 'The details could not be saved.'));
      return;
    }
    setExperiment({ ...experiment, ...(res.data ?? {}) });
    setAnnouncement('Experiment details saved.');
  }

  // --- Status (+ the blockingRecordedSince offer, task 14.6) ----------------
  async function saveStatus() {
    if (!experiment || savingStatus || statusChoice === experiment.status) return;
    setSavingStatus(true);
    const previous = experiment.status;
    const res = await patch<ExperimentDTO>(`/api/diagnostics/experiments/${experiment.id}`, {
      status: statusChoice,
    });
    setSavingStatus(false);
    if (res.error || !res.data) {
      setAnnouncement(describeApiError(res.error, 'The status could not be changed.'));
      return;
    }
    setExperiment({ ...experiment, ...res.data });
    setAnnouncement(`Status is now ${EXPERIMENT_STATUS_LABEL[res.data.status]}.`);
    // The offer is shown on every change to Running; it skips itself when the
    // date is already set or no experiment Iteration has a start date.
    if (res.data.status === 'running' && previous !== 'running') setOfferOpen(true);
  }

  function closeOffer(outcome: OfferOutcome, message: string) {
    setOfferOpen(false);
    if (message) setAnnouncement(message);
    // Return focus to the status select (the button is disabled by now, and a
    // disabled control cannot hold focus), also when the offer skipped itself.
    // `outcome` only changes the message, which the offer supplies.
    void outcome;
    statusSelectRef.current?.focus();
  }

  const experimentStartTimes = useMemo(() => {
    if (!experiment) return [];
    const byId = new Map(iterations.map((it) => [it.id, it] as const));
    return experiment.iterations
      .filter((row) => row.period === 'experiment')
      .map((row) => byId.get(row.iterationId)?.startTime);
  }, [experiment, iterations]);

  // --- Assignments --------------------------------------------------------
  function setChoice(iterationId: string, choice: Choice) {
    setChoices((prev) => ({ ...prev, [iterationId]: choice }));
  }

  async function saveAssignments() {
    if (!experiment || savingAssignments) return;
    setAssignmentError(null);
    const assignments = Object.entries(choices)
      .filter((entry): entry is [string, 'baseline' | 'experiment'] => entry[1] !== 'none')
      .map(([iterationId, period]) => ({ iterationId, period }));
    setSavingAssignments(true);
    const res = await request<ExperimentDetailDTO>(
      `/api/diagnostics/experiments/${experiment.id}/iterations`,
      { method: 'PUT', body: JSON.stringify({ assignments }) },
    );
    setSavingAssignments(false);
    if (res.error || !res.data) {
      setAssignmentError(describeApiError(res.error, 'The assignments could not be saved.'));
      return;
    }
    setExperiment(res.data);
    setChoices(choicesFrom(res.data));
    setAnnouncement('Period assignments saved.');
  }

  // --- Backfill -----------------------------------------------------------
  function toggleBackfill(iterationId: string, checked: boolean) {
    setEstimate(null);
    setBackfillIds((prev) =>
      checked ? [...prev, iterationId] : prev.filter((id) => id !== iterationId),
    );
  }

  async function runEstimate() {
    if (!experiment || backfillIds.length === 0 || backfillBusy) return;
    setBackfillBusy(true);
    setBackfillError(null);
    const res = await post<BackfillEstimate>('/api/diagnostics/backfills/estimate', {
      connectionScopeId: experiment.connectionScopeId,
      iterationIds: backfillIds,
    });
    setBackfillBusy(false);
    if (res.error || !res.data) {
      setBackfillError(describeApiError(res.error, 'The estimate could not be made.'));
      return;
    }
    setEstimate(res.data);
    setAnnouncement(
      res.data.requests === 'unknown'
        ? 'The request cost is unknown: no earlier refresh on this board has a recorded count.'
        : `Estimated source requests: ${res.data.requests}.`,
    );
  }

  async function startBackfill() {
    if (!experiment || backfillIds.length === 0 || backfillBusy) return;
    setBackfillBusy(true);
    setBackfillError(null);
    setActiveRunId(null);
    const res = await post<BackfillDTO>('/api/diagnostics/backfills', {
      connectionScopeId: experiment.connectionScopeId,
      iterationIds: backfillIds,
      ...(repull ? { repull: true } : {}),
    });
    if (res.error || !res.data) {
      setBackfillBusy(false);
      const details = res.error?.details as { backfillRunId?: string } | undefined;
      if (res.error?.code === 'BACKFILL_RULE_VIOLATED' && details?.backfillRunId) {
        setActiveRunId(details.backfillRunId);
      }
      setBackfillError(describeApiError(res.error, 'The backfill could not be started.'));
      return;
    }
    router.push(`/admin/diagnostics/backfills/${res.data.id}?experimentId=${experimentId}`);
  }

  // --- Delete -------------------------------------------------------------
  async function confirmDelete() {
    if (!experiment) return;
    const res = await request<undefined>(`/api/diagnostics/experiments/${experiment.id}`, {
      method: 'DELETE',
    });
    if (res.error) {
      setAnnouncement(describeApiError(res.error, 'The experiment could not be deleted.'));
      setConfirmingDelete(false);
      return;
    }
    router.push('/admin/diagnostics/experiments');
  }

  // The confirm step swaps the delete button for two others; move focus with it.
  useEffect(() => {
    const target = deleteFocusPendingRef.current;
    if (target === null) return;
    deleteFocusPendingRef.current = null;
    (target === 'keep' ? keepButtonRef : deleteButtonRef).current?.focus();
  }, [confirmingDelete]);

  // --- Render -------------------------------------------------------------
  if (loading) {
    return (
      <section className="diag-section" aria-labelledby="diag-exp-heading">
        <h2 id="diag-exp-heading" className="diag-section__heading">
          Experiment
        </h2>
        <p className="diag-section__body">Loading the experiment…</p>
      </section>
    );
  }
  if (loadError || !experiment) {
    return (
      <section className="diag-section" aria-labelledby="diag-exp-heading">
        <h2 id="diag-exp-heading" className="diag-section__heading">
          Experiment
        </h2>
        <p role="alert" className="diag-alert diag-alert--error">
          {loadError ?? 'This experiment could not be found.'}
        </p>
        <div className="diag-next-steps">
          <button type="button" className="diag-btn" onClick={() => void load()}>
            Retry
          </button>
          <Link href="/admin/diagnostics/experiments" className="diag-btn">
            Back to experiments
          </Link>
        </div>
      </section>
    );
  }

  const baselineSelected = Object.values(choices).filter((c) => c === 'baseline').length;
  const experimentSelected = Object.values(choices).filter((c) => c === 'experiment').length;

  return (
    <>
      <p className="diag-sr-live" role="status" aria-live="polite">
        {announcement}
      </p>

      {/* ---- Details and status ---------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-exp-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-exp-heading" className="diag-section__heading">
            {experiment.name}
          </h2>
          <Link href="/admin/diagnostics/experiments" className="diag-btn">
            All experiments
          </Link>
          <Link
            href={`/admin/diagnostics/scopes/${experiment.connectionScopeId}`}
            className="diag-btn"
          >
            Board Iterations
          </Link>
          <Link
            href={`/admin/diagnostics/scopes/${experiment.connectionScopeId}/definitions`}
            className="diag-btn"
          >
            Definitions
          </Link>
          <Link href={`/admin/diagnostics/experiments/${experiment.id}/comparison`} className="diag-btn">
            Comparison
          </Link>
          <Link href={`/admin/diagnostics/experiments/${experiment.id}/coverage`} className="diag-btn">
            Coverage
          </Link>
        </div>
        <dl className="diag-kv">
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Status</dt>
            <dd className="diag-kv__val">{EXPERIMENT_STATUS_LABEL[experiment.status]}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Started</dt>
            <dd className="diag-kv__val">{formatUtcDate(experiment.startedAt)}</dd>
          </div>
        </dl>

        <form className="diag-form" onSubmit={saveDetails} noValidate>
          <div className="diag-field">
            <label htmlFor="diag-exp-edit-name" className="diag-field__label">
              Name
            </label>
            <input
              id="diag-exp-edit-name"
              className="diag-input"
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="diag-field">
            <label htmlFor="diag-exp-edit-description" className="diag-field__label">
              Description (optional)
            </label>
            <textarea
              id="diag-exp-edit-description"
              className="diag-input"
              rows={3}
              maxLength={2000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="diag-field">
            <label htmlFor="diag-exp-edit-planned" className="diag-field__label">
              Planned experiment Iterations
            </label>
            <input
              id="diag-exp-edit-planned"
              className="diag-input"
              type="number"
              min={1}
              max={12}
              value={planned}
              onChange={(e) => setPlanned(e.target.value)}
            />
          </div>
          {detailsError && (
            <p role="alert" className="diag-alert diag-alert--error">
              {detailsError}
            </p>
          )}
          <button type="submit" className="diag-btn" disabled={savingDetails}>
            {savingDetails ? 'Saving…' : 'Save details'}
          </button>
        </form>
      </section>

      <section className="diag-section" aria-labelledby="diag-exp-status-heading">
        <h2 id="diag-exp-status-heading" className="diag-section__heading">
          Status
        </h2>
        <p className="diag-section__body">
          Changing the status never changes a snapshot. Moving to Running offers to record
          blocking from the first experiment Iteration, and you can decline.
        </p>
        <div className="diag-field">
          <label htmlFor="diag-exp-status" className="diag-field__label">
            Experiment status
          </label>
          <select
            id="diag-exp-status"
            ref={statusSelectRef}
            className="diag-select"
            value={statusChoice}
            onChange={(e) => setStatusChoice(e.target.value as ExperimentStatus)}
          >
            {(Object.keys(EXPERIMENT_STATUS_LABEL) as ExperimentStatus[]).map((s) => (
              <option key={s} value={s}>
                {EXPERIMENT_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className="diag-btn diag-btn--primary"
          onClick={() => void saveStatus()}
          disabled={savingStatus || statusChoice === experiment.status}
        >
          {savingStatus ? 'Updating…' : 'Update status'}
        </button>
      </section>

      {/* ---- Period assignment ----------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-exp-assign-heading">
        <h2 id="diag-exp-assign-heading" className="diag-section__heading">
          Baseline and experiment Iterations
        </h2>
        <p className="diag-section__body">
          A baseline Iteration must be closed, and every baseline Iteration must start before
          every experiment Iteration. Each Iteration belongs to one period.
        </p>
        {iterationsError ? (
          <p role="alert" className="diag-alert diag-alert--error">
            {iterationsError}
          </p>
        ) : iterations.length === 0 ? (
          <p className="diag-section__body">This board has no Iterations.</p>
        ) : (
          <div className="diag-table-wrap">
            <table className="diag-table">
              <caption className="diag-table__caption">
                Iterations of the board and their period ({baselineSelected} baseline,{' '}
                {experimentSelected} experiment)
              </caption>
              <thead>
                <tr>
                  <th scope="col">Iteration</th>
                  <th scope="col">State</th>
                  <th scope="col">Start</th>
                  <th scope="col">Period</th>
                </tr>
              </thead>
              <tbody>
                {iterations.map((it) => {
                  const selectId = `diag-exp-period-${it.id}`;
                  return (
                    <tr key={it.id}>
                      <th scope="row" className="diag-table__rowhead">
                        <label htmlFor={selectId}>{it.name}</label>
                      </th>
                      <td>{STATE_LABEL[it.state]}</td>
                      <td>{formatUtcDate(it.startTime)}</td>
                      <td>
                        <select
                          id={selectId}
                          className="diag-select"
                          value={choices[it.id] ?? 'none'}
                          onChange={(e) => setChoice(it.id, e.target.value as Choice)}
                        >
                          <option value="none">Not assigned</option>
                          <option value="baseline" disabled={it.state !== 'closed'}>
                            Baseline{it.state !== 'closed' ? ' (closed Iterations only)' : ''}
                          </option>
                          <option value="experiment">Experiment</option>
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {assignmentError && (
          <p role="alert" className="diag-alert diag-alert--error">
            {assignmentError}
          </p>
        )}
        <button
          type="button"
          className="diag-btn diag-btn--primary"
          onClick={() => void saveAssignments()}
          disabled={savingAssignments || iterations.length === 0}
        >
          {savingAssignments ? 'Saving…' : 'Save assignments'}
        </button>
      </section>

      {/* ---- Backfill --------------------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-exp-backfill-heading">
        <h2 id="diag-exp-backfill-heading" className="diag-section__heading">
          Backfill closed Iterations
        </h2>
        <p className="diag-section__body">
          Build snapshots for past Iterations under the current definitions, one at a time.
          Choose up to {MAX_BACKFILL} closed Iterations. The estimate comes from earlier
          refreshes of this board.
        </p>
        {closedIterations.length === 0 ? (
          <p className="diag-section__body">There are no closed Iterations to backfill.</p>
        ) : (
          <fieldset className="diag-field">
            <legend className="diag-field__label">Closed Iterations</legend>
            {closedIterations.map((it) => {
              const checked = backfillIds.includes(it.id);
              const id = `diag-exp-backfill-${it.id}`;
              return (
                <div key={it.id}>
                  <input
                    id={id}
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && backfillIds.length >= MAX_BACKFILL}
                    onChange={(e) => toggleBackfill(it.id, e.target.checked)}
                  />{' '}
                  <label htmlFor={id}>
                    {it.name} (starts {formatUtcDate(it.startTime)})
                  </label>
                </div>
              );
            })}
            <p className="diag-field__hint">
              {backfillIds.length} selected, at most {MAX_BACKFILL}.
            </p>
            <div>
              <input
                id="diag-exp-backfill-repull"
                type="checkbox"
                checked={repull}
                onChange={(e) => setRepull(e.target.checked)}
              />{' '}
              <label htmlFor="diag-exp-backfill-repull">
                Pull fresh from Jira, even if a snapshot already exists
              </label>
            </div>
            <p className="diag-field__hint">
              Use this to re-measure Sprints after a fix. It takes as long as the first backfill.
            </p>
          </fieldset>
        )}

        {estimate && (
          <p className="diag-section__body">
            {estimate.requests === 'unknown'
              ? 'Estimated source requests: unknown. No earlier refresh of this board has a recorded count.'
              : `Estimated source requests: about ${estimate.requests}, based on ${estimate.basedOnJobs} earlier ${
                  estimate.basedOnJobs === 1 ? 'refresh' : 'refreshes'
                }.`}
          </p>
        )}
        {estimate?.retroPoint && (
          <p className="diag-section__body">
            This board has a retro point, so the backfill measures each Sprint at its retro point.
          </p>
        )}
        {backfillError && (
          <p role="alert" className="diag-alert diag-alert--error">
            {backfillError}
            {activeRunId && (
              <>
                {' '}
                <Link href={`/admin/diagnostics/backfills/${activeRunId}?experimentId=${experimentId}`}>
                  Open the running backfill
                </Link>
              </>
            )}
          </p>
        )}
        <div className="diag-dialog__actions">
          <button
            type="button"
            className="diag-btn"
            onClick={() => void runEstimate()}
            disabled={backfillBusy || backfillIds.length === 0}
          >
            Estimate requests
          </button>
          <button
            type="button"
            className="diag-btn diag-btn--primary"
            onClick={() => void startBackfill()}
            disabled={backfillBusy || backfillIds.length === 0}
          >
            Start backfill
          </button>
        </div>
      </section>

      {/* ---- Delete ----------------------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-exp-delete-heading">
        <h2 id="diag-exp-delete-heading" className="diag-section__heading">
          Delete this experiment
        </h2>
        <p className="diag-section__body">
          Deleting hides the experiment from your list. Snapshots are not changed.
        </p>
        {confirmingDelete ? (
          <div className="diag-dialog__actions">
            <button
              type="button"
              className="diag-btn diag-btn--danger"
              onClick={() => void confirmDelete()}
            >
              Confirm delete
            </button>
            <button
              type="button"
              ref={keepButtonRef}
              className="diag-btn"
              onClick={() => {
                deleteFocusPendingRef.current = 'delete';
                setConfirmingDelete(false);
              }}
            >
              Keep experiment
            </button>
          </div>
        ) : (
          <button
            type="button"
            ref={deleteButtonRef}
            className="diag-btn diag-btn--danger"
            onClick={() => {
              deleteFocusPendingRef.current = 'keep';
              setConfirmingDelete(true);
            }}
          >
            Delete experiment
          </button>
        )}
      </section>

      {offerOpen && (
        <BlockingRecordedSinceOffer
          scopeId={experiment.connectionScopeId}
          experimentStartTimes={experimentStartTimes}
          onClose={closeOffer}
        />
      )}
    </>
  );
}
