'use client';

import { useState } from 'react';
import type { OverrideDraft, ErrorMap } from './mappingModel';
import { FieldError, describedBy } from './FieldError';

export interface StatusOption {
  statusId: string;
  name: string;
}

interface Props {
  overrides: OverrideDraft[];
  statuses: readonly StatusOption[];
  errors: ErrorMap;
  onChange: (next: OverrideDraft[]) => void;
}

/**
 * Backward overrides: per from-status/to-status pair, force a move to count as
 * a backward transition (include) or not (exclude) regardless of Stage ranks.
 */
export function BackwardOverridesEditor({ overrides, statuses, errors, onChange }: Props) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [include, setInclude] = useState('true');
  const [localError, setLocalError] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const nameOf = (id: string) => statuses.find((s) => s.statusId === id)?.name ?? id;
  const label = (id: string) => `${nameOf(id)} (ID ${id})`;
  const apiError = errors.backwardOverrides;
  const error = localError ?? apiError;

  function add() {
    if (!from || !to) return setLocalError('Choose both a from status and a to status.');
    if (from === to) return setLocalError('The from and to statuses must be different.');
    if (overrides.some((o) => o.fromStatusId === from && o.toStatusId === to)) {
      return setLocalError('An override for this pair already exists. Remove it first to change it.');
    }
    setLocalError(null);
    onChange([...overrides, { fromStatusId: from, toStatusId: to, include: include === 'true' }]);
    setNote(`Added override from ${nameOf(from)} to ${nameOf(to)}.`);
    setFrom('');
    setTo('');
  }

  function remove(index: number) {
    const o = overrides[index];
    onChange(overrides.filter((_, i) => i !== index));
    if (o) setNote(`Removed override from ${nameOf(o.fromStatusId)} to ${nameOf(o.toStatusId)}.`);
  }

  return (
    <fieldset className="diag-fieldset" aria-describedby="diag-override-hint">
      <legend className="diag-fieldset__legend">Backward overrides</legend>
      <p id="diag-override-hint" className="diag-field__hint">
        Overrides decide whether a specific status move counts as a backward transition, whatever the
        Stage ranks say.
      </p>

      {overrides.length > 0 ? (
        <ul className="diag-list diag-list--plain" aria-label="Backward overrides">
          {overrides.map((o, i) => (
            <li key={`${o.fromStatusId}>${o.toStatusId}`} className="diag-inline-row">
              <span>
                {label(o.fromStatusId)} to {label(o.toStatusId)}:{' '}
                <strong>{o.include ? 'counts as backward' : 'does not count as backward'}</strong>
              </span>
              <button
                type="button"
                className="diag-btn"
                aria-label={`Remove override from ${nameOf(o.fromStatusId)} to ${nameOf(o.toStatusId)}`}
                onClick={() => remove(i)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="diag-field__hint">No overrides set.</p>
      )}

      <div className="diag-field-grid">
        <div className="diag-field">
          <label htmlFor="diag-override-from" className="diag-field__label">
            Override from status
          </label>
          <select
            id="diag-override-from"
            className="diag-select"
            value={from}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy(error && 'diag-override-error')}
            onChange={(e) => setFrom(e.target.value)}
          >
            <option value="">Choose a status</option>
            {statuses.map((s) => (
              <option key={s.statusId} value={s.statusId}>
                {s.name} (ID {s.statusId})
              </option>
            ))}
          </select>
        </div>
        <div className="diag-field">
          <label htmlFor="diag-override-to" className="diag-field__label">
            Override to status
          </label>
          <select
            id="diag-override-to"
            className="diag-select"
            value={to}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy(error && 'diag-override-error')}
            onChange={(e) => setTo(e.target.value)}
          >
            <option value="">Choose a status</option>
            {statuses.map((s) => (
              <option key={s.statusId} value={s.statusId}>
                {s.name} (ID {s.statusId})
              </option>
            ))}
          </select>
        </div>
        <div className="diag-field">
          <label htmlFor="diag-override-include" className="diag-field__label">
            Override effect
          </label>
          <select
            id="diag-override-include"
            className="diag-select"
            value={include}
            onChange={(e) => setInclude(e.target.value)}
          >
            <option value="true">Counts as backward</option>
            <option value="false">Does not count as backward</option>
          </select>
        </div>
      </div>
      <FieldError id="diag-override-error" message={error ?? undefined} />
      <button type="button" className="diag-btn" onClick={add}>
        Add override
      </button>
      <p className="sr-only" aria-live="polite">
        {note}
      </p>
    </fieldset>
  );
}
