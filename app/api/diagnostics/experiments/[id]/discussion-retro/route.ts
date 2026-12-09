import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { withRetroFlag } from '@/lib/api/retroGuard';
import { discussionRetroService, TeamNotOwnedError } from '@/lib/services/discussionRetroService';
import { resourceIdParamSchema } from '@/lib/validators/diagnostics';
import { discussionRetroBodySchema } from '@/lib/validators/discussionRetro';
import { forbiddenError, validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/**
 * POST /api/diagnostics/experiments/[id]/discussion-retro — create a retro board
 * from Discussion signals (flow-experiment-support R22).
 *
 * DATA POLICY: the body may carry ONLY { iterationId, sprintName, categories:
 * [{ category (fixed list), ticketKeys[] }] }. The schema is strict, so any
 * other field (signal text, raw category, file name) is a 400 and nothing is
 * written. Flag order: diagnostics, experiments, retro (404 before auth/Zod).
 */
export const POST = withDiagnosticsFlag(
  withExperimentsFlag(
    withRetroFlag(
      withAuth(async (request: Request, context: Ctx) => {
        const parsedParams = resourceIdParamSchema.safeParse(context.params);
        if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
        const unsupported = requireJsonContentType(request);
        if (unsupported) return unsupported;
        const body = await readJsonBody(request);
        if (!body.ok) return body.response;
        const parsed = discussionRetroBodySchema.safeParse(body.value);
        if (!parsed.success) return validationError(formatZodError(parsed.error));
        try {
          const created = await discussionRetroService.createFromSignals(
            context.userId,
            parsedParams.data.id,
            parsed.data,
          );
          return NextResponse.json(created, { status: 201 });
        } catch (error) {
          if (error instanceof TeamNotOwnedError) return forbiddenError(error.message);
          return mapDiagnosticsError(error);
        }
      }),
    ),
  ),
);
