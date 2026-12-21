/**
 * Property tests for the retro point rule (flow-experiment-support R23). Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { computeRetroPoint } from '@/lib/diagnostics/core/retroPoint';
import { isWorkingDay, localDateKey } from '@/lib/diagnostics/core/workingDays';
import type { WorkingCalendar } from '@/lib/diagnostics/core/workingDays';
import type { IsoWeekday, RetroAnchor } from '@/lib/diagnostics/core/types';

const START = Date.parse('2029-01-01T00:00:00Z');
const SPAN_DAYS = 3 * 365;

const zoneArb = fc.constantFrom('Africa/Johannesburg', 'Europe/London', 'UTC', 'America/New_York');
const weekdaysArb = fc
  .uniqueArray(fc.constantFrom<IsoWeekday>(1, 2, 3, 4, 5, 6, 7), { minLength: 1, maxLength: 7 })
  .map((days) => days.sort((a, b) => a - b));
const holidaysArb = fc
  .array(fc.integer({ min: 0, max: SPAN_DAYS }), { maxLength: 12 })
  .map((offsets) => offsets.map((o) => new Date(START + o * 86_400_000).toISOString().slice(0, 10)));
const calendarArb: fc.Arbitrary<WorkingCalendar> = fc.record({
  tz: zoneArb,
  workingWeekdays: weekdaysArb,
  holidays: holidaysArb,
});
const endArb = fc.integer({ min: 0, max: SPAN_DAYS * 86_400_000 }).map((o) => START + o);
// Hours 05 to 22 stay clear of the hour a daylight saving change skips or repeats.
const timeArb = fc
  .tuple(fc.integer({ min: 5, max: 22 }), fc.integer({ min: 0, max: 59 }))
  .map(([h, m]) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
const anchorArb = fc.constantFrom<RetroAnchor>('before_sprint_end', 'after_sprint_end');

function compute(anchor: RetroAnchor, workingDay: number, time: string, endMs: number, calendar: WorkingCalendar) {
  return computeRetroPoint({ rule: { anchor, workingDay, time }, plannedEndMs: endMs, sprintStartMs: null, calendar });
}
function localTime(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}

describe('retro point properties', () => {
  it('the result is on a working day in the business timezone, at the configured time', () => {
    fc.assert(
      fc.property(anchorArb, fc.integer({ min: 0, max: 9 }), timeArb, endArb, calendarArb, (anchor, day, time, end, cal) => {
        const result = compute(anchor, day, time, end, cal);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(isWorkingDay(localDateKey(result.asOfMs, cal.tz), cal)).toBe(true);
        expect(localTime(result.asOfMs, cal.tz)).toBe(time);
      }),
      { numRuns: 200 },
    );
  });

  it('before_sprint_end instants strictly decrease as the working day increases', () => {
    fc.assert(
      fc.property(timeArb, endArb, calendarArb, (time, end, cal) => {
        const instants = Array.from({ length: 10 }, (_, day) => compute('before_sprint_end', day, time, end, cal));
        for (let i = 1; i < instants.length; i += 1) {
          const prev = instants[i - 1];
          const next = instants[i];
          if (!prev?.ok || !next?.ok) throw new Error('expected ok');
          expect(next.asOfMs).toBeLessThan(prev.asOfMs);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('after_sprint_end instants strictly increase as the working day increases', () => {
    fc.assert(
      fc.property(timeArb, endArb, calendarArb, (time, end, cal) => {
        const instants = Array.from({ length: 10 }, (_, day) => compute('after_sprint_end', day, time, end, cal));
        for (let i = 1; i < instants.length; i += 1) {
          const prev = instants[i - 1];
          const next = instants[i];
          if (!prev?.ok || !next?.ok) throw new Error('expected ok');
          expect(next.asOfMs).toBeGreaterThan(prev.asOfMs);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('after_sprint_end is later than the end day; before_sprint_end is not after the end day', () => {
    fc.assert(
      fc.property(anchorArb, fc.integer({ min: 0, max: 9 }), timeArb, endArb, calendarArb, (anchor, day, time, end, cal) => {
        const result = compute(anchor, day, time, end, cal);
        if (!result.ok) throw new Error('expected ok');
        const endKey = localDateKey(end, cal.tz);
        const resultKey = localDateKey(result.asOfMs, cal.tz);
        if (anchor === 'after_sprint_end') expect(resultKey > endKey).toBe(true);
        else expect(resultKey <= endKey).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('is deterministic', () => {
    fc.assert(
      fc.property(anchorArb, fc.integer({ min: 0, max: 9 }), timeArb, endArb, calendarArb, (anchor, day, time, end, cal) => {
        expect(compute(anchor, day, time, end, cal)).toEqual(compute(anchor, day, time, end, cal));
      }),
      { numRuns: 100 },
    );
  });
});
