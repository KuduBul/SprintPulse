import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { retentionService } from '@/lib/services';
import { internalError, unauthorizedError } from '@/lib/api/errors';
import { isAuthorizedCronRequest } from '@/lib/system/cronAuth';
import { runCronSteps } from '@/lib/system/cronSteps';

// Force dynamic rendering — the cron GET hits the database and must never be cached.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/system/purge — Daily Vercel Cron entry point.
 * Authorized by `Authorization: Bearer <CRON_SECRET>` (not by a user session).
 * Never logs or returns the header, token or secret.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('cron purge: CRON_SECRET is not configured');
    return internalError();
  }
  if (!isAuthorizedCronRequest(request.headers.get('authorization'), secret)) {
    return unauthorizedError('Unauthorized');
  }
  try {
    const { purge, steps } = await runCronSteps(() => retentionService.purge());
    return NextResponse.json(steps.length > 0 ? { ...purge, steps } : purge);
  } catch {
    console.error('cron purge: purge step failed');
    return internalError();
  }
}

/**
 * POST /api/system/purge — Purge old data (auth required).
 * Purges old responses, audit logs, and soft-deleted polls based on retention thresholds.
 */
export const POST = withAuth(async () => {
  try {
    const result = await retentionService.purge();
    return NextResponse.json(result);
  } catch (error) {
    return internalError();
  }
});
