import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { comparisonService } from '@/lib/services';
import { resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/experiments/[id]/coverage — instrumentation coverage per
 * experiment Iteration, informational targets and baseline availability (R18).
 */
export const GET = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (_request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      try {
        return NextResponse.json(await comparisonService.coverage(context.userId, parsedParams.data.id));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
