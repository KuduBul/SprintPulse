import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { discoveryService } from '@/lib/services';
import { connectionIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';
import { fillMissingScopeNames } from '@/lib/services/scopeNames';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { connectionId: string } };

/**
 * GET /api/diagnostics/connections/[connectionId]/scopes — list the Scopes a
 * Connection can see. Params: `{ connectionId: uuid }` (Zod). Service:
 * `discoveryService.listScopes` → `ScopeSummary[]`, sorted by name (healthy
 * connections only).
 *
 * CONNECTION_NOT_READY (last health check not healthy, R7.9) → 409;
 * DISCOVERY_FAILED (a source page failed after retries, R7.11) → 502; a
 * missing/cross-tenant Connection is the identical 404 (R32.6).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const scopes = await discoveryService.listScopes(
        context.userId,
        parsedParams.data.connectionId,
      );
      await fillMissingScopeNames(context.userId, parsedParams.data.connectionId, scopes);
      return NextResponse.json(scopes);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
