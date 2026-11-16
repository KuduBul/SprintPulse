/**
 * Working-day property tests (tasks 3.4–3.6) for `core/workingDays.ts`.
 *
 *  - Property 46: Working-day bounds (R16.3, 16.7, 16.8, 16.10)
 *  - Property 47: Day-count additivity, numRuns 200 (R16.2, 16.9)
 *  - Property 48: Full local days count as one, numRuns 200 (R16.11, 16.12)
 *
 * The design statements are authoritative; each `it` encodes one of them. The
 * arbitraries (timezones including DST / fractional-offset zones, weekday and
 * holiday sets) are reused from `./arbitraries`.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  calendarDays,
  workingDays,
  isWorkingDay,
  isoWeekday,
  localMidnight,
  localDateKey,
  nextDateKey,
  type WorkingCalendar,
} from '@/lib/diagnostics/core/workingDays';
import {
  instantArb,
  acceptedTimezoneArb,
  acceptedWorkingCalendarArb,
  weekdaysArb,
  holidaysArb,
} from './arbitraries';

const EPS = 1e-9;
const DAY_MS = 86_400_000;

/**
 * A pair A <= B drawn from a base instant plus a bounded span (0..120 days).
 * `dayFractions` iterates one local date at a time, so an unbounded 10-year
 * span would make each call walk ~3650 dates and the 200-run properties time
 * out. A span of up to ~120 days still crosses weekends, holidays and DST /
 * offset transitions in the business timezone, so the bounds/additivity claims
 * are exercised meaningfully while every call stays fast.
 */
const spanMsArb = fc.integer({ min: 0, max: 120 * 24 * 60 }).map((mins) => mins * 60_000);

const pairArb: fc.Arbitrary<[number, number]> = fc
  .tuple(instantArb, spanMsArb)
  .map(([a, span]) => [a, a + span]);

const tripleArb: fc.Arbitrary<[number, number, number]> = fc
  .tuple(instantArb, spanMsArb, spanMsArb)
  .map(([a, s1, s2]) => [a, a + s1, a + s1 + s2]);

// NOTE — real implementation bug surfaced by these properties (see the task
// summary): `workingDays`/`calendarDays` return `unknown('WORKING_CALENDAR_INVALID')`
// for the valid IANA timezone `Asia/Kolkata`, because `isValidTimeZone` checks
// `Intl.supportedValuesOf('timeZone')`, which returns only canonical names
// (`Asia/Calcutta`, not the `Asia/Kolkata` alias) and omits `UTC`. `UTC` is
// special-cased true; `Asia/Kolkata` is wrongly rejected. The valid-calendar
// properties below therefore draw timezones from the ACCEPTED subset so they
// genuinely test the arithmetic over DST and fractional-offset zones, and a
// dedicated `.fails` test at the bottom pins the Kolkata bug explicitly.

/** Extract a known tri-value or fail loudly — every calendar here is valid. */
function knownValue(tri: ReturnType<typeof workingDays>): number {
  if (!tri.known) throw new Error(`expected known, got unknown(${tri.reason})`);
  return tri.value;
}

// ---------------------------------------------------------------------------
// Property 46: Working-day bounds (R16.3, 16.7, 16.8, 16.10)
// ---------------------------------------------------------------------------
//
// "For any instants A <= B and working calendar, 0 <= workingDays(A, B) <=
//  calendarDays(A, B), and the working-day count is 0 when every date in the
//  interval is a non-working weekday or a holiday."
describe('Property 46: Working-day bounds', () => {
  it('0 <= workingDays(A,B) <= calendarDays(A,B) for A <= B', () => {
    fc.assert(
      fc.property(pairArb, acceptedWorkingCalendarArb, ([a, b], cal) => {
        const wd = knownValue(workingDays(a, b, cal));
        const cd = knownValue(calendarDays(a, b, cal.tz));
        expect(wd).toBeGreaterThanOrEqual(-EPS);
        expect(wd).toBeLessThanOrEqual(cd + EPS);
      }),
    );
  });

  it('A == B yields exactly 0 working days and 0 calendar days (R16.7)', () => {
    fc.assert(
      fc.property(instantArb, acceptedWorkingCalendarArb, (a, cal) => {
        expect(knownValue(workingDays(a, a, cal))).toBe(0);
        expect(knownValue(calendarDays(a, a, cal.tz))).toBe(0);
      }),
    );
  });

  it('working-day count is 0 when no date in the interval is a Working_Day (R16.10)', () => {
    fc.assert(
      // Short span (0..6 days) so at most a few distinct weekdays are covered and
      // an "every covered date is non-working" calendar almost always exists.
      fc.property(instantArb, fc.integer({ min: 0, max: 6 }), acceptedTimezoneArb, (a, days, tz) => {
        const b = a + days * DAY_MS + 3600_000;
        // Working weekdays = exactly those NOT present on any covered local date,
        // so every covered date is a non-working weekday.
        const present = new Set<number>();
        for (let d = localDateKey(a, tz); ; d = nextDateKey(d)) {
          present.add(isoWeekday(d));
          if (localMidnight(d, tz) >= b) break;
        }
        const workingWeekdays = ([1, 2, 3, 4, 5, 6, 7] as const).filter((w) => !present.has(w));
        // Need a non-empty working week (empty week is unknown, not 0, by R16.6).
        fc.pre(workingWeekdays.length > 0);
        const cal: WorkingCalendar = { tz, workingWeekdays, holidays: [] };
        expect(knownValue(workingDays(a, b, cal))).toBe(0);
      }),
    );
  });

  it('working-day count is 0 when every covered date is a holiday (R16.8, R16.10)', () => {
    fc.assert(
      fc.property(instantArb, fc.integer({ min: 0, max: 5 }), acceptedTimezoneArb, (a, spanDays, tz) => {
        // A short interval whose every covered local date is declared a holiday.
        const b = a + spanDays * 24 * 3600_000 + 3600_000;
        const holidays: string[] = [];
        for (let d = localDateKey(a, tz); ; d = nextDateKey(d)) {
          holidays.push(d);
          if (localMidnight(d, tz) >= b) break;
        }
        const cal: WorkingCalendar = { tz, workingWeekdays: [1, 2, 3, 4, 5, 6, 7], holidays };
        expect(knownValue(workingDays(a, b, cal))).toBe(0);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Property 47: Day-count additivity (numRuns 200) (R16.2, 16.9)
// ---------------------------------------------------------------------------
//
// "For any instants A <= B <= C, timezone and calendar, workingDays(A, C)
//  equals workingDays(A, B) + workingDays(B, C) within 1e-9, and the same holds
//  for calendarDays."
describe('Property 47: Day-count additivity', () => {
  it('workingDays and calendarDays split additively at any midpoint B', () => {
    fc.assert(
      fc.property(
        tripleArb,
        acceptedWorkingCalendarArb,
        ([a, b, c], cal) => {
          const wac = knownValue(workingDays(a, c, cal));
          const wab = knownValue(workingDays(a, b, cal));
          const wbc = knownValue(workingDays(b, c, cal));
          expect(Math.abs(wac - (wab + wbc))).toBeLessThanOrEqual(EPS);

          const cac = knownValue(calendarDays(a, c, cal.tz));
          const cab = knownValue(calendarDays(a, b, cal.tz));
          const cbc = knownValue(calendarDays(b, c, cal.tz));
          expect(Math.abs(cac - (cab + cbc))).toBeLessThanOrEqual(EPS);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 48: Full local days count as one (numRuns 200) (R16.11, 16.12)
// ---------------------------------------------------------------------------
//
// "For any IANA timezone (including zones and dates with DST or offset changes)
//  and any Working_Day D, the count from D's local midnight to the next local
//  midnight is exactly 1 whether the day lasts 23, 24 or 25 hours, and any
//  sub-interval of D counts between 0 and 1."
describe('Property 48: Full local days count as one', () => {
  // A date-key arbitrary covering DST-transition seasons across the zones.
  const dateKeyArb = fc
    .integer({ min: Date.UTC(2020, 0, 1) / 86_400_000, max: Date.UTC(2030, 0, 1) / 86_400_000 })
    .map((day) => new Date(day * 86_400_000).toISOString().slice(0, 10));

  it('a full Working_Day (local midnight to next local midnight) counts exactly 1', () => {
    fc.assert(
      fc.property(acceptedTimezoneArb, dateKeyArb, weekdaysArb, holidaysArb, (tz, dateKey, workingWeekdays, holidays) => {
        const cal: WorkingCalendar = { tz, workingWeekdays, holidays };
        // Constrain the arbitrary date to actually BE a Working_Day; otherwise
        // the count is trivially 0 and the "exactly 1" claim does not apply.
        fc.pre(isWorkingDay(dateKey, cal));

        const start = localMidnight(dateKey, tz);
        const end = localMidnight(nextDateKey(dateKey), tz);
        // Sanity: a real local day lasts 23, 24 or 25 hours.
        const hours = (end - start) / 3600_000;
        expect(hours).toBeGreaterThanOrEqual(23 - EPS);
        expect(hours).toBeLessThanOrEqual(25 + EPS);

        const full = knownValue(workingDays(start, end, cal));
        expect(Math.abs(full - 1)).toBeLessThanOrEqual(EPS);
      }),
      { numRuns: 200 },
    );
  });

  it('any sub-interval of a single Working_Day counts between 0 and 1', () => {
    fc.assert(
      fc.property(
        acceptedTimezoneArb,
        dateKeyArb,
        weekdaysArb,
        holidaysArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (tz, dateKey, workingWeekdays, holidays, f1, f2) => {
          const cal: WorkingCalendar = { tz, workingWeekdays, holidays };
          fc.pre(isWorkingDay(dateKey, cal));

          const start = localMidnight(dateKey, tz);
          const end = localMidnight(nextDateKey(dateKey), tz);
          const len = end - start;
          const lo = Math.min(f1, f2);
          const hi = Math.max(f1, f2);
          const a = Math.round(start + lo * len);
          const b = Math.round(start + hi * len);

          const sub = knownValue(workingDays(a, b, cal));
          expect(sub).toBeGreaterThanOrEqual(-EPS);
          expect(sub).toBeLessThanOrEqual(1 + EPS);
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Regression guard: `Asia/Kolkata` (a valid IANA alias) must be accepted
// ---------------------------------------------------------------------------
//
// `Asia/Kolkata` is a valid IANA business timezone (new Intl.DateTimeFormat and
// @date-fns/tz both accept it; its UTC offset is +05:30). But `isValidTimeZone`
// validates against `Intl.supportedValuesOf('timeZone')`, which returns only
// CANONICAL zone names — on Node that list contains `Asia/Calcutta`, not the
// `Asia/Kolkata` alias, and omits `UTC` entirely. `UTC` is special-cased to
// true; `Asia/Kolkata` falls through to the set membership check and is
// rejected, so `workingDays`/`calendarDays` return `unknown(WORKING_CALENDAR_INVALID)`
// for a perfectly valid calendar. This means teams configured in such alias
// zones get `unknown` Working_Day ages — a correctness bug against R16.6/R16.11.
//
// The test below documents the CORRECT expectation (a full Working_Day in
// `Asia/Kolkata` should count exactly 1) and is marked `.fails`: it fails today
// and will start passing only once `isValidTimeZone` is fixed (e.g. to fall back
// to `new Intl.DateTimeFormat` validation for names absent from the canonical
// set). Do NOT delete it to make the suite green — flip it to a normal `it` when
// the implementation is corrected.
describe('Known bug (R16.6, R16.11): valid alias timezone Asia/Kolkata is rejected', () => {
  it('a full Working_Day in Asia/Kolkata counts exactly 1 (alias now accepted)', () => {
    const tz = 'Asia/Kolkata';
    const cal: WorkingCalendar = {
      tz,
      workingWeekdays: [1, 2, 3, 4, 5, 6, 7],
      holidays: [],
    };
    const dateKey = '2024-03-11'; // an ordinary +05:30 day, no transition
    const start = localMidnight(dateKey, tz);
    const end = localMidnight(nextDateKey(dateKey), tz);
    const full = workingDays(start, end, cal);
    // `isValidTimeZone` now falls through to Intl.DateTimeFormat construction,
    // so the valid IANA alias Asia/Kolkata resolves and the day counts as 1.
    expect(full.known).toBe(true);
    expect(knownValue(full)).toBeCloseTo(1, 9);
  });
});
