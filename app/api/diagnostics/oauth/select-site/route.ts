import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { formatZodError, validationError } from '@/lib/api/errors';
import { selectSiteSchema } from '@/lib/validators/diagnostics';
import { oauthService } from '@/lib/services/oauthService';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/diagnostics/oauth/select-site — finish a multi-site grant (R2.12).
 * Body: `{ pendingId: uuid, siteId: string }` (the Atlassian cloud id).
 * Order: content-type → JSON → Zod → service. A missing, expired or foreign
 * pending selection is the generic 404; a site outside the grant is a 400.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: { userId: string }) => {
    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = selectSiteSchema.safeParse(body.value);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      const connection = await oauthService.selectSite(context.userId, {
        pendingId: parsed.data.pendingId,
        cloudId: parsed.data.siteId,
      });
      return NextResponse.json(connection);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
