import { createHash, timingSafeEqual } from 'node:crypto';

const BEARER_PREFIX = 'Bearer ';

/**
 * Constant-time check of a Vercel Cron `Authorization` header against CRON_SECRET.
 *
 * Exact match only: case-sensitive `Bearer` scheme, a single space, no trimming.
 * An unset or empty secret, a missing header, or an empty token never matches.
 * Both values are hashed to 32-byte SHA-256 digests before `timingSafeEqual`,
 * so lengths always match (no length leak) and the comparison never throws.
 * Never logs the header, token or secret.
 */
export function isAuthorizedCronRequest(header: string | null, secret: string | undefined): boolean {
  if (!secret) return false;
  if (!header || !header.startsWith(BEARER_PREFIX)) return false;
  const token = header.slice(BEARER_PREFIX.length);
  if (token.length === 0) return false;
  const a = createHash('sha256').update(token, 'utf8').digest();
  const b = createHash('sha256').update(secret, 'utf8').digest();
  return timingSafeEqual(a, b);
}
