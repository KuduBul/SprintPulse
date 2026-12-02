'use client';

import type { ThresholdDefinition } from '@/lib/diagnostics/core/types';
import {
  SOURCE_LABEL,
  THRESHOLD_META,
  THRESHOLD_RULES,
  sourceSummary,
  type ErrorMap,
  type ResolvedThresholdView,
  type SettingsDraft,
  type ThresholdRule,
} from './mappingModel';
import { FieldError, describedBy } from './FieldError';

interface Props {
  draft: SettingsDraft;
  errors: ErrorMap;
  /** Saved definitions, used to show each rule's configured source and parameters. */
  saved: Partial<Record<string, Partial<ThresholdDefinition>>> | undefined;
  /** Resolved thresholds frozen with the latest published Snapshot, when one exists. */
  resolved?: Partial<Record<string, ResolvedThresholdView>>;
  onChange: (rule: ThresholdRule, value: string) => void;
}

/** Thresholds: current value, unit, source and allowed range per rule (R6.6, R23.8). */
export function ThresholdsEditor({ draft, errors, saved, resolved, onChange }: Props) {
  return (
    <fieldset className="diag-fieldset" aria-describedby="diag-thresholds-hint">
      <legend className="diag-fieldset__legend">Thresholds</legend>
      <p id="diag-thresholds-hint" className="diag-field__hint">
        Each rule uses the fixed value shown here. Other sources are shown for information and are not
        edited on this page.
      </p>
      <ul className="diag-list diag-threshold-list" aria-label="Threshold values, units, sources and allowed ranges">
        {THRESHOLD_RULES.map((rule) => {
          const m = THRESHOLD_META[rule];
          const id = `diag-threshold-${rule}`;
          const err = errors[`thresholds.${rule}`];
          const { configured, note } = sourceSummary(saved?.[rule], resolved?.[rule]);
          return (
            <li key={rule} className="diag-field">
              <label htmlFor={id} className="diag-field__label">
                {m.label}
              </label>
              <div className="diag-inline-row">
                <input
                  id={id}
                  className="diag-input diag-input--narrow"
                  type="text"
                  inputMode="decimal"
                  value={draft.thresholds[rule]}
                  aria-invalid={err ? true : undefined}
                  aria-describedby={describedBy(`${id}-range`, `${id}-source`, err && `${id}-error`)}
                  onChange={(e) => onChange(rule, e.target.value)}
                />
                <span>{m.unitLabel}</span>
              </div>
              <p id={`${id}-range`} className="diag-field__hint">
                Allowed: {m.min} to {m.max} {m.unitLabel}
              </p>
              <p id={`${id}-source`} className="diag-field__hint">
                Source: {SOURCE_LABEL[configured]}
                {note ? `. ${note}` : ''}
                {m.sources.length === 1 ? ' Only a fixed value is allowed.' : ''}
              </p>
              <FieldError id={`${id}-error`} message={err} />
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}
