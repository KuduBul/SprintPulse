import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { configurationService } from '@/lib/services';
import { connectionScopeIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * DELETE /api/diagnostics/connection-scopes/[id] — soft-delete a link.
 * Params: `{ id: uuid }` (Zod). Service: `configurationService.unlinkScope`
 * (soft delete, keeps configuration versions and snapshots). Returns 204.
 *
 * No body, so no content-type guard. A missing/cross-tenant id is the identical
 * 404 (R32.6).
 */
export const DELETE = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      await configurationService.unlinkScope(context.userId, parsedParams.data.id);
      return new NextResponse(null, { status: 204 });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
