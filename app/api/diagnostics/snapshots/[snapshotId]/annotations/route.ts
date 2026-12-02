import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { snapshotService } from '@/lib/services';
import { createAnnotationSchema, snapshotIdParamSchema } from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { snapshotId: string } };

/**
 * GET /api/diagnostics/snapshots/[snapshotId]/annotations — the Snapshot's
 * Annotations, oldest first. A foreign or missing Snapshot is the identical 404.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: Ctx) => {
    const parsedParams = snapshotIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
    try {
      const annotations = await snapshotService.listAnnotations(
        context.userId,
        parsedParams.data.snapshotId,
      );
      return NextResponse.json(annotations);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);

/**
 * POST /api/diagnostics/snapshots/[snapshotId]/annotations — append an
 * Annotation `{ text: 1–2000 chars }` (R28.8). 201 with the AnnotationDTO. The
 * audit entry is written in the same transaction and never carries the text
 * (R32.8). 503 `ANNOTATIONS_UNAVAILABLE` until the annotation table exists.
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: Ctx) => {
    const parsedParams = snapshotIdParamSchema.safeParse(context.params);
    if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));

    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsedBody = createAnnotationSchema.safeParse(body.value);
    if (!parsedBody.success) return validationError(formatZodError(parsedBody.error));

    try {
      const annotation = await snapshotService.annotate(
        context.userId,
        parsedParams.data.snapshotId,
        parsedBody.data.text,
      );
      return NextResponse.json(annotation, { status: 201 });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
