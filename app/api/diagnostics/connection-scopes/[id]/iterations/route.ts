import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { discoveryService } from '@/lib/services';
import { connectionScopeIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/connection-scopes/[id]/iterations — list every Iteration
 * for a Connection_Scope. Params: `{ id: uuid }` (Zod). Service:
 * `discoveryService.listIterations` → `IterationSummary[]`, ordered by start
 * time descending with no partial list on page failure (R7.11).
 *
 * CONNECTION_NOT_READY → 409; DISCOVERY_FAILED → 502; a missing/cross-tenant
 * Connection_Scope is the identical 404 (R32.6).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const iterations = await discoveryService.listIterations(
        context.userId,
        parsedParams.data.id,
      );
      return NextResponse.json(iterations);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
