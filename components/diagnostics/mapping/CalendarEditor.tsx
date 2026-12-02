'use client';

import { useState } from 'react';
import { WEEKDAYS, isValidIsoDate, type ErrorMap, type SettingsDraft } from './mappingModel';
import { FieldError, describedBy } from './FieldError';

interface Props {
  draft: SettingsDraft;
  errors: ErrorMap;
  onTimezone: (tz: string) => void;
  onHolidays: (dates: string[]) => void;
  onWeekdays: (days: number[]) => void;
}

function timeZoneChoices(): string[] {
  try {
    return typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  } catch {
    return [];
  }
}

/** Business timezone, holidays and working weekdays (R6.6). */
export function CalendarEditor({ draft, errors, onTimezone, onHolidays, onWeekdays }: Props) {
  const [newHoliday, setNewHoliday] = useState('');
  const [holidayError, setHolidayError] = useState<string | null>(null);
  const [holidayNote, setHolidayNote] = useState('');

  function addHoliday() {
    const value = newHoliday.trim();
    if (!isValidIsoDate(value)) {
      setHolidayError('Enter a real date as YYYY-MM-DD, for example 2025-12-25.');
      return;
    }
    if (draft.holidays.includes(value)) {
      setHolidayError(`${value} is already in the list.`);
      return;
    }
    setHolidayError(null);
    onHolidays([...draft.holidays, value].sort());
    setHolidayNote(`Added holiday ${value}.`);
    setNewHoliday('');
  }

  function removeHoliday(date: string) {
    onHolidays(draft.holidays.filter((d) => d !== date));
    setHolidayNote(`Removed holiday ${date}.`);
  }

  function toggleDay(day: number, checked: boolean) {
    const next = checked ? [...draft.workingWeekdays, day] : draft.workingWeekdays.filter((d) => d !== day);
    onWeekdays([...new Set(next)].sort((a, b) => a - b));
  }

  const tzErr = errors.timezone;
  const holidaysApiErr = errors.holidays;
  const holidayInputErr = holidayError ?? holidaysApiErr;
  const daysErr = errors.workingWeekdays;
  const zones = timeZoneChoices();

  return (
    <fieldset className="diag-fieldset">
      <legend className="diag-fieldset__legend">Business calendar</legend>

      <div className="diag-field">
        <label htmlFor="diag-timezone" className="diag-field__label">
          Business timezone
        </label>
        <input
          id="diag-timezone"
          className="diag-input"
          type="text"
          list={zones.length > 0 ? 'diag-timezone-list' : undefined}
          autoComplete="off"
          value={draft.timezone}
          aria-invalid={tzErr ? true : undefined}
          aria-describedby={describedBy('diag-timezone-hint', tzErr && 'diag-timezone-error')}
          onChange={(e) => onTimezone(e.target.value)}
        />
        {zones.length > 0 && (
          <datalist id="diag-timezone-list">
            {zones.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
        )}
        <p id="diag-timezone-hint" className="diag-field__hint">
          IANA name, for example Africa/Johannesburg. Used to decide which day an event falls on.
        </p>
        <FieldError id="diag-timezone-error" message={tzErr} />
      </div>

      <fieldset className="diag-fieldset diag-fieldset--inner">
        <legend className="diag-fieldset__legend">Working weekdays</legend>
        <div
          className="diag-checkbox-row"
          role="group"
          aria-describedby={describedBy(daysErr && 'diag-weekdays-error')}
        >
          {WEEKDAYS.map((d) => (
            <label key={d.value} className="diag-checkbox">
              <input
                type="checkbox"
                checked={draft.workingWeekdays.includes(d.value)}
                aria-invalid={daysErr ? true : undefined}
                onChange={(e) => toggleDay(d.value, e.target.checked)}
              />{' '}
              {d.label}
            </label>
          ))}
        </div>
        <FieldError id="diag-weekdays-error" message={daysErr} />
      </fieldset>

      <fieldset className="diag-fieldset diag-fieldset--inner">
        <legend className="diag-fieldset__legend">Holidays</legend>
        {draft.holidays.length > 0 ? (
          <ul className="diag-list diag-list--plain" aria-label="Holidays">
            {draft.holidays.map((date) => (
              <li key={date} className="diag-inline-row">
                <code className="diag-code">{date}</code>
                <button
                  type="button"
                  className="diag-btn"
                  aria-label={`Remove holiday ${date}`}
                  onClick={() => removeHoliday(date)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="diag-field__hint">No holidays set.</p>
        )}
        <div className="diag-field">
          <label htmlFor="diag-holiday-new" className="diag-field__label">
            New holiday date
          </label>
          <div className="diag-inline-row">
            <input
              id="diag-holiday-new"
              className="diag-input diag-input--narrow"
              type="text"
              placeholder="YYYY-MM-DD"
              value={newHoliday}
              aria-invalid={holidayInputErr ? true : undefined}
              aria-describedby={describedBy('diag-holiday-hint', holidayInputErr && 'diag-holiday-error')}
              onChange={(e) => setNewHoliday(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addHoliday();
                }
              }}
            />
            <button type="button" className="diag-btn" onClick={addHoliday}>
              Add holiday
            </button>
          </div>
          <p id="diag-holiday-hint" className="diag-field__hint">
            Format YYYY-MM-DD. Holidays are not counted as working days.
          </p>
          <FieldError id="diag-holiday-error" message={holidayInputErr ?? undefined} />
        </div>
        <p className="sr-only" aria-live="polite">
          {holidayNote}
        </p>
      </fieldset>
    </fieldset>
  );
}
