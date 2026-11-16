import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { connectionService } from '@/lib/services';
import { connectionIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { connectionId: string } };

/**
 * POST /api/diagnostics/connections/[connectionId]/health — run a health check.
 * Params: `{ connectionId: uuid }` (Zod). Service: `connectionService.healthCheck`
 * → `HealthDTO`, storing the capability report and flipping the row to
 * `reauthorization_required` on rejection.
 *
 * This POST carries no request body (the action is parameter-only), so no
 * content-type guard applies. REAUTHORIZATION_REQUIRED (unreadable credentials,
 * R3.6) maps to 409 via `mapDiagnosticsError`; a missing/cross-tenant id is 404.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const health = await connectionService.healthCheck(
        context.userId,
        parsedParams.data.connectionId,
      );
      return NextResponse.json(health);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
