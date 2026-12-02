import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { discoveryService, snapshotService } from '@/lib/services';
import { connectionScopeIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../../_shared';
import type { IterationSummary } from '@/lib/diagnostics/core/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/connection-scopes/[id]/snapshots — published Snapshots of
 * a Connection_Scope (latest revision per Iteration) with iteration gaps derived
 * on read (R28.7). Params `{ id: uuid }` (Zod). Response `{ snapshots,
 * gapsAvailable }`; no people.
 *
 * The list itself reads stored data only, so earlier Snapshots stay listed when
 * a later job failed (R29.12). Gaps need the scope's closed Iterations from the
 * source; if they cannot be loaded the list is still returned with
 * `gapsAvailable: false` rather than failing. A missing or cross-tenant scope is
 * the identical 404 (R32.6), checked before any source request.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      // Tenant check first: the stored list throws the shared not-found for a
      // foreign or missing scope before discovery makes any source request.
      const stored = await snapshotService.list(context.userId, parsedParams.data.id, null);

      // With fewer than two Snapshots there is no pair to hold a gap.
      if (stored.snapshots.length < 2) {
        return NextResponse.json({ ...stored, gapsAvailable: true });
      }

      let closed: IterationSummary[] | null;
      try {
        closed = await discoveryService.listIterations(context.userId, parsedParams.data.id);
      } catch {
        closed = null; // source unreachable or not ready: gaps unknown, list still valid
      }
      if (closed === null) return NextResponse.json(stored);

      return NextResponse.json(
        await snapshotService.list(context.userId, parsedParams.data.id, closed),
      );
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
