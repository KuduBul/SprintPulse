import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { comparisonService } from '@/lib/services';
import { comparisonQuerySchema, resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/experiments/[id]/comparison[?includeInProgress=true]
 * — per-Iteration Measures for the baseline and experiment periods, with
 * period summaries and differences in words (R17). Reads published Snapshots
 * only; no Work_Item rows and no source request.
 */
export const GET = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const parsedQuery = comparisonQuerySchema.safeParse(
        Object.fromEntries(new URL(request.url).searchParams),
      );
      if (!parsedQuery.success) return validationError(formatZodError(parsedQuery.error));
      try {
        return NextResponse.json(
          await comparisonService.get(context.userId, parsedParams.data.id, {
            includeInProgress: parsedQuery.data.includeInProgress,
          }),
        );
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
