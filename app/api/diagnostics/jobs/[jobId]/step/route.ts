import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { extractionJobRunner } from '@/lib/services';
import { jobIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Mirrors `DIAGNOSTICS_FUNCTION_MAX_SECONDS` (default 60) so one step runs inside
 * the Vercel function limit while leaving the step budget (default 45s) at least
 * 10s below it (R11.2, design "Step budget"). The cron route sets the same bound.
 */
export const maxDuration = 60;

type Ctx = { userId: string; params?: { jobId: string } };

/**
 * POST /api/diagnostics/jobs/[jobId]/step — advance an Extraction_Job by one
 * step. Params `{ jobId: uuid }` (Zod); no body. Service:
 * `extractionJobRunner.step(tenantKey, jobId)` → `JobProgressDTO`. The runner's
 * Tenant_Key equals the Facilitator's `userId`, so a missing OR cross-tenant job
 * is the identical 404 and no lease is claimed, no state changes and the
 * Page_Ledger is untouched (R11.7, R29.2). An unexpired lease held elsewhere
 * returns the current progress without processing (R11.4). The step honours the
 * step budget and returns before the function limit.
 *
 * `requireJsonContentType` keeps the mutation JSON-only even though it has no
 * body; nothing is parsed from the request.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = jobIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    try {
      // The runner's Tenant_Key is the Facilitator's `userId` (design: refresh
      // and job records are keyed by `userId`).
      const dto = await extractionJobRunner.step(context.userId, parsedParams.data.jobId);
      return NextResponse.json(dto);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
