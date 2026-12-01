import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { backfillService } from '@/lib/services';
import { resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * POST /api/diagnostics/backfills/[id]/cancel — stop starting new jobs and
 * cancel the open job (R16.5). Audited as DIAG_BACKFILL_CANCELLED. Cancelling a
 * finished run changes nothing.
 */
export const POST = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      try {
        return NextResponse.json(await backfillService.cancel(context.userId, parsedParams.data.id));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
