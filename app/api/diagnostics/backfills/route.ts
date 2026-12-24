import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { backfillService } from '@/lib/services';
import { backfillRequestSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string };

/**
 * POST /api/diagnostics/backfills — start a Backfill_Run. Body:
 * `{ connectionScopeId, iterationIds: 1..12 }`. Every Iteration must be closed
 * (400 naming it), the Connection must be healthy (409 CONNECTION_NOT_READY) and
 * the board may have only one active run (409 with the existing run's ID).
 * Returns the run, 201. No source job starts until the browser calls `step`.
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
        const run = await backfillService.start(
          context.userId,
          parsed.data.connectionScopeId,
          parsed.data.iterationIds,
          { repull: parsed.data.repull === true },
        );
        return NextResponse.json(run, { status: 201 });
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
