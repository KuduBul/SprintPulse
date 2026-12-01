/**
 * Tests for the `blockingRecordedSince` offer rules (flow-experiment-support
 * task 14.7; R15.7). Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import {
  defaultBlockingRecordedSince,
  shouldOfferBlockingRecordedSince,
} from '@/lib/diagnostics/core/blockingOffer';

describe('defaultBlockingRecordedSince', () => {
  it('uses the earliest experiment start as a date in the business timezone', () => {
    expect(
      defaultBlockingRecordedSince(['2030-03-12T08:00:00.000Z', '2030-03-05T08:00:00.000Z'], 'UTC'),
    ).toBe('2030-03-05');
  });

  it('reads the start in the business timezone, not UTC', () => {
    // 23:30 UTC on the 4th is already the 5th in Auckland (UTC+13 in March).
    expect(defaultBlockingRecordedSince(['2030-03-04T23:30:00.000Z'], 'Pacific/Auckland')).toBe('2030-03-05');
    expect(defaultBlockingRecordedSince(['2030-03-04T23:30:00.000Z'], 'UTC')).toBe('2030-03-04');
  });

  it('ignores missing starts and returns null when none is usable', () => {
    expect(defaultBlockingRecordedSince([undefined, '2030-03-05T00:00:00.000Z'], 'UTC')).toBe('2030-03-05');
    expect(defaultBlockingRecordedSince([undefined], 'UTC')).toBeNull();
    expect(defaultBlockingRecordedSince([], 'UTC')).toBeNull();
  });
});

describe('shouldOfferBlockingRecordedSince', () => {
  it('offers when nothing is set', () => {
    expect(shouldOfferBlockingRecordedSince(undefined, '2030-03-05')).toBe(true);
  });

  it('is skipped when the date is already on or before the default', () => {
    expect(shouldOfferBlockingRecordedSince('2030-03-05', '2030-03-05')).toBe(false);
    expect(shouldOfferBlockingRecordedSince('2030-01-01', '2030-03-05')).toBe(false);
  });

  it('offers again when the saved date is later than the default', () => {
    expect(shouldOfferBlockingRecordedSince('2030-04-01', '2030-03-05')).toBe(true);
  });

  it('never offers without a default date', () => {
    expect(shouldOfferBlockingRecordedSince(undefined, null)).toBe(false);
  });
});
