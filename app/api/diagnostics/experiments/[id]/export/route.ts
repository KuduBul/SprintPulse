import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { exportService } from '@/lib/services';
import { exportQuerySchema, resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/experiments/[id]/export?format=csv|json — owner-only
 * export of the comparison data (R19). A foreign experiment is the generic 404
 * and writes nothing; a successful export records DIAG_EXPERIMENT_EXPORTED.
 * Unknown values are empty with a reason column, never 0.
 */
export const GET = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const parsedQuery = exportQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
      if (!parsedQuery.success) return validationError(formatZodError(parsedQuery.error));
      try {
        const result = await exportService.export(context.userId, parsedParams.data.id, parsedQuery.data.format);
        return new NextResponse(result.body, {
          status: 200,
          headers: {
            'Content-Type': result.contentType,
            'Content-Disposition': `attachment; filename="${result.filename}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
