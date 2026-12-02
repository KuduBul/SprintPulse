import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { prisma } from '@/lib/db/client';
import { snapshotIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError } from '../../_shared';
import { tenantNotFound } from '@/lib/api/diagnosticsGuard';
import { buildSourceLink } from '@/lib/diagnostics/sourceLink';
import { presentContinuityFlags } from '@/lib/diagnostics/core/continuity';
import { countAnnotationsBySnapshot } from '@/lib/services/snapshotService';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { snapshotId: string } };

/**
 * GET /api/diagnostics/snapshots/[snapshotId] — read a published Evidence_Snapshot.
 * Params `{ snapshotId: uuid }` (Zod). Returns the Snapshot detail with NO people
 * (R26.7): neither assignee context on Work_Items nor actor context on
 * Flow_Events appears anywhere in the response. This is the non-prepare view; the
 * only place a person is ever revealed is the owner's Preparation_View item-detail
 * route (a later task), never here.
 *
 * The current `SnapshotService` interface exposes only `requestRefresh`,
 * `buildAndStage` and `publish` — the design's `get`/`list`/`itemDetail`/`annotate`
 * read methods are later tasks and do not exist yet (seam note). So this route
 * reads the published Snapshot and its children directly through Prisma, filtered
 * by `status = 'published'` AND `tenantKey = userId`. A staged, missing or
 * cross-tenant Snapshot is the identical 404, revealing nothing about another
 * tenant's data (R29.2, R32.6).
 *
 * People are excluded structurally: the Prisma `select` NEVER lists the
 * `SnapshotWorkItem.assignee` or `SnapshotFlowEvent.actor` columns. The stored
 * `data` JSON is "WorkItem without assignee" / "FlowEvent without actor" by
 * construction (schema + Normalizer, R26.2), so projecting those columns out is
 * sufficient and no person value can leak.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = snapshotIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    try {
      const snapshot = await prisma.evidenceSnapshot.findFirst({
        // Tenant + published filter in the WHERE: a staged/missing/cross-tenant
        // Snapshot simply returns null → identical 404 (R29.2, R32.6).
        where: {
          id: parsedParams.data.snapshotId,
          tenantKey: context.userId,
          status: 'published',
        },
        select: {
          id: true,
          connectionScopeId: true,
          jobId: true,
          iterationId: true,
          iterationStart: true,
          iteration: true,
          revision: true,
          status: true,
          asOf: true,
          asOfMode: true,
          connectorVersion: true,
          configVersion: true,
          config: true,
          schemaVersion: true,
          ruleSet: true,
          thresholds: true,
          completeness: true,
          qualityState: true,
          capabilityReport: true,
          continuityFlags: true,
          continuityDetail: true,
          measures: true,
          // Flow experiment support: Measure_Set_Version, comparability and honesty fields.
          measureSetVersion: true,
          definitionHash: true,
          blockingSignal: true,
          closeLagHours: true,
          populationInfo: true,
          createdAt: true,
          publishedAt: true,
          // Children — person columns (`assignee`, `actor`) are intentionally
          // NOT selected, so no person value is ever read or returned (R26.7).
          workItems: {
            select: { sourceId: true, data: true, results: true },
          },
          flowEvents: {
            select: { eventId: true, workItemSourceId: true, seq: true, data: true },
            orderBy: [{ workItemSourceId: 'asc' }, { seq: 'asc' }],
          },
          measureRows: {
            select: { measureKey: true, data: true },
          },
          observations: {
            select: { ordinal: true, data: true },
            orderBy: { ordinal: 'asc' },
          },
          qualityIssues: {
            select: { code: true, severity: true, data: true },
          },
          configurationSnapshot: {
            select: { board: true, statuses: true, configVersion: true },
          },
          // Site URL only, to build "open in Jira" links at read time.
          connectionScope: {
            select: { connection: { select: { siteUrl: true } } },
          },
        },
      });

      if (!snapshot) return tenantNotFound();

      const { connectionScope, ...rest } = snapshot;
      const siteUrl = connectionScope?.connection?.siteUrl ?? null;
      const workItems = rest.workItems.map((wi) => {
        const data = (wi.data ?? {}) as Record<string, unknown>;
        if (typeof data.sourceLink === 'string' && data.sourceLink.length > 0) return wi;
        const link = buildSourceLink(siteUrl, data.key);
        return link ? { ...wi, data: { ...data, sourceLink: link } } : wi;
      });

      // MANUAL is derived on read from the Annotation count; the stored flags are
      // never changed by annotating (R28.8). Single source of truth: the core fn.
      const annotationCount =
        (await countAnnotationsBySnapshot(context.userId, [rest.id])).get(rest.id) ?? 0;
      const continuityFlags = presentContinuityFlags(rest.continuityFlags, annotationCount);

      return NextResponse.json({ ...rest, continuityFlags, annotationCount, workItems });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
