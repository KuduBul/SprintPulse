/**
 * Fractional calendar-day and Working_Day counting in an IANA business
 * timezone (R16.2, R16.3, R16.6–R16.12).
 *
 * Pure: no I/O, no clock reads. Date boundaries are local midnights in the
 * business timezone, built with `TZDate` from `@date-fns/tz`, so a date that
 * lasts 23, 24 or 25 hours still contributes exactly 1 when fully covered.
 * An invalid timezone or an empty working week yields `unknown`; there is
 * never a UTC or default-week fallback.
 */
import { TZDate } from '@date-fns/tz';
import { known, unknown } from './types';
import type { IsoWeekday, TeamConfiguration, Tri } from './types';

export interface WorkingCalendar {
  /** IANA timezone. */
  tz: string;
  workingWeekdays: readonly IsoWeekday[];
  /** YYYY-MM-DD local dates. */
  holidays: readonly string[];
}

export interface DayFraction {
  /** YYYY-MM-DD local date in the business timezone. */
  date: string;
  /** Covered share of that date's actual length, 0..1. */
  fraction: number;
}

export function workingCalendarFrom(
  config: Pick<TeamConfiguration, 'timezone' | 'workingWeekdays' | 'holidays'>,
): WorkingCalendar {
  return { tz: config.timezone, workingWeekdays: config.workingWeekdays, holidays: config.holidays };
}

// ---------------------------------------------------------------------------
// Timezone validity
// ---------------------------------------------------------------------------

let supportedZones: Set<string> | null | undefined;

function getSupportedZones(): Set<string> | null {
  if (supportedZones === undefined) {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    try {
      supportedZones = typeof intl.supportedValuesOf === 'function'
        ? new Set(intl.supportedValuesOf('timeZone'))
        : null;
    } catch {
      supportedZones = null;
    }
  }
  return supportedZones;
}

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0) return false;
  if (tz === 'UTC') return true;
  // Fast path: the canonical supported-zones set, when available.
  const zones = getSupportedZones();
  if (zones && zones.has(tz)) return true;
  // Authoritative check: `Intl.supportedValuesOf('timeZone')` returns only
  // CANONICAL zone names (e.g. `Asia/Calcutta`), so valid IANA aliases
  // (`Asia/Kolkata`) and `UTC` are absent from the set. Constructing a
  // formatter accepts any zone the runtime can resolve, including aliases, so
  // a set miss must fall through to construction rather than reject (R16.6).
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Pure calendar arithmetic on YYYY-MM-DD keys
// ---------------------------------------------------------------------------

const pad = (n: number, w: number): string => String(n).padStart(w, '0');
const toKey = (y: number, m: number, d: number): string => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;

function parseKey(key: string): [number, number, number] {
  const [y, m, d] = key.split('-').map(Number);
  return [y, m, d];
}

const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const daysInMonth = (y: number, m: number): number => (m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m - 1]);

export function nextDateKey(key: string): string {
  const [y, m, d] = parseKey(key);
  if (d < daysInMonth(y, m)) return toKey(y, m, d + 1);
  if (m < 12) return toKey(y, m + 1, 1);
  return toKey(y + 1, 1, 1);
}

export function previousDateKey(key: string): string {
  const [y, m, d] = parseKey(key);
  if (d > 1) return toKey(y, m, d - 1);
  if (m > 1) return toKey(y, m - 1, daysInMonth(y, m - 1));
  return toKey(y - 1, 12, 31);
}
/** ISO weekday (Mon = 1 … Sun = 7) of a date key. 1970-01-01 was a Thursday. */
export function isoWeekday(key: string): IsoWeekday {
  const [y, m, d] = parseKey(key);
  const days = Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
  return ((((days + 3) % 7) + 7) % 7 + 1) as IsoWeekday;
}

// ---------------------------------------------------------------------------
// Business-timezone boundaries
// ---------------------------------------------------------------------------

export function localDateKey(utcMs: number, tz: string): string {
  const t = new TZDate(utcMs, tz);
  return toKey(t.getFullYear(), t.getMonth() + 1, t.getDate());
}

/** First valid instant of the local date (resolves forward if midnight is skipped). */
export function localMidnight(key: string, tz: string): number {
  const [y, m, d] = parseKey(key);
  return new TZDate(y, m - 1, d, 0, 0, 0, 0, tz).getTime();
}

/** Kahan summation, so additivity holds within 1e-9 (R16.9). */
function sum(values: number[]): number {
  let total = 0;
  let c = 0;
  for (const v of values) {
    const y = v - c;
    const t = total + y;
    c = t - total - y;
    total = t;
  }
  return total;
}

function checkRange(aMs: number, bMs: number): void {
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs) || aMs > bMs) {
    throw new RangeError('workingDays: expected finite instants with a <= b');
  }
}

/** Per-local-date covered fractions of [aMs, bMs]. Requires aMs <= bMs. */
export function dayFractions(aMs: number, bMs: number, tz: string): Tri<DayFraction[]> {
  if (!isValidTimeZone(tz)) return unknown('WORKING_CALENDAR_INVALID');
  checkRange(aMs, bMs);
  const out: DayFraction[] = [];
  if (aMs === bMs) return known(out); // R16.7
  for (let d = localDateKey(aMs, tz); ; d = nextDateKey(d)) {
    const start = localMidnight(d, tz);
    const end = localMidnight(nextDateKey(d), tz);
    if (start >= bMs && out.length > 0) break;
    if (end > start) {
      const overlap = Math.max(0, Math.min(bMs, end) - Math.max(aMs, start));
      out.push({ date: d, fraction: overlap / (end - start) });
    }
    if (end >= bMs) break;
  }
  return known(out);
}

export function calendarDays(aMs: number, bMs: number, tz: string): Tri<number> {
  const fr = dayFractions(aMs, bMs, tz);
  if (!fr.known) return fr;
  return known(sum(fr.value.map((f) => f.fraction)));
}

export function isWorkingDay(dateKey: string, cal: WorkingCalendar): boolean {
  return cal.workingWeekdays.includes(isoWeekday(dateKey)) && !cal.holidays.includes(dateKey);
}

export function workingDays(aMs: number, bMs: number, cal: WorkingCalendar): Tri<number> {
  if (cal.workingWeekdays.length === 0) return unknown('WORKING_CALENDAR_INVALID'); // R16.6
  const fr = dayFractions(aMs, bMs, cal.tz);
  if (!fr.known) return fr;
  const holidays = new Set(cal.holidays);
  const weekdays = new Set<number>(cal.workingWeekdays);
  return known(
    sum(fr.value.filter((f) => weekdays.has(isoWeekday(f.date)) && !holidays.has(f.date)).map((f) => f.fraction)),
  );
}

/** Longest run of non-working days searched before giving up (a year plus slack). */
const MAX_DAY_SEARCH = 800;
/**
 * The working day `back` working days before the last working day on or before
 * `dateKey` (`back` = 0 gives that last working day itself). `null` when the
 * calendar has no working day within the search window.
 */
export function workingDayOnOrBefore(dateKey: string, back: number, cal: WorkingCalendar): string | null {
  let remaining = back;
  let day = dateKey;
  for (let i = 0; i < MAX_DAY_SEARCH + back * 8; i += 1) {
    if (isWorkingDay(day, cal)) {
      if (remaining === 0) return day;
      remaining -= 1;
    }
    day = previousDateKey(day);
  }
  return null;
}
/**
 * The working day `forward` working days after the first working day strictly
 * after `dateKey` (`forward` = 0 gives that first working day). `null` when the
 * calendar has no working day within the search window.
 */
export function workingDayAfter(dateKey: string, forward: number, cal: WorkingCalendar): string | null {
  let remaining = forward;
  let day = nextDateKey(dateKey);
  for (let i = 0; i < MAX_DAY_SEARCH + forward * 8; i += 1) {
    if (isWorkingDay(day, cal)) {
      if (remaining === 0) return day;
      remaining -= 1;
    }
    day = nextDateKey(day);
  }
  return null;
}
/** Local wall-clock `HH:MM` on a date key as a UTC instant; a skipped time resolves forward. */
export function localTimeOnDate(dateKey: string, hour: number, minute: number, tz: string): number {
  const [y, m, d] = parseKey(dateKey);
  return new TZDate(y, m - 1, d, hour, minute, 0, 0, tz).getTime();
}
