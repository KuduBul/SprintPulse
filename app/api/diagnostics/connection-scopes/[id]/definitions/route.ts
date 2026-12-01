import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';
import { configurationService } from '@/lib/services';
import {
  connectionScopeIdParamSchema,
  saveDefinitionsSchema,
  teamConfigurationSchema,
} from '@/lib/validators/diagnostics';
import { stageForStatus } from '@/lib/diagnostics/core/asOfReconstructor';
import {
  extractDefinitions,
  mergeDefinitions,
  type DefinitionStatus,
  type Definitions,
} from '@/lib/diagnostics/definitions';
import { validationError, formatZodError } from '@/lib/api/errors';
import { mapDiagnosticsError, readJsonBody, requireJsonContentType } from '../../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Ctx = { userId: string; params?: { id: string } };

/** Response of both methods: the Definitions group, its version and the status list. */
interface DefinitionsDTO {
  connectionScopeId: string;
  version: number;
  definitions: Definitions;
  statuses: DefinitionStatus[];
  /** Business timezone, so the screen can state dates the way the engine reads them. */
  timezone: string;
}

function toDto(dto: Awaited<ReturnType<typeof configurationService.current>>): DefinitionsDTO {
  const { config } = dto;
  const statuses = Object.entries(config.statuses)
    .map(([id, { name }]) => ({ id, name, stage: stageForStatus(id, config.sets) as string }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    connectionScopeId: dto.connectionScopeId,
    version: dto.version,
    definitions: extractDefinitions(config),
    statuses,
    timezone: config.timezone,
  };
}

/**
 * GET /api/diagnostics/connection-scopes/[id]/definitions — the Definitions
 * group of the current Team_Configuration, with the board's statuses (name, ID
 * and the Stage the saved mapping gives each, as a hint). Gated by both flags;
 * a missing or cross-tenant scope, or a scope with no saved configuration, is
 * the same 404.
 */
export const GET = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (_request: Request, context: Ctx) => {
      const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      try {
        const dto = await configurationService.current(context.userId, parsedParams.data.id);
        return NextResponse.json(toDto(dto));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);

/**
 * PUT /api/diagnostics/connection-scopes/[id]/definitions — replace the
 * Definitions group in a new Team_Configuration version. Body:
 * `{ baseVersion: int ≥ 1, definitions }`.
 *
 * Order: content-type → JSON parse → Zod (the group, then the merged whole, so a
 * cross-field error names its field) → the versioned save. A stale `baseVersion`
 * is the existing 409 CONFIG_CONFLICT with `currentVersion`.
 */
export const PUT = withDiagnosticsFlag(
  withExperimentsFlag(
    withAuth(async (request: Request, context: Ctx) => {
      const parsedParams = connectionScopeIdParamSchema.safeParse(context.params);
      if (!parsedParams.success) return validationError(formatZodError(parsedParams.error));
      const unsupported = requireJsonContentType(request);
      if (unsupported) return unsupported;
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const parsed = saveDefinitionsSchema.safeParse(body.value);
      if (!parsed.success) return validationError(formatZodError(parsed.error));
      try {
        const current = await configurationService.current(context.userId, parsedParams.data.id);
        const merged = teamConfigurationSchema.safeParse(
          mergeDefinitions(current.config, parsed.data.definitions),
        );
        if (!merged.success) return validationError(formatZodError(merged.error));
        const saved = await configurationService.save(
          context.userId,
          parsedParams.data.id,
          parsed.data.baseVersion,
          merged.data,
        );
        return NextResponse.json(toDto(saved));
      } catch (error) {
        return mapDiagnosticsError(error);
      }
    }),
  ),
);
