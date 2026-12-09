'use client';

/**
 * Experiment list (flow-experiment-support task 14.5; R1.3, R15.1).
 *
 * Lists the Facilitator's experiments with their status as text and links to
 * the experiment's primary page, Discussion signals (R22.14). "New experiment"
 * opens the create step.
 *
 * API route called: GET /api/diagnostics/experiments
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type { ExperimentDTO } from '@/lib/services';
import { EXPERIMENT_STATUS_LABEL, formatUtcDate } from './format';

export function ExperimentList() {
  const { get } = useApi();
  const [experiments, setExperiments] = useState<ExperimentDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<ExperimentDTO[]>('/api/diagnostics/experiments');
    if (res.error) setError(res.error.message || 'The experiments could not be loaded.');
    else setExperiments(res.data ?? []);
    setLoading(false);
  }, [get]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="diag-section" aria-labelledby="diag-exp-list-heading">
      <div className="diag-section__header-row">
        <h2 id="diag-exp-list-heading" className="diag-section__heading">
          Experiments
        </h2>
        <Link href="/admin/diagnostics/experiments/new" className="diag-btn diag-btn--primary">
          New experiment
        </Link>
      </div>
      <p className="diag-section__body">
        An experiment groups the Iterations of one board into a baseline period and an
        experiment period, so the two can be compared later.
      </p>

      <p className="diag-sr-live" role="status" aria-live="polite">
        {loading ? 'Loading experiments…' : error ? '' : `${experiments.length} experiments loaded.`}
      </p>

      {loading ? (
        <p className="diag-section__body">Loading experiments…</p>
      ) : error ? (
        <div>
          <p role="alert" className="diag-alert diag-alert--error">
            {error}
          </p>
          <div className="diag-next-steps">
            <button type="button" className="diag-btn" onClick={() => void load()}>
              Retry
            </button>
            <Link href="/admin/diagnostics" className="diag-btn">
              Back to Diagnostics home
            </Link>
          </div>
        </div>
      ) : experiments.length === 0 ? (
        <p className="diag-section__body">
          There are no experiments yet. Choose New experiment to create one.
        </p>
      ) : (
        <div className="diag-table-wrap">
          <table className="diag-table">
            <caption className="diag-table__caption">Your experiments</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Status</th>
                <th scope="col">Planned experiment Iterations</th>
                <th scope="col">Created</th>
              </tr>
            </thead>
            <tbody>
              {experiments.map((exp) => (
                <tr key={exp.id}>
                  <th scope="row" className="diag-table__rowhead">
                    <Link href={`/admin/diagnostics/experiments/${exp.id}/signals`}>{exp.name}</Link>
                  </th>
                  <td>{EXPERIMENT_STATUS_LABEL[exp.status]}</td>
                  <td>{exp.plannedIterationCount}</td>
                  <td>{formatUtcDate(exp.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
