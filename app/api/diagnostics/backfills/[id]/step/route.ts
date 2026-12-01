import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { backfillService } from '@/lib/services';
import { resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Same bound as the job step route: one step stays inside the function limit. */
export const maxDuration = 60;

type Ctx = { userId: string; params?: { id: string } };

/**
 * POST /api/diagnostics/backfills/[id]/step — advance a run by at most one job
 * step. No body. The service starts the next Iteration's refresh or drives the
 * open job through the existing runner, so rate-limit waits and leases behave as
 * they do for a single refresh. Safe to repeat after any interruption (R16.3).
 */
export const POST = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      try {
        return NextResponse.json(await backfillService.step(context.userId, parsedParams.data.id));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
