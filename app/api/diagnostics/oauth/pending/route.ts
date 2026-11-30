import { NextResponse } from 'next/server';
import { z } from 'zod';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { formatZodError, validationError } from '@/lib/api/errors';
import { oauthService } from '@/lib/services/oauthService';
import { mapDiagnosticsError } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const pendingQuerySchema = z.object({ pendingId: z.uuid() });

/**
 * GET /api/diagnostics/oauth/pending?pendingId= — the sites a multi-site grant
 * can connect, for the picker page. Returns `[{ id, name, url }]` only (no
 * tokens). Missing, expired or foreign ids all return the generic 404.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (request: Request, context: { userId: string }) => {
    const parsed = pendingQuerySchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams.entries()),
    );
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      const sites = await oauthService.getPendingSites(context.userId, parsed.data.pendingId);
      return NextResponse.json(sites, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
