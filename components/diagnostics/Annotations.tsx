'use client';

/**
 * Annotation list and form for a Snapshot (task 21.5, R28.8).
 *
 * Append-only: there is no edit or delete control. Text is rendered as plain
 * text. A polite live region announces the outcome of each save. When the
 * annotation table is not available yet the API answers 503 and this component
 * says so instead of failing silently.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useApi } from '@/lib/hooks/useApi';
import type { AnnotationDTO } from '@/lib/services';
import { errorText } from '@/components/diagnostics/errorText';

export interface AnnotationsProps {
  snapshotId: string;
  /** Called with the number of annotations once known (drives the derived MANUAL flag). */
  onCountChange?: (count: number) => void;
}

const MAX_LENGTH = 2000;

export function Annotations({ snapshotId, onCountChange }: AnnotationsProps) {
  const { get, post } = useApi();
  const fieldId = useId();
  const [items, setItems] = useState<AnnotationDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await get<AnnotationDTO[]>(`/api/diagnostics/snapshots/${snapshotId}/annotations`);
    if (res.error) {
      if (res.error.code === 'ANNOTATIONS_UNAVAILABLE') setUnavailable(true);
      else setLoadError(errorText(res.error, 'Failed to load annotations.'));
    } else if (res.data) {
      setItems(res.data);
      onCountChange?.(res.data.length);
    }
    setLoading(false);
  }, [get, snapshotId, onCountChange]);

  useEffect(() => {
    load();
  }, [load]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      setFieldError('Enter the annotation text.');
      return;
    }
    if (trimmed.length > MAX_LENGTH) {
      setFieldError(`Annotation text must be at most ${MAX_LENGTH} characters.`);
      return;
    }
    setFieldError(null);
    setSaving(true);
    setStatus('Saving annotation…');
    const res = await post<AnnotationDTO>(`/api/diagnostics/snapshots/${snapshotId}/annotations`, {
      text: trimmed,
    });
    setSaving(false);
    if (res.error) {
      if (res.error.code === 'ANNOTATIONS_UNAVAILABLE') setUnavailable(true);
      setStatus(`Annotation not saved: ${errorText(res.error, 'unknown error')}`);
      return;
    }
    if (res.data) {
      const next = [...items, res.data];
      setItems(next);
      onCountChange?.(next.length);
      setText('');
      setStatus('Annotation added.');
    }
  }

  return (
    <section className="diag-section" aria-labelledby="diag-annotations-heading">
      <h2 id="diag-annotations-heading" className="diag-section__heading">
        Annotations
      </h2>
      <p className="diag-section__body">
        Notes you add here are kept with this snapshot. They cannot be edited or deleted, and the
        snapshot itself does not change.
      </p>

      {loading ? (
        <p className="diag-section__body">Loading annotations…</p>
      ) : unavailable ? (
        <p role="alert" className="diag-alert diag-alert--warning">
          Annotations are not available yet. The database update for annotations has not been
          applied.
        </p>
      ) : loadError ? (
        <div>
          <p role="alert" className="diag-alert diag-alert--error">
            {loadError}
          </p>
          <button type="button" className="diag-btn" onClick={load}>
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="diag-section__body">No annotations yet.</p>
      ) : (
        <ul className="diag-list diag-list--plain" aria-label="Annotations">
          {items.map((a) => (
            <li key={a.id} className="diag-annotation">
              <span className="diag-muted">{new Date(a.createdAt).toISOString()}</span>
              <p className="diag-annotation__text">{a.text}</p>
            </li>
          ))}
        </ul>
      )}

      {!unavailable && (
        <form className="diag-form" onSubmit={handleSubmit} noValidate>
          <div className="diag-field">
            <label htmlFor={fieldId} className="diag-field__label">
              New annotation
            </label>
            <textarea
              id={fieldId}
              className="diag-textarea"
              value={text}
              maxLength={MAX_LENGTH}
              onChange={(e) => setText(e.target.value)}
              aria-invalid={fieldError ? true : undefined}
              aria-describedby={fieldError ? `${fieldId}-error` : `${fieldId}-hint`}
            />
            <p id={`${fieldId}-hint`} className="diag-field__hint">
              Up to {MAX_LENGTH} characters. Annotations are permanent.
            </p>
            {fieldError && (
              <p id={`${fieldId}-error`} className="diag-field__error" role="alert">
                <span className="diag-field__error-prefix">Error: </span>
                {fieldError}
              </p>
            )}
          </div>
          <button type="submit" className="diag-btn diag-btn--primary" disabled={saving}>
            {saving ? 'Saving…' : 'Add annotation'}
          </button>
        </form>
      )}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {status}
      </p>
    </section>
  );
}
