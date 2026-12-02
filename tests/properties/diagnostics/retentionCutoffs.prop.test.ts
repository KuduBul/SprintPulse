// Feature: jira-evidence-engine, Property 91: Retention cutoffs
// **Validates: Requirements 30.1, 30.2, 30.8**
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeRetentionCutoffs,
  resolveRawRetentionDays,
  subtractCalendarMonths,
} from '@/lib/diagnostics/retentionWindow';

const MS_PER_DAY = 86_400_000;
const runStartArb = fc.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2100-12-31T23:59:59Z'), noInvalidDate: true });

function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

describe('Property 91: raw-payload window (R30.1, R30.8)', () => {
  it('uses a whole number from 30 to 90 as given', () => {
    fc.assert(
      fc.property(fc.integer({ min: 30, max: 90 }), (n) => {
        expect(resolveRawRetentionDays(String(n))).toEqual({ days: n, defaultApplied: false });
      }),
    );
  });

  it('uses 60 and records the default for any other value', () => {
    const invalid = fc.oneof(
      fc.constant(undefined),
      fc.constant(''),
      fc.integer({ min: -1000, max: 29 }).map(String),
      fc.integer({ min: 91, max: 100_000 }).map(String),
      fc.double({ min: 30, max: 90, noNaN: true }).filter((d) => !Number.isInteger(d)).map(String),
      fc.string().filter((s) => !/^\d{1,3}$/.test(s)),
      fc.integer({ min: 30, max: 90 }).map((n) => ` ${n}`),
      fc.integer({ min: 30, max: 90 }).map((n) => `${n}.0`),
      fc.integer({ min: 30, max: 90 }).map((n) => `+${n}`),
    );
    fc.assert(
      fc.property(invalid, (raw) => {
        expect(resolveRawRetentionDays(raw)).toEqual({ days: 60, defaultApplied: true });
      }),
    );
  });

  it('selects a payload iff it was fetched strictly more than the window before the run start', () => {
    fc.assert(
      fc.property(
        runStartArb,
        fc.integer({ min: 30, max: 90 }),
        fc.integer({ min: -200 * MS_PER_DAY, max: 0 }),
        (runStart, days, offsetMs) => {
          const { rawPayloadCutoff } = computeRetentionCutoffs(runStart, String(days));
          const fetchedAt = new Date(runStart.getTime() + offsetMs);
          const selected = fetchedAt.getTime() < rawPayloadCutoff.getTime();
          expect(selected).toBe(runStart.getTime() - fetchedAt.getTime() > days * MS_PER_DAY);
        },
      ),
    );
  });
});

describe('Property 91: snapshot cutoff of 13 calendar months (R30.2)', () => {
  it('lands 13 months earlier with the day clamped to the month length and the time kept', () => {
    fc.assert(
      fc.property(runStartArb, (runStart) => {
        const cutoff = subtractCalendarMonths(runStart, 13);
        const monthIndex = (d: Date) => d.getUTCFullYear() * 12 + d.getUTCMonth();
        expect(monthIndex(runStart) - monthIndex(cutoff)).toBe(13);
        expect(cutoff.getUTCDate()).toBe(
          Math.min(runStart.getUTCDate(), daysInMonth(cutoff.getUTCFullYear(), cutoff.getUTCMonth())),
        );
        expect(cutoff.getTime() % MS_PER_DAY).toBe(runStart.getTime() % MS_PER_DAY);
      }),
    );
  });

  it('is exact at month ends', () => {
    const cases: Array<[string, string]> = [
      ['2025-03-31T02:00:00.000Z', '2024-02-29T02:00:00.000Z'],
      ['2026-03-31T02:00:00.000Z', '2025-02-28T02:00:00.000Z'],
      ['2026-01-31T02:00:00.000Z', '2024-12-31T02:00:00.000Z'],
      ['2026-02-28T02:00:00.000Z', '2025-01-28T02:00:00.000Z'],
      ['2026-12-31T23:59:59.999Z', '2025-11-30T23:59:59.999Z'],
    ];
    for (const [run, expected] of cases) {
      expect(subtractCalendarMonths(new Date(run), 13).toISOString()).toBe(expected);
    }
  });

  it('keeps snapshots published at or after the cutoff and selects those before it', () => {
    fc.assert(
      fc.property(runStartArb, fc.integer({ min: -3 * 365 * MS_PER_DAY, max: 0 }), (runStart, offsetMs) => {
        const { snapshotCutoff } = computeRetentionCutoffs(runStart, undefined);
        const publishedAt = new Date(runStart.getTime() + offsetMs);
        const selected = publishedAt.getTime() < snapshotCutoff.getTime();
        // 13 calendar months before the run start, compared by calendar fields.
        const thirteenAgo = subtractCalendarMonths(runStart, 13).getTime();
        expect(selected).toBe(publishedAt.getTime() < thirteenAgo);
        // Anything published within 12 months of the run start is never selected.
        const twelveAgo = subtractCalendarMonths(runStart, 12).getTime();
        if (publishedAt.getTime() >= twelveAgo) expect(selected).toBe(false);
      }),
    );
  });
});

describe('Property 91: operational log cutoff (R30.3)', () => {
  it('is exactly 30 days before the run start', () => {
    fc.assert(
      fc.property(runStartArb, (runStart) => {
        expect(computeRetentionCutoffs(runStart, '60').opLogCutoff.getTime()).toBe(
          runStart.getTime() - 30 * MS_PER_DAY,
        );
      }),
    );
  });
});

describe('unlink grace period', () => {
  it('treats a board as removed only when unlinked more than 30 days before the run', () => {
    fc.assert(
      fc.property(runStartArb, fc.integer({ min: -200 * MS_PER_DAY, max: 0 }), (runStart, offsetMs) => {
        const { unlinkGraceCutoff } = computeRetentionCutoffs(runStart, '60');
        expect(unlinkGraceCutoff.getTime()).toBe(runStart.getTime() - 30 * MS_PER_DAY);
        const unlinkedAt = runStart.getTime() + offsetMs;
        const removed = unlinkedAt < unlinkGraceCutoff.getTime();
        expect(removed).toBe(-offsetMs > 30 * MS_PER_DAY);
      }),
    );
  });
});
