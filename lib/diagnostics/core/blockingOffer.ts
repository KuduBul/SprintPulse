/**
 * Offer logic for `blockingRecordedSince` when an experiment moves to Running
 * (flow-experiment-support R15.7, FX13). Pure, so the dialog and its tests share
 * one rule.
 *
 * The date is offered, never applied automatically. It defaults to the start
 * date of the first experiment Iteration in the business timezone. The offer is
 * skipped when the configuration already has a date on or before that default.
 */
import { localDateKey } from '@/lib/diagnostics/core/workingDays';

/**
 * The earliest start among the given ISO instants, as a `YYYY-MM-DD` date in
 * `timezone`; `null` when none has a parseable start.
 */
export function defaultBlockingRecordedSince(
  startTimes: readonly (string | undefined)[],
  timezone: string,
): string | null {
  const starts = startTimes
    .map((s) => (s === undefined ? Number.NaN : Date.parse(s)))
    .filter((ms) => !Number.isNaN(ms));
  if (starts.length === 0) return null;
  return localDateKey(Math.min(...starts), timezone);
}

/**
 * True when the Facilitator should be offered `defaultDate`. False without a
 * default, or when `current` is already set on or before it (ISO dates compare
 * correctly as strings).
 */
export function shouldOfferBlockingRecordedSince(
  current: string | undefined,
  defaultDate: string | null,
): boolean {
  if (defaultDate === null) return false;
  if (current !== undefined && current <= defaultDate) return false;
  return true;
}
