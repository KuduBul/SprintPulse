import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { snapshotService } from '@/lib/services';
import { snapshotIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { snapshotId: string } };

/**
 * POST /api/diagnostics/snapshots/[snapshotId]/restage — rebuild a published
 * Snapshot under the CURRENT definitions from its stored Raw_Payloads, with no
 * source request (R13.5, R14.4). Returns `{ jobId }` 202; the browser drives the
 * job through the usual step route and a new revision is published. A missing or
 * foreign Snapshot is the generic 404. When the stored data cannot rebuild it
 * (payloads purged, a needed field never retrieved) the response is a 409
 * `RESTAGE_UNAVAILABLE` with the reason, and the client offers a re-pull.
 */
export const POST = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = snapshotIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      try {
        const result = await snapshotService.restage(context.userId, parsedParams.data.snapshotId);
        return NextResponse.json(result, { status: 202 });
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
