'use client';

import { RANKED_STAGES, STAGE_LABEL, type ErrorMap, type SettingsDraft } from './mappingModel';
import { FieldError, describedBy } from './FieldError';

interface Props {
  draft: SettingsDraft;
  errors: ErrorMap;
  onChange: (stage: (typeof RANKED_STAGES)[number], value: string) => void;
}

/** Stage ranks: integer 0 to 99 per Stage (R6.6). */
export function StageRanksEditor({ draft, errors, onChange }: Props) {
  return (
    <fieldset className="diag-fieldset" aria-describedby="diag-ranks-hint">
      <legend className="diag-fieldset__legend">Stage ranks</legend>
      <p id="diag-ranks-hint" className="diag-field__hint">
        Whole numbers from 0 to 99. A move to a lower rank counts as a backward transition.
      </p>
      <div className="diag-field-grid">
        {RANKED_STAGES.map((stage) => {
          const id = `diag-rank-${stage}`;
          const err = errors[`stageRanks.${stage}`];
          return (
            <div key={stage} className="diag-field">
              <label htmlFor={id} className="diag-field__label">
                {STAGE_LABEL[stage]} rank
              </label>
              <input
                id={id}
                className="diag-input diag-input--narrow"
                type="text"
                inputMode="numeric"
                value={draft.stageRanks[stage]}
                aria-invalid={err ? true : undefined}
                aria-describedby={describedBy(err && `${id}-error`)}
                onChange={(e) => onChange(stage, e.target.value)}
              />
              <FieldError id={`${id}-error`} message={err} />
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}
