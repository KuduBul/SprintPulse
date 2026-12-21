/**
 * Retro point (flow-experiment-support R23) — `core/retroPoint.ts`.
 *
 * Teams hold the retro before the Sprint closes in the source system, so each
 * board states the moment at which every Sprint is measured:
 *  - `before_sprint_end`: `workingDay` counts BACK from the last working day on
 *    or before the planned end date (0 = that last working day, 1 = the one
 *    before it, …);
 *  - `after_sprint_end`: `workingDay` counts FORWARD from the first working day
 *    strictly after the planned end date (0 = that first working day, 1 = the
 *    next, …).
 * The day, the working weekdays and the holidays are read in the business
 * timezone; `time` is the local wall-clock time on that day. A wall-clock time
 * that a DST change skips resolves forward to the first valid instant.
 *
 * Pure: no clock reads, no I/O. Example (synthetic data only):
 *   computeRetroPoint({
 *     rule: { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' },
 *     plannedEndMs, sprintStartMs, calendar,
 *   });   // { ok: true, asOfMs } — 11:00 on the second-last working day
 */
import {
  isValidTimeZone,
  localDateKey,
  localTimeOnDate,
  workingDayAfter,
  workingDayOnOrBefore,
} from './workingDays';
import type { WorkingCalendar } from './workingDays';
import type { RetroPointRule } from './types';

export type RetroPointFailure =
  | 'RETRO_RULE_INVALID'
  | 'PLANNED_END_UNKNOWN'
  | 'WORKING_CALENDAR_INVALID'
  | 'BEFORE_SPRINT_START';

export interface RetroPointInput {
  rule: RetroPointRule;
  /** Planned end of the Sprint, UTC ms. */
  plannedEndMs: number;
  /** Start of the Sprint, UTC ms; null when unknown (the start check is skipped). */
  sprintStartMs: number | null;
  calendar: WorkingCalendar;
}

export type RetroPointResult = { ok: true; asOfMs: number } | { ok: false; reason: RetroPointFailure };

export const MAX_RETRO_WORKING_DAY = 9;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Plain-words text for each failure, shown beside the fallback measurement. */
export const RETRO_POINT_FAILURE_TEXT: Readonly<Record<RetroPointFailure, string>> = {
  RETRO_RULE_INVALID: 'The retro point rule is not valid',
  PLANNED_END_UNKNOWN: 'The Sprint has no planned end date',
  WORKING_CALENDAR_INVALID: 'The working calendar has no working days',
  BEFORE_SPRINT_START: 'The retro point is before the Sprint started',
};

export function parseRetroTime(time: string): { hour: number; minute: number } | null {
  const match = TIME_PATTERN.exec(time);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function computeRetroPoint(input: RetroPointInput): RetroPointResult {
  const { rule, plannedEndMs, sprintStartMs, calendar } = input;
  const time = parseRetroTime(rule.time);
  if (
    !time ||
    !Number.isInteger(rule.workingDay) ||
    rule.workingDay < 0 ||
    rule.workingDay > MAX_RETRO_WORKING_DAY ||
    (rule.anchor !== 'before_sprint_end' && rule.anchor !== 'after_sprint_end')
  ) {
    return { ok: false, reason: 'RETRO_RULE_INVALID' };
  }
  if (!Number.isFinite(plannedEndMs)) return { ok: false, reason: 'PLANNED_END_UNKNOWN' };
  if (calendar.workingWeekdays.length === 0 || !isValidTimeZone(calendar.tz)) {
    return { ok: false, reason: 'WORKING_CALENDAR_INVALID' };
  }
  const endDay = localDateKey(plannedEndMs, calendar.tz);
  const day =
    rule.anchor === 'before_sprint_end'
      ? workingDayOnOrBefore(endDay, rule.workingDay, calendar)
      : workingDayAfter(endDay, rule.workingDay, calendar);
  if (day === null) return { ok: false, reason: 'WORKING_CALENDAR_INVALID' };
  const asOfMs = localTimeOnDate(day, time.hour, time.minute, calendar.tz);
  if (sprintStartMs !== null && Number.isFinite(sprintStartMs) && asOfMs < sprintStartMs) {
    return { ok: false, reason: 'BEFORE_SPRINT_START' };
  }
  return { ok: true, asOfMs };
}
