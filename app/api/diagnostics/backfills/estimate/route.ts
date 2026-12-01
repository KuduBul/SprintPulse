import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { backfillService } from '@/lib/services';
import { backfillRequestSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string };

/**
 * POST /api/diagnostics/backfills/estimate — expected source requests for a
 * backfill, from the recorded request counts of earlier jobs on the board, or
 * `"unknown"` when there are none (R16.4). Makes no source request and writes
 * nothing.
 */
export const POST = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const parsed = backfillRequestSchema.safeParse(body.value);
      if (!parsed.success) return validationError(formatZodError(parsed.error));
      try {
        return NextResponse.json(
          await backfillService.estimate(
            context.userId,
            parsed.data.connectionScopeId,
            parsed.data.iterationIds,
          ),
        );
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
