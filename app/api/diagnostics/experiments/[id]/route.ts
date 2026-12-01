import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { experimentService } from '@/lib/services';
import { resourceIdParamSchema, updateExperimentSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/** GET /api/diagnostics/experiments/[id] — the experiment with its period assignments. */
export const GET = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (_request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      try {
        return NextResponse.json(await experimentService.get(context.userId, parsedParams.data.id));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);

/**
 * PATCH /api/diagnostics/experiments/[id] — update name, description, planned
 * count or status. Changing the status never touches a Snapshot (R15.6).
 */
export const PATCH = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const parsed = updateExperimentSchema.safeParse(body.value);
      if (!parsed.success) return validationError(formatZodError(parsed.error));
      try {
        return NextResponse.json(
          await experimentService.update(context.userId, parsedParams.data.id, parsed.data),
        );
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);

/** DELETE /api/diagnostics/experiments/[id] — soft delete; 204. */
export const DELETE = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (_request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      try {
        await experimentService.remove(context.userId, parsedParams.data.id);
        return new NextResponse(null, { status: 204 });
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
