import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { extractionJobRunner } from '@/lib/services';
import { jobIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { jobId: string } };

/**
 * GET /api/diagnostics/jobs/[jobId] — read an Extraction_Job's progress. Params
 * `{ jobId: uuid }` (Zod). Service: `extractionJobRunner.get(userId, jobId)` →
 * `JobProgressDTO` (phase, pages, items, resumeAt, request counts). The runner
 * filters by Tenant_Key, so a missing OR cross-tenant job is the identical 404,
 * never revealing whether a job with that id exists for another tenant (R11.7,
 * R29.2). The DTO carries no credentials or people (R26.7).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = jobIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const dto = await extractionJobRunner.get(context.userId, parsedParams.data.jobId);
      return NextResponse.json(dto);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
