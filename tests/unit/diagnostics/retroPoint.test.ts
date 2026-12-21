/**
 * Unit tests for the retro point rule (flow-experiment-support R23). Synthetic dates only.
 */
import { describe, it, expect } from 'vitest';
import { computeRetroPoint } from '@/lib/diagnostics/core/retroPoint';
import type { RetroPointRule } from '@/lib/diagnostics/core/types';
import type { WorkingCalendar } from '@/lib/diagnostics/core/workingDays';
import { formatInstantInZone } from '@/lib/diagnostics/retroPointFormat';

const JHB: WorkingCalendar = { tz: 'Africa/Johannesburg', workingWeekdays: [1, 2, 3, 4, 5], holidays: [] };
const LON: WorkingCalendar = { tz: 'Europe/London', workingWeekdays: [1, 2, 3, 4, 5], holidays: [] };
const iso = (ms: number) => new Date(ms).toISOString();

function run(rule: RetroPointRule, endIso: string, calendar: WorkingCalendar, startIso: string | null = null) {
  return computeRetroPoint({
    rule,
    plannedEndMs: Date.parse(endIso),
    sprintStartMs: startIso === null ? null : Date.parse(startIso),
    calendar,
  });
}
function at(rule: RetroPointRule, endIso: string, calendar: WorkingCalendar): string {
  const result = run(rule, endIso, calendar);
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
  return iso(result.asOfMs);
}

// 2030-01-18 is a Friday; Johannesburg is UTC+2 all year.
const FRIDAY_END = '2030-01-18T15:00:00Z';
const THREE_TEAMS = {
  secondLast: { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' } as RetroPointRule,
  last: { anchor: 'before_sprint_end', workingDay: 0, time: '11:30' } as RetroPointRule,
  nextSprint: { anchor: 'after_sprint_end', workingDay: 0, time: '09:15' } as RetroPointRule,
};

describe('computeRetroPoint: the three example rules', () => {
  it('11:00 on the second-last working day of the Sprint', () => {
    expect(at(THREE_TEAMS.secondLast, FRIDAY_END, JHB)).toBe('2030-01-17T09:00:00.000Z');
  });
  it('11:30 on the last working day of the Sprint', () => {
    expect(at(THREE_TEAMS.last, FRIDAY_END, JHB)).toBe('2030-01-18T09:30:00.000Z');
  });
  it('09:15 on the first working day of the next Sprint', () => {
    expect(at(THREE_TEAMS.nextSprint, FRIDAY_END, JHB)).toBe('2030-01-21T07:15:00.000Z');
  });
  it('counts later days: before 2 is the third-last, after 1 is the second working day after', () => {
    expect(at({ anchor: 'before_sprint_end', workingDay: 2, time: '08:00' }, FRIDAY_END, JHB)).toBe('2030-01-16T06:00:00.000Z');
    expect(at({ anchor: 'after_sprint_end', workingDay: 1, time: '08:00' }, FRIDAY_END, JHB)).toBe('2030-01-22T06:00:00.000Z');
  });
});

describe('computeRetroPoint: weekends and holidays', () => {
  const SATURDAY_END = '2030-01-19T10:00:00Z';
  it('a planned end on a weekend counts back from the last working day on or before it', () => {
    expect(at(THREE_TEAMS.last, SATURDAY_END, JHB)).toBe('2030-01-18T09:30:00.000Z');
    expect(at(THREE_TEAMS.secondLast, SATURDAY_END, JHB)).toBe('2030-01-17T09:00:00.000Z');
  });
  it('a planned end on a weekend counts forward from the first working day after it', () => {
    expect(at(THREE_TEAMS.nextSprint, SATURDAY_END, JHB)).toBe('2030-01-21T07:15:00.000Z');
  });
  it('a planned end on a holiday skips the holiday going back', () => {
    const cal = { ...JHB, holidays: ['2030-01-18'] };
    expect(at(THREE_TEAMS.last, FRIDAY_END, cal)).toBe('2030-01-17T09:30:00.000Z');
    expect(at(THREE_TEAMS.secondLast, FRIDAY_END, cal)).toBe('2030-01-16T09:00:00.000Z');
  });
  it('a holiday after the end is skipped going forward', () => {
    const cal = { ...JHB, holidays: ['2030-01-21'] };
    expect(at(THREE_TEAMS.nextSprint, FRIDAY_END, cal)).toBe('2030-01-22T07:15:00.000Z');
  });
  it('the end day itself is not counted for after_sprint_end, even when it is a working day', () => {
    const result = at({ anchor: 'after_sprint_end', workingDay: 0, time: '09:00' }, '2030-01-16T10:00:00Z', JHB);
    expect(result).toBe('2030-01-17T07:00:00.000Z');
  });
  it('reads the end date in the business timezone, not UTC', () => {
    // 23:30Z on Friday is already Saturday 01:30 in Johannesburg: last working day is still Friday.
    expect(at(THREE_TEAMS.last, '2030-01-18T23:30:00Z', JHB)).toBe('2030-01-18T09:30:00.000Z');
    // 23:30Z on Thursday is Friday 01:30 in Johannesburg: Friday is the end day.
    expect(at(THREE_TEAMS.last, '2030-01-17T23:30:00Z', JHB)).toBe('2030-01-18T09:30:00.000Z');
  });
});

describe('computeRetroPoint: daylight saving (Europe/London)', () => {
  it('after_sprint_end across the spring change uses the local time after the change', () => {
    // Fri 2030-03-29 (GMT); clocks go forward on Sun 2030-03-31; Monday 09:15 BST is 08:15Z.
    expect(at(THREE_TEAMS.nextSprint, '2030-03-29T17:00:00Z', LON)).toBe('2030-04-01T08:15:00.000Z');
  });
  it('before_sprint_end across the spring change counts working days over the weekend', () => {
    // Planned end Mon 2030-04-01 (BST): second-last working day is Fri 2030-03-29 (GMT).
    expect(at(THREE_TEAMS.secondLast, '2030-04-01T15:00:00Z', LON)).toBe('2030-03-29T11:00:00.000Z');
  });
  it('after_sprint_end across the autumn change', () => {
    // Fri 2030-10-25 (BST); clocks go back on Sun 2030-10-27; Monday 09:15 GMT is 09:15Z.
    expect(at(THREE_TEAMS.nextSprint, '2030-10-25T16:00:00Z', LON)).toBe('2030-10-28T09:15:00.000Z');
  });
  it('keeps the same local time either side of the change', () => {
    const winter = at(THREE_TEAMS.last, '2030-03-29T17:00:00Z', LON);
    const summer = at(THREE_TEAMS.last, '2030-04-05T16:00:00Z', LON);
    expect(formatInstantInZone(Date.parse(winter), 'Europe/London')).toBe('Fri 29 Mar 2030 11:30');
    expect(formatInstantInZone(Date.parse(summer), 'Europe/London')).toBe('Fri 5 Apr 2030 11:30');
  });
});

describe('computeRetroPoint: failures', () => {
  it('is not ok when the computed instant is before the Sprint start', () => {
    const result = run({ anchor: 'before_sprint_end', workingDay: 9, time: '08:00' }, FRIDAY_END, JHB, '2030-01-17T06:00:00Z');
    expect(result).toEqual({ ok: false, reason: 'BEFORE_SPRINT_START' });
  });
  it('is ok when the instant is exactly at the Sprint start', () => {
    const result = run(THREE_TEAMS.last, FRIDAY_END, JHB, '2030-01-18T09:30:00Z');
    expect(result.ok).toBe(true);
  });
  it('rejects an invalid rule, an unknown end and an empty calendar', () => {
    expect(run({ anchor: 'before_sprint_end', workingDay: 10, time: '11:00' }, FRIDAY_END, JHB)).toEqual({ ok: false, reason: 'RETRO_RULE_INVALID' });
    expect(run({ anchor: 'before_sprint_end', workingDay: 1, time: '25:00' }, FRIDAY_END, JHB)).toEqual({ ok: false, reason: 'RETRO_RULE_INVALID' });
    expect(run({ anchor: 'before_sprint_end', workingDay: 1.5, time: '11:00' }, FRIDAY_END, JHB)).toEqual({ ok: false, reason: 'RETRO_RULE_INVALID' });
    expect(run(THREE_TEAMS.last, 'not a date', JHB)).toEqual({ ok: false, reason: 'PLANNED_END_UNKNOWN' });
    expect(run(THREE_TEAMS.last, FRIDAY_END, { ...JHB, workingWeekdays: [] })).toEqual({ ok: false, reason: 'WORKING_CALENDAR_INVALID' });
  });
});

describe('formatInstantInZone', () => {
  it('prints weekday, date and time in the zone', () => {
    expect(formatInstantInZone(Date.parse('2026-12-03T09:00:00Z'), 'Africa/Johannesburg')).toBe('Thu 3 Dec 2026 11:00');
  });
});
