import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { experimentService } from '@/lib/services';
import { createExperimentSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string };

/**
 * GET /api/diagnostics/experiments — the caller's experiments, newest first.
 * Gated by both flags (not-found before auth, Zod or any database access).
 * Tenant-filtered in the service.
 */
export const GET = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (_request: Request, context: Ctx) => {
      try {
        return NextResponse.json(await experimentService.list(context.userId));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);

/**
 * POST /api/diagnostics/experiments — create an experiment on a Connection_Scope
 * the caller owns. Body: `{ connectionScopeId, name, description?,
 * plannedIterationCount? }` (Zod before the service). A foreign or missing scope
 * is the generic 404 and nothing is written. Returns the experiment, 201.
 */
export const POST = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const parsed = createExperimentSchema.safeParse(body.value);
      if (!parsed.success) return validationError(formatZodError(parsed.error));
      try {
        const created = await experimentService.create(context.userId, parsed.data);
        return NextResponse.json(created, { status: 201 });
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
