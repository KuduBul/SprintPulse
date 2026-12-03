'use client';

/**
 * Create step for an experiment (flow-experiment-support task 14.5; R1.3, R15.1).
 *
 * Lists EVERY Connection_Scope the Facilitator owns, so any linked board can be
 * chosen, and links to the existing board-linking flow for a board that is not
 * linked yet. Name and description are Facilitator text shown as plain text.
 *
 * API routes called:
 * - GET  /api/diagnostics/connection-scopes
 * - POST /api/diagnostics/experiments
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useApi } from '@/lib/hooks/useApi';
import type { ConnectionScopeDTO, ExperimentDTO } from '@/lib/services';
import { describeApiError } from './format';

export function ExperimentCreateForm() {
  const router = useRouter();
  const { get, post } = useApi();
  const [scopes, setScopes] = useState<ConnectionScopeDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [scopeId, setScopeId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [planned, setPlanned] = useState('3');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const res = await get<ConnectionScopeDTO[]>('/api/diagnostics/connection-scopes');
      if (!alive) return;
      if (res.error) setLoadError(res.error.message || 'The boards could not be loaded.');
      else setScopes(res.data ?? []);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [get]);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    setError(null);
    const count = Number(planned);
    if (!scopeId) return setError('Choose a board.');
    if (name.trim().length === 0) return setError('Enter a name.');
    if (!Number.isInteger(count) || count < 1 || count > 12) {
      return setError('Planned experiment Iterations must be a whole number from 1 to 12.');
    }
    setSubmitting(true);
    const res = await post<ExperimentDTO>('/api/diagnostics/experiments', {
      connectionScopeId: scopeId,
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      plannedIterationCount: count,
    });
    if (res.error || !res.data) {
      setError(describeApiError(res.error, 'The experiment could not be created.'));
      setSubmitting(false);
      return;
    }
    router.push(`/admin/diagnostics/experiments/${res.data.id}`);
  }

  return (
    <section className="diag-section" aria-labelledby="diag-exp-new-heading">
      <h2 id="diag-exp-new-heading" className="diag-section__heading">
        New experiment
      </h2>
      <p className="diag-section__body">
        Pick the board the experiment runs on. You assign its Iterations to a baseline and an
        experiment period on the next screen.
      </p>

      {loading ? (
        <p className="diag-section__body">Loading boards…</p>
      ) : loadError ? (
        <>
          <p role="alert" className="diag-alert diag-alert--error">
            {loadError}
          </p>
          <div className="diag-next-steps">
            <Link href="/admin/diagnostics/experiments" className="diag-btn">
              Back to experiments
            </Link>
          </div>
        </>
      ) : (
        <form className="diag-form" onSubmit={onSubmit} noValidate>
          <div className="diag-field">
            <label htmlFor="diag-exp-scope" className="diag-field__label">
              Board
            </label>
            <select
              id="diag-exp-scope"
              className="diag-select"
              value={scopeId}
              onChange={(e) => setScopeId(e.target.value)}
              aria-describedby="diag-exp-scope-hint"
              required
            >
              <option value="">Choose a board</option>
              {scopes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.scopeName}
                </option>
              ))}
            </select>
            <p id="diag-exp-scope-hint" className="diag-field__hint">
              {scopes.length === 0
                ? 'No boards are linked yet. '
                : 'Every board you have linked is listed. '}
              <Link href="/admin/diagnostics/connections">Link another board</Link> from a
              connection.
            </p>
          </div>

          <div className="diag-field">
            <label htmlFor="diag-exp-name" className="diag-field__label">
              Name
            </label>
            <input
              id="diag-exp-name"
              className="diag-input"
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          <div className="diag-field">
            <label htmlFor="diag-exp-description" className="diag-field__label">
              Description (optional)
            </label>
            <textarea
              id="diag-exp-description"
              className="diag-input"
              value={description}
              maxLength={2000}
              rows={4}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="diag-field">
            <label htmlFor="diag-exp-planned" className="diag-field__label">
              Planned experiment Iterations
            </label>
            <input
              id="diag-exp-planned"
              className="diag-input"
              type="number"
              min={1}
              max={12}
              value={planned}
              onChange={(e) => setPlanned(e.target.value)}
              aria-describedby="diag-exp-planned-hint"
            />
            <p id="diag-exp-planned-hint" className="diag-field__hint">
              A whole number from 1 to 12. The default is 3.
            </p>
          </div>

          {error && (
            <p role="alert" className="diag-alert diag-alert--error">
              {error}
            </p>
          )}

          <p className="diag-section__cta">
            <button type="submit" className="diag-btn diag-btn--primary" disabled={submitting}>
              {submitting ? 'Creating…' : 'Create experiment'}
            </button>{' '}
            <Link href="/admin/diagnostics/experiments" className="diag-btn">
              Cancel
            </Link>
          </p>
        </form>
      )}
    </section>
  );
}
