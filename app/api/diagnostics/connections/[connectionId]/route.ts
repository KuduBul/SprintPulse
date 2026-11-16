import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { connectionService } from '@/lib/services';
import {
  connectionIdParamSchema,
  revokeConnectionQuerySchema,
} from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** `context.params` after `withAuth` resolves the Next.js 15 params promise. */
type Ctx = { userId: string; params?: { connectionId: string } };

/**
 * GET /api/diagnostics/connections/[connectionId] — read one Connection.
 * Params: `{ connectionId: uuid }` (Zod). Service: `connectionService.get` →
 * `ConnectionDTO` (+ capability report, health). A missing OR cross-tenant id
 * throws `NotFoundError`, mapped to the identical `notFoundError()` (R32.6).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const connection = await connectionService.get(
        context.userId,
        parsedParams.data.connectionId,
      );
      return NextResponse.json(connection);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);

/**
 * DELETE /api/diagnostics/connections/[connectionId] — revoke a Connection.
 * Query: `?remove=true|false` (Zod). Service: `connectionService.revoke` deletes
 * credentials, cancels non-terminal jobs and keeps snapshots. Returns 204.
 *
 * DELETE has no body, so no content-type guard applies; the query is validated
 * before the service call.
 */
export const DELETE = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = connectionIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const query = Object.fromEntries(new URL(request.url).searchParams);
    const parsedQuery = revokeConnectionQuerySchema.safeParse(query);
    if (!parsedQuery.success) return validationError(formatZodError(parsedQuery.error));

    try {
      await connectionService.revoke(context.userId, parsedParams.data.connectionId);
      return new NextResponse(null, { status: 204 });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
