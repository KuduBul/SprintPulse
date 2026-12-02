import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, tenantNotFound } from '@/lib/api/diagnosticsGuard';
import { connectionScopeIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { loadLatestResolvedThresholds } from '@/lib/services/snapshotBaseline';
import { mapDiagnosticsError } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * GET /api/diagnostics/connection-scopes/[id]/resolved-thresholds — the
 * thresholds frozen with the Scope's most recent published Snapshot (R23.9), so
 * the mapping editor can show the source and value actually applied. Reads
 * stored data only; no source request. A missing or cross-tenant Scope, and a
 * Scope with no published Snapshot yet, give the identical 404 (R32.6).
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const owned = await loadLatestResolvedThresholds(context.userId, parsedParams.data.id);
      if (owned === null) return tenantNotFound();
      return NextResponse.json({
        snapshotId: owned.snapshotId,
        thresholds: owned.thresholds.map((t) => ({
          ruleId: t.ruleId,
          value: t.value,
          unit: t.unit,
          source: t.source,
          configuredSource: t.configuredSource,
          fallbackReason: t.fallbackReason,
          sampleSize: t.sampleSize,
        })),
      });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
