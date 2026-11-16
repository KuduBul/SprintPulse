/**
 * Retry backoff primitives (R12.1, R12.2, R12.3). Pure: no I/O, no clock,
 * no RNG of its own.
 *
 * The current time (`receivedAt`) and randomness (`rand`) are injected so the
 * functions are deterministic and environment-neutral. Must not import
 * `server-only`.
 */

/**
 * Full-jitter exponential backoff delay in milliseconds.
 *
 * Returns a value in `[0, cap]` where `cap = min(maxMs, baseMs * 2 ** attempt)`.
 * Deterministic given `rand` (expected to yield a value in `[0, 1)`).
 *
 * @param attempt - Retry attempt index (>= 0). Negative values are treated as 0.
 * @param baseMs - Base delay in milliseconds.
 * @param maxMs - Hard upper bound on the returned delay.
 * @param rand - Injected RNG returning a number in `[0, 1)`.
 * @returns Integer delay in `[0, maxMs]`, never negative.
 */
export function backoffDelay(
  attempt: number,
  baseMs: number,
  maxMs: number,
  rand: () => number,
): number {
  const safeAttempt = attempt > 0 ? Math.floor(attempt) : 0;
  const safeBase = baseMs > 0 ? baseMs : 0;
  const safeMax = maxMs > 0 ? maxMs : 0;

  // Clamp the exponent so `2 ** safeAttempt` never overflows past the point
  // where `safeBase * 2 ** exp` would exceed `safeMax` anyway.
  const maxExp =
    safeBase > 0 ? Math.ceil(Math.log2(safeMax / safeBase + 1)) : 0;
  const exp = Math.max(0, Math.min(safeAttempt, maxExp));

  const scaled = safeBase * 2 ** exp;
  const cap = Math.min(safeMax, Number.isFinite(scaled) ? scaled : safeMax);

  const delay = Math.floor(rand() * (cap + 1));
  if (delay < 0) return 0;
  return delay > safeMax ? safeMax : delay;
}

/**
 * Parse an HTTP `Retry-After` header value into a wait duration (R12.2).
 *
 * Supports both forms defined by RFC 7231:
 * - delay-seconds: a non-negative integer, returned as milliseconds.
 * - HTTP-date: an IMF-fixdate, returned as milliseconds relative to
 *   `receivedAt`. A date in the past yields `0`.
 *
 * @param headerValue - Raw header value, or null/undefined when absent.
 * @param receivedAt - The instant the response was received (injected "now").
 * @returns Milliseconds to wait (floored at 0), or `null` when missing/invalid.
 */
export function parseRetryAfter(
  headerValue: string | null | undefined,
  receivedAt: Date,
): number | null {
  if (headerValue == null) return null;
  const value = headerValue.trim();
  if (value === '') return null;

  // delay-seconds: a bare non-negative integer.
  if (/^\d+$/.test(value)) {
    return Number.parseInt(value, 10) * 1000;
  }

  // HTTP-date (IMF-fixdate), e.g. "Wed, 21 Oct 2015 07:28:00 GMT".
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;

  const diff = parsed - receivedAt.getTime();
  return diff > 0 ? diff : 0;
}
