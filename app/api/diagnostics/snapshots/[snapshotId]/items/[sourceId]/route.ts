import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { snapshotService } from '@/lib/services';
import { itemDetailQuerySchema, snapshotItemParamsSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { snapshotId: string; sourceId: string } };

/**
 * GET /api/diagnostics/snapshots/[snapshotId]/items/[sourceId]?prepare=true —
 * one Work_Item of a published Snapshot with its Flow_Events.
 *
 * This is the ONLY route that can return a person (R26.7): the assignee and
 * actor display names for this one item, and only when `prepare=true` AND the
 * Snapshot belongs to the caller (ownership is part of the service query, so a
 * non-owner gets the identical 404). Without `prepare=true` the response has no
 * `people` key at all. People are never logged or audited.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = snapshotItemParamsSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
    const url = new URL(request.url);
    const parsedQuery = itemDetailQuerySchema.safeParse({
      prepare: url.searchParams.get('prepare') ?? undefined,
    });
    if (!parsedQuery.success) return validationError(formatZodError(parsedQuery.error));

    try {
      const detail = await snapshotService.itemDetail(
        context.userId,
        parsedParams.data.snapshotId,
        parsedParams.data.sourceId,
        { prepare: parsedQuery.data.prepare },
      );
      return NextResponse.json(detail);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
