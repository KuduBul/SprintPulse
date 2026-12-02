import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { configurationService, discoveryService } from '@/lib/services';
import { prisma } from '@/lib/db/client';
import {
  linkConnectionScopeSchema,
  listConnectionScopesQuerySchema,
} from '@/lib/validators/diagnostics';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../_shared';
import type { ConnectionScopeDTO } from '@/lib/services';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/diagnostics/connection-scopes?connectionId — list the Facilitator's
 * Connection_Scope links, optionally filtered to one Connection. Query is
 * validated by Zod before the read. Rows are tenant-filtered, so a cross-tenant
 * `connectionId` simply yields an empty list (never another tenant's links).
 *
 * The Configuration_Service exposes link/unlink but no list, so this read is a
 * direct tenant-scoped Prisma query mapped to the same `ConnectionScopeDTO`
 * shape the service returns — credentials are never part of that model.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (request: Request, context: { userId: string }) => {
    const query = Object.fromEntries(new URL(request.url).searchParams);
    const parsed = listConnectionScopesQuerySchema.safeParse(query);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      const rows = await prisma.connectionScope.findMany({
        where: {
          tenantKey: context.userId,
          isDeleted: false,
          ...(parsed.data.connectionId ? { connectionId: parsed.data.connectionId } : {}),
        },
        orderBy: { createdAt: 'desc' },
      });
      const dtos: ConnectionScopeDTO[] = rows.map((row) => ({
        id: row.id,
        connectionId: row.connectionId,
        scopeId: row.scopeId,
        scopeName: row.scopeName,
        teamId: row.teamId,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      }));
      return NextResponse.json(dtos);
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);

/**
 * POST /api/diagnostics/connection-scopes — link a Scope to an owned Team.
 * Body: `{ connectionId, scopeId, teamId }` (Zod). Service:
 * `configurationService.linkScope` → `ConnectionScopeDTO` 201.
 *
 * Order: content-type → JSON parse → Zod → service. A missing/cross-tenant
 * Connection is 404; a DUPLICATE link is 409; a not-owned or deleted Team is a
 * 400 naming `teamId` (via `mapDiagnosticsError`).
 */
export const POST = withDiagnosticsFlag(
  withAuth(async (request: Request, context: { userId: string }) => {
    const unsupported = requireJsonContentType(request);
    if (unsupported) return unsupported;

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = linkConnectionScopeSchema.safeParse(body.value);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      // Board name comes from the source (never from the browser). A failed
      // lookup must not block linking; the service then falls back to the ID.
      let scopeName: string | undefined;
      try {
        const scopes = await discoveryService.listScopes(
          context.userId,
          parsed.data.connectionId,
        );
        const name = scopes.find((s) => s.id === parsed.data.scopeId)?.name?.trim();
        if (name) scopeName = name.slice(0, 255);
      } catch {
        scopeName = undefined;
      }
      const link = await configurationService.linkScope(context.userId, {
        connectionId: parsed.data.connectionId,
        scopeId: parsed.data.scopeId,
        teamId: parsed.data.teamId,
        ...(scopeName ? { scopeName } : {}),
      });
      return NextResponse.json(link, { status: 201 });
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
