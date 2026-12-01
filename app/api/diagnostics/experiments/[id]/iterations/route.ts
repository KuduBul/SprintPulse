import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { experimentService } from '@/lib/services';
import { assignIterationsSchema, resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * PUT /api/diagnostics/experiments/[id]/iterations — replace the period
 * assignments. Body: `{ assignments: [{ iterationId, period }] }`. A baseline
 * Iteration must be closed, every baseline must start before every experiment
 * Iteration and each Iteration appears once (R15.2, R15.3); a broken rule is a
 * 400 `EXPERIMENT_RULE_VIOLATED` naming it.
 */
export const PUT = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = resourceIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const parsed = assignIterationsSchema.safeParse(body.value);
      if (!parsed.success) return validationError(formatZodError(parsed.error));
      try {
        return NextResponse.json(
          await experimentService.assignIterations(
            context.userId,
            parsedParams.data.id,
            parsed.data.assignments,
          ),
        );
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
