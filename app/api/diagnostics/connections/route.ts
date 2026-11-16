import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { connectionService } from '@/lib/services';
import { createConnectionSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/diagnostics/connections — list the Facilitator's Connections.
 * Service: `connectionService.list(userId)` → `ConnectionDTO[]` (no credentials).
 *
 * Composition `withDiagnosticsFlag(withAuth(...))`: the flag guard runs OUTSIDE
 * auth, so a flag-off request returns `notFoundError()` before any auth, Zod or
 * DB access (R1.2).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: { userId: string }) => {
    try {
      const connections = await connectionService.list(context.userId);
      return NextResponse.json(connections);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);

/**
 * POST /api/diagnostics/connections — create an API-token Connection.
 * Body: `{ authType: 'api_token' }` (Zod). Service:
 * `connectionService.createApiTokenConnection(userId)` → `ConnectionDTO` 201.
 *
 * Order: content-type → JSON parse → Zod → service. The DTO never carries
 * credentials. API_TOKEN_MODE_DISABLED / CONFIG_ERROR / CREDENTIALS_REJECTED are
 * mapped by `mapDiagnosticsError`.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: { userId: string }) => {
    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = createConnectionSchema.safeParse(body.value);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      // `authType` is validated to be exactly `'api_token'`; the service reads
      // the API-token env at request time and persists nothing on failure.
      const connection = await connectionService.createApiTokenConnection(context.userId);
      return NextResponse.json(connection, { status: 201 });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
