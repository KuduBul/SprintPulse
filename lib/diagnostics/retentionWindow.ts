/**
 * Pure retention cutoffs for Delivery Diagnostics (R30.1, R30.2, R30.3, R30.8).
 *
 * No I/O, no clock reads, no imports: every value is derived from the run start
 * time passed in, so the cutoffs are testable (Property 91) and the same inside
 * one run.
 */

export const RAW_RETENTION_MIN_DAYS = 30;
export const RAW_RETENTION_MAX_DAYS = 90;
export const RAW_RETENTION_DEFAULT_DAYS = 60;
/** Evidence_Snapshots are kept for 13 calendar months after publication (R30.2). */
export const SNAPSHOT_RETENTION_MONTHS = 13;
/** Operational log records are kept for 30 days (R30.3). */
export const OP_LOG_RETENTION_DAYS = 30;

const MS_PER_DAY = 86_400_000;

export interface RawRetentionWindow {
  days: number;
  /** True when the configured value was missing or invalid and 60 was used (R30.8). */
  defaultApplied: boolean;
}

/**
 * Resolves the raw-payload window. Accepts only a string of ASCII digits that is
 * a whole number from 30 to 90 (no sign, decimal point, exponent or spaces);
 * anything else, including a missing value, yields 60 with `defaultApplied`.
 */
export function resolveRawRetentionDays(raw: string | undefined | null): RawRetentionWindow {
  if (typeof raw === 'string' && /^\d{1,3}$/.test(raw)) {
    const n = Number(raw);
    if (n >= RAW_RETENTION_MIN_DAYS && n <= RAW_RETENTION_MAX_DAYS) {
      return { days: n, defaultApplied: false };
    }
  }
  return { days: RAW_RETENTION_DEFAULT_DAYS, defaultApplied: true };
}

/** `runStart` minus whole days, in exact 24-hour steps (UTC). */
export function subtractDays(runStart: Date, days: number): Date {
  return new Date(runStart.getTime() - days * MS_PER_DAY);
}

/**
 * `runStart` minus whole calendar months in UTC. When the target month is
 * shorter, the day clamps to its last day (31 March minus 13 months is 28 or 29
 * February), so month ends are exact. Time of day is kept.
 */
export function subtractCalendarMonths(runStart: Date, months: number): Date {
  const target = new Date(
    Date.UTC(
      runStart.getUTCFullYear(),
      runStart.getUTCMonth() - months,
      1,
      runStart.getUTCHours(),
      runStart.getUTCMinutes(),
      runStart.getUTCSeconds(),
      runStart.getUTCMilliseconds(),
    ),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(runStart.getUTCDate(), lastDay));
  return target;
}

export interface RetentionCutoffs {
  /** Raw payloads fetched strictly before this are purged (terminal jobs only). */
  rawPayloadCutoff: Date;
  rawRetentionDays: number;
  defaultApplied: boolean;
  /** Snapshots published strictly before this are purged. */
  snapshotCutoff: Date;
  /** Operational logs created strictly before this are purged. */
  opLogCutoff: Date;
  /**
   * A Connection_Scope unlinked (soft-deleted) strictly before this is treated
   * as permanently removed; its experiment and backfill rows are purged. A more
   * recent unlink is still within the grace period and can be undone.
   */
  unlinkGraceCutoff: Date;
}

/** Days an unlinked board's experiment data is kept so an unlink can be undone. */
export const UNLINK_GRACE_DAYS = 30;

export function computeRetentionCutoffs(
  runStart: Date,
  rawRetentionConfig: string | undefined | null,
): RetentionCutoffs {
  const window = resolveRawRetentionDays(rawRetentionConfig);
  return {
    rawPayloadCutoff: subtractDays(runStart, window.days),
    rawRetentionDays: window.days,
    defaultApplied: window.defaultApplied,
    snapshotCutoff: subtractCalendarMonths(runStart, SNAPSHOT_RETENTION_MONTHS),
    opLogCutoff: subtractDays(runStart, OP_LOG_RETENTION_DAYS),
    unlinkGraceCutoff: subtractDays(runStart, UNLINK_GRACE_DAYS),
  };
}
