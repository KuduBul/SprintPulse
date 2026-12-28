import { NextResponse } from 'next/server';

/**
 * Route handler type for Next.js App Router.
 */
type RouteHandler = (request: Request, context?: any) => Promise<Response>;

/**
 * Configuration for the sliding window rate limiter.
 */
export interface RateLimitConfig {
  /** Time window in milliseconds (default: 60_000 = 1 minute) */
  windowMs: number;
  /** Maximum requests allowed within the window (default: 60) */
  maxRequests: number;
}

const DEFAULT_CONFIG: RateLimitConfig = {
  windowMs: 60_000,
  maxRequests: 60,
};

/**
 * In-memory store of request timestamps keyed by IP address.
 * Each IP maps to an array of timestamps (ms) representing recent requests.
 */
// NOTE: this store lives in one server instance. On Vercel each instance counts on its
// own, so it slows abuse but is not an exact global limit. A Vercel Firewall rate-limit
// rule on /api/teams/validate-pin gives a shared, exact limit (see docs/ENVIRONMENTS.md).
const requestStore = new Map<string, number[]>();

/** Above this many tracked clients, idle ones are dropped so the store cannot grow without bound. */
const MAX_TRACKED_CLIENTS = 10_000;

function sweepIdleClients(windowStart: number): void {
  if (requestStore.size < MAX_TRACKED_CLIENTS) return;
  for (const [key, stamps] of requestStore) {
    if (stamps.length === 0 || stamps[stamps.length - 1] <= windowStart) requestStore.delete(key);
  }
}

/**
 * Extracts the client IP address from request headers.
 * Checks x-forwarded-for, x-real-ip, and falls back to 'unknown'.
 */
function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    // x-forwarded-for can contain multiple IPs; take the first one
    return forwarded.split(',')[0].trim();
  }

  const realIp = request.headers.get('x-real-ip');
  if (realIp) {
    return realIp.trim();
  }

  return 'unknown';
}

/**
 * Higher-order function that wraps a route handler with sliding window rate limiting.
 *
 * Uses an in-memory store keyed by client IP. On each request, timestamps older
 * than the window are pruned, and if the remaining count exceeds maxRequests,
 * a 429 response is returned.
 *
 * @param handler - The route handler to protect
 * @param config - Optional rate limit configuration
 * @returns A wrapped route handler that enforces rate limiting
 */
export function withRateLimit(
  handler: RouteHandler,
  config?: Partial<RateLimitConfig>
): RouteHandler {
  const { windowMs, maxRequests } = { ...DEFAULT_CONFIG, ...config };

  return async (request: Request, context?: any): Promise<Response> => {
    const ip = getClientIp(request);
    const now = Date.now();
    const windowStart = now - windowMs;
    sweepIdleClients(windowStart);

    // Get existing timestamps for this IP, or initialize empty array
    const timestamps = requestStore.get(ip) || [];

    // Remove timestamps outside the current window (sliding window)
    const recentTimestamps = timestamps.filter((ts) => ts > windowStart);

    // Check if rate limit is exceeded
    if (recentTimestamps.length >= maxRequests) {
      requestStore.set(ip, recentTimestamps);
      return NextResponse.json(
        {
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests, please try again later',
          },
        },
        { status: 429 }
      );
    }

    // Add current request timestamp and update store
    recentTimestamps.push(now);
    requestStore.set(ip, recentTimestamps);

    // Next.js 15 makes route `params` a Promise. Resolve it here so wrapped
    // handlers can continue to read `context.params` synchronously.
    const resolvedContext = context?.params
      ? { ...context, params: await context.params }
      : context;

    return handler(request, resolvedContext);
  };
}

/**
 * Clears the in-memory rate limit store.
 * Exposed for testing purposes.
 */
export function clearRateLimitStore(): void {
  requestStore.clear();
}
