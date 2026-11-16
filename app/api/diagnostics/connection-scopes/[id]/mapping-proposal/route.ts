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
 * GET /api/diagnostics/connection-scopes/[id]/mapping-proposal — compute the
 * default status-category mapping proposal. Params: `{ id: uuid }` (Zod).
 * Service: `discoveryService.proposeMapping` → `MappingProposal`.
 *
 * The proposal is NOT persisted (R6.7): the Facilitator accepts or edits it and
 * saves it as version 1 through the configuration route. CONNECTION_NOT_READY →
 * 409; DISCOVERY_FAILED → 502; a missing/cross-tenant Connection_Scope is 404.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const proposal = await discoveryService.proposeMapping(
        context.userId,
        parsedParams.data.id,
      );
      return NextResponse.json(proposal);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
