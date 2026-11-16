import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { configurationService } from '@/lib/services';
import {
  configurationQuerySchema,
  connectionScopeIdParamSchema,
  saveConfigurationSchema,
} from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/connection-scopes/[id]/configuration?version — read the
 * current Team_Configuration, or a specific version when `?version` is given.
 * Params `{ id: uuid }` and the query are validated by Zod. Service:
 * `configurationService.getVersion` (when `version` given) or `.current`
 * → `TeamConfigurationDTO`.
 *
 * A missing/cross-tenant Connection_Scope, or an absent version, is the
 * identical 404 (R6.12, R32.6).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const query = Object.fromEntries(new URL(request.url).searchParams);
    const parsedQuery = configurationQuerySchema.safeParse(query);
    if (!parsedQuery.success) return validationError(formatZodError(parsedQuery.error));

    try {
      const dto =
        parsedQuery.data.version === undefined
          ? await configurationService.current(context.userId, parsedParams.data.id)
          : await configurationService.getVersion(
              context.userId,
              parsedParams.data.id,
              parsedQuery.data.version,
            );
      return NextResponse.json(dto);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);

/**
 * POST /api/diagnostics/connection-scopes/[id]/configuration — save a new
 * Team_Configuration version. Body: `{ baseVersion: int ≥ 0, config }` (Zod;
 * the `config` schema runs the R6.5 conflicting-set and R23.8 fraction
 * super-refines, naming any offending field). Service:
 * `configurationService.save` → `TeamConfigurationDTO` 201.
 *
 * Order: content-type → JSON parse → Zod → service. A stale `baseVersion` throws
 * `ConfigConflictError`, mapped to 409 CONFIG_CONFLICT with `currentVersion`
 * (R6.11). A missing/cross-tenant Connection_Scope is the identical 404.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = saveConfigurationSchema.safeParse(body.value);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      const dto = await configurationService.save(
        context.userId,
        parsedParams.data.id,
        parsed.data.baseVersion,
        parsed.data.config,
      );
      return NextResponse.json(dto, { status: 201 });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
