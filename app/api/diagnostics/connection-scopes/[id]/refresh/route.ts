import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { discoveryService, snapshotService } from '@/lib/services';
import { connectionScopeIdParamSchema, refreshSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * POST /api/diagnostics/connection-scopes/[id]/refresh — request an evidence
 * refresh for one Iteration of a Connection_Scope. Params `{ id: uuid }` and the
 * body `{ iterationId, asOf?, repull? }` are validated by Zod before any service
 * call (R29.10). Returns `{ jobId }` 202 when an Extraction_Job is enqueued, or
 * `{ snapshotId }` 200 when a published Snapshot already satisfies the request
 * and `repull` is not set (design "API Routes").
 *
 * Refresh seam (design, `SnapshotService.requestRefresh`): the service needs the
 * full `IterationSummary`, not just the id, so it can select the As_Of_Time
 * WITHOUT a source request (R9.1-9.3). This route resolves the single Iteration
 * named by `iterationId` from Discovery's already-cached listing and hands it
 * down. If no Iteration in the Connection_Scope matches the id, it passes
 * `iteration: null`; the service then throws `IterationRequiredError` (R11.1,
 * R8.8), mapped to 400 `ITERATION_REQUIRED`. `listIterations` itself enforces
 * ownership and tenancy, so a missing/cross-tenant scope is the identical 404
 * before any iteration is resolved (R29.2, R32.6).
 *
 * Error mapping (via `mapDiagnosticsError`): NotFound/tenant mismatch → 404;
 * CONNECTION_NOT_READY → 409; DISCOVERY_FAILED → 502; ITERATION_REQUIRED → 400;
 * AS_OF_OUT_OF_RANGE → 400 with the violated bound (R9.11). No credentials or
 * people ever appear in the response (R26.7).
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = refreshSchema.safeParse(body.value);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    const scopeId = parsedParams.data.id;
    const { iterationId, asOf, repull, asOfMode } = parsed.data;

    try {
      // Resolve the single Iteration from Discovery (tenant/ownership checked
      // there). A missing match yields `null`; `requestRefresh` rejects that
      // with `IterationRequiredError` rather than making a source request.
      const iterations = await discoveryService.listIterations(context.userId, scopeId);
      const iteration = iterations.find((it) => it.id === iterationId) ?? null;

      const result = await snapshotService.requestRefresh(context.userId, {
        connectionScopeId: scopeId,
        iteration,
        ...(asOf !== undefined ? { asOf } : {}),
        ...(repull !== undefined ? { repull } : {}),
        ...(asOfMode !== undefined ? { asOfMode } : {}),
      });

      // A newly enqueued job is a 202 (accepted, work ongoing); an already
      // published Snapshot is a 200 (design "API Routes").
      const status = 'jobId' in result ? 202 : 200;
      return NextResponse.json(result, { status });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
