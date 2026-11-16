/**
 * Shared fast-check arbitraries for the diagnostics property tests.
 */
import fc from 'fast-check';
import type { IsoWeekday } from '@/lib/diagnostics/core/types';
import type { WorkingCalendar } from '@/lib/diagnostics/core/workingDays';

/** Business timezones, including DST and fractional-offset zones (design, Testing strategy). */
export const TIMEZONES = [
  'UTC',
  'Europe/London',
  'America/New_York',
  'Australia/Lord_Howe',
  'Africa/Johannesburg',
  'Asia/Kolkata',
  'Pacific/Chatham',
] as const;

export const timezoneArb = fc.constantFrom(...TIMEZONES);

/** UTC epoch milliseconds between 2020-01-01 and 2030-01-01. */
export const instantArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) });

export const weekdaysArb: fc.Arbitrary<IsoWeekday[]> = fc
  .subarray<IsoWeekday>([1, 2, 3, 4, 5, 6, 7], { minLength: 1 })
  .map((w) => [...w].sort((a, b) => a - b));

const dateKeyArb = fc
  .integer({ min: Date.UTC(2020, 0, 1) / 86_400_000, max: Date.UTC(2030, 0, 1) / 86_400_000 })
  .map((day) => new Date(day * 86_400_000).toISOString().slice(0, 10));

export const holidaysArb = fc.uniqueArray(dateKeyArb, { maxLength: 20 });

export const workingCalendarArb: fc.Arbitrary<WorkingCalendar> = fc.record({
  tz: timezoneArb,
  workingWeekdays: weekdaysArb,
  holidays: holidaysArb,
});
