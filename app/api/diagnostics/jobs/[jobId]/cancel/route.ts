import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { extractionJobRunner } from '@/lib/services';
import { jobIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { jobId: string } };

/**
 * POST /api/diagnostics/jobs/[jobId]/cancel — request cancellation of an
 * Extraction_Job. Params `{ jobId: uuid }` (Zod); no body. Service:
 * `extractionJobRunner.cancel(userId, jobId)` → `JobProgressDTO` reflecting the
 * requested/applied cancellation (R27.12). The runner filters by Tenant_Key, so
 * a missing OR cross-tenant job is the identical 404 with no state change
 * (R11.7, R29.2). `requireJsonContentType` keeps the mutation JSON-only though
 * it has no body.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = jobIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    try {
      const dto = await extractionJobRunner.cancel(context.userId, parsedParams.data.jobId);
      return NextResponse.json(dto);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
