import 'server-only';
import { Prisma, type ConnectionScope, type TeamConfigurationVersion } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import {
  auditLogger as defaultAuditLogger,
  type AuditLogger,
  type PrismaTransactionClient,
} from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import { teamConfigurationSchema, withDefaults } from '@/lib/validators/diagnostics';
import type { TeamConfigurationInput } from '@/lib/validators/diagnostics';
import type { TeamConfiguration } from '@/lib/diagnostics/core/types';

/**
 * Configuration_Service — versioned Team_Configuration management and
 * Connection_Scope link/unlink (task 13.6).
 *
 * Responsibilities covered here:
 *   - `current` / `versions` — tenant-filtered reads of a Connection_Scope's
 *     Team_Configuration versions; a cross-tenant or missing Connection_Scope is
 *     the same {@link NotFoundError} (R6.12, R32.6).
 *   - `save` — creates a NEW immutable `TeamConfigurationVersion` whose version
 *     is exactly `baseVersion + 1`, applying `withDefaults` on the first save
 *     (R6.3). The write is guarded by the unique `(connectionScopeId, version)`
 *     constraint: a stale `baseVersion` (someone else already wrote that
 *     version, or `baseVersion` is not the current head) throws
 *     {@link ConfigConflictError} carrying the current version number — no new
 *     version is created and the current version is unchanged (R6.4, R6.11).
 *   - `linkScope` — creates exactly one `ConnectionScope` for a Team owned by the
 *     same Facilitator and not soft-deleted, rejecting a not-owned, soft-deleted
 *     or duplicate link with a distinct typed error and NO row / NO audit entry
 *     (R7.2, R7.10).
 *   - `unlinkScope` — soft-deletes the `ConnectionScope` (R7 DELETE → 204).
 *
 * Conventions (match `connectionService.ts` and `teamService.ts`):
 *   - Factory `createConfigurationService(deps)` + singleton
 *     `configurationService`, exported from `lib/services/index.ts`.
 *   - Every mutation runs inside `prisma.$transaction`; the audit row is written
 *     with the SAME transaction client, so a failing audit insert rolls the
 *     whole mutation back (R6.10, R32.7-adjacent). A failed version insert never
 *     leaves a half-written version.
 *   - Tenant isolation: Tenant_Key equals the Facilitator's `userId`; every
 *     query filters by `tenantKey` and a cross-tenant id is indistinguishable
 *     from a missing one (R6.12, R32.3, R32.6).
 *   - Zod validates every submission (`teamConfigurationSchema`) before the
 *     service layer; `withDefaults` fills unsupplied fields (R6.3, R6.8).
 *   - Audit metadata carries only IDs, enums, versions and counts
 *     (`buildAuditMetadata`); never configuration text (R32.1, R32.8).
 *
 * Requirements: 6.1, 6.2, 6.3, 6.4, 6.9, 6.10, 6.11, 6.12, 6.13, 7.2, 7.10,
 * 7.11, 32.1, 32.3, 32.6.
 */

// ---------------------------------------------------------------------------
// DTOs (never carry credentials; configuration is plain data)
// ---------------------------------------------------------------------------

/** Public view of one persisted Team_Configuration version. */
export interface TeamConfigurationDTO {
  connectionScopeId: string;
  version: number;
  config: TeamConfiguration;
  createdBy: string;
  /** UTC ISO string. */
  createdAt: string;
}

/** Lightweight summary used by the version history list. */
export interface TeamConfigurationVersionSummary {
  version: number;
  createdBy: string;
  /** UTC ISO string. */
  createdAt: string;
}

/** Public view of a Connection_Scope link. */
export interface ConnectionScopeDTO {
  id: string;
  connectionId: string;
  scopeId: string;
  scopeName: string;
  teamId: string;
  /** UTC ISO string. */
  createdAt: string;
  /** UTC ISO string. */
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Typed domain errors (routes in task 13.10 map these to HTTP)
// ---------------------------------------------------------------------------

/**
 * A save was submitted against a `baseVersion` that is no longer the current
 * version for the Connection_Scope. Carries the current version so the route
 * can return a 409 `CONFIG_CONFLICT` with `currentVersion` (R6.11).
 */
export class ConfigConflictError extends Error {
  readonly code = 'CONFIG_CONFLICT' as const;
  readonly currentVersion: number;
  constructor(currentVersion: number) {
    super('The configuration was changed by another save');
    this.name = 'ConfigConflictError';
    this.currentVersion = currentVersion;
  }
}

/** The three mutually-exclusive reasons a scope link is refused (R7.10). */
export type ScopeLinkFailure = 'TEAM_NOT_OWNED' | 'TEAM_DELETED' | 'DUPLICATE';

/**
 * A scope link was refused because the Team is not owned by the Facilitator, is
 * soft-deleted, or the (connection, scope) pair is already linked. No
 * `ConnectionScope` is created and no audit entry is written (R7.10).
 */
export class ScopeLinkError extends Error {
  readonly code: `SCOPE_LINK_${ScopeLinkFailure}`;
  readonly reason: ScopeLinkFailure;
  constructor(reason: ScopeLinkFailure) {
    super(`Scope link rejected: ${reason}`);
    this.name = 'ScopeLinkError';
    this.reason = reason;
    this.code = `SCOPE_LINK_${reason}`;
  }
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface ConfigurationService {
  /** Current (latest, non-deleted) Team_Configuration for a Connection_Scope. */
  current(userId: string, connectionScopeId: string): Promise<TeamConfigurationDTO>;
  /** Every version for a Connection_Scope, newest first. */
  versions(userId: string, connectionScopeId: string): Promise<TeamConfigurationVersionSummary[]>;
  /** Reads one specific version; NotFound when absent or cross-tenant. */
  getVersion(userId: string, connectionScopeId: string, version: number): Promise<TeamConfigurationDTO>;
  /** Saves a new immutable version = baseVersion + 1; CONFIG_CONFLICT on stale base. */
  save(
    userId: string,
    connectionScopeId: string,
    baseVersion: number,
    input: TeamConfigurationInput,
  ): Promise<TeamConfigurationDTO>;
  /** Links a Scope to an owned Team; one ConnectionScope + audit in a transaction. */
  linkScope(
    userId: string,
    input: { connectionId: string; scopeId: string; scopeName?: string; teamId: string },
  ): Promise<ConnectionScopeDTO>;
  /** Soft-deletes a ConnectionScope the Facilitator owns. */
  unlinkScope(userId: string, connectionScopeId: string): Promise<void>;
}

export interface ConfigurationServiceDeps {
  auditLogger?: AuditLogger;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createConfigurationService(
  deps: ConfigurationServiceDeps = {},
): ConfigurationService {
  const audit = deps.auditLogger ?? defaultAuditLogger;

  /**
   * Tenant-scoped Connection_Scope lookup. A missing row OR a row belonging to
   * another tenant both throw the identical {@link NotFoundError}, so a
   * cross-tenant id is indistinguishable from a non-existent one (R6.12, R32.6).
   */
  async function findOwnedScope(tenantKey: string, connectionScopeId: string): Promise<ConnectionScope> {
    const row = await prisma.connectionScope.findFirst({
      where: { id: connectionScopeId, tenantKey, isDeleted: false },
    });
    if (!row) throw new NotFoundError();
    return row;
  }

  /** Latest non-deleted version number for a scope, or 0 when none exists yet. */
  async function latestVersionNumber(
    client: PrismaTransactionClient,
    connectionScopeId: string,
  ): Promise<number> {
    const latest = await client.teamConfigurationVersion.findFirst({
      where: { connectionScopeId, isDeleted: false },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return latest?.version ?? 0;
  }

  return {
    async current(userId: string, connectionScopeId: string): Promise<TeamConfigurationDTO> {
      await findOwnedScope(userId, connectionScopeId);
      const row = await prisma.teamConfigurationVersion.findFirst({
        where: { connectionScopeId, tenantKey: userId, isDeleted: false },
        orderBy: { version: 'desc' },
      });
      if (!row) throw new NotFoundError();
      return toConfigDTO(row);
    },

    async versions(
      userId: string,
      connectionScopeId: string,
    ): Promise<TeamConfigurationVersionSummary[]> {
      await findOwnedScope(userId, connectionScopeId);
      const rows = await prisma.teamConfigurationVersion.findMany({
        where: { connectionScopeId, tenantKey: userId, isDeleted: false },
        orderBy: { version: 'desc' },
      });
      return rows.map((r) => ({
        version: r.version,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      }));
    },

    async getVersion(
      userId: string,
      connectionScopeId: string,
      version: number,
    ): Promise<TeamConfigurationDTO> {
      await findOwnedScope(userId, connectionScopeId);
      const row = await prisma.teamConfigurationVersion.findFirst({
        where: { connectionScopeId, tenantKey: userId, version, isDeleted: false },
      });
      if (!row) throw new NotFoundError();
      return toConfigDTO(row);
    },

    async save(
      userId: string,
      connectionScopeId: string,
      baseVersion: number,
      input: TeamConfigurationInput,
    ): Promise<TeamConfigurationDTO> {
      const tenantKey = userId;
      // R6.12/R32.6: a missing/cross-tenant scope is a not-found; no write.
      await findOwnedScope(tenantKey, connectionScopeId);

      // R6.3/R6.8: the input is already Zod-validated at the route; re-parse
      // here so the service is safe when called directly, then fill defaults.
      const parsed = teamConfigurationSchema.parse(input);
      const config = withDefaults(parsed);
      const nextVersion = baseVersion + 1;

      try {
        // R6.4/R6.10/R32.7: create the immutable version row and its audit entry
        // in ONE transaction. The unique `(connectionScopeId, version)` constraint
        // is the optimistic-concurrency guard — if another save already claimed
        // `nextVersion`, the insert throws P2002 and the whole transaction rolls
        // back, so no version is created and the current version is unchanged.
        const created = await prisma.$transaction(async (tx) => {
          // Pre-check the head INSIDE the transaction: a baseVersion that is not
          // the current head is a conflict even when `nextVersion` is free (e.g.
          // a save against an old base after the head advanced past it).
          const head = await latestVersionNumber(tx, connectionScopeId);
          if (baseVersion !== head) {
            throw new ConfigConflictError(head);
          }

          const row = await tx.teamConfigurationVersion.create({
            data: {
              tenantKey,
              connectionScopeId,
              version: nextVersion,
              config: config as unknown as Prisma.InputJsonValue,
              createdBy: userId,
            },
          });

          await logAudit(audit, tx, {
            action: 'DIAG_CONFIG_VERSION_CREATED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey,
              connectionScopeId,
              configurationVersion: nextVersion,
              baseVersion,
            }),
          });

          return row;
        });

        return toConfigDTO(created);
      } catch (err) {
        // A unique-constraint violation on `(connectionScopeId, version)` means a
        // concurrent save claimed `nextVersion` first → stale base (R6.11). Read
        // the current head and surface it as a CONFIG_CONFLICT.
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          const current = await latestVersionNumber(
            prisma as unknown as PrismaTransactionClient,
            connectionScopeId,
          );
          throw new ConfigConflictError(current);
        }
        throw err;
      }
    },

    async linkScope(
      userId: string,
      input: { connectionId: string; scopeId: string; scopeName?: string; teamId: string },
    ): Promise<ConnectionScopeDTO> {
      const tenantKey = userId;

      // R7.2/R7.10: the Connection must belong to the Facilitator; a
      // missing/cross-tenant Connection is a not-found (R32.6).
      const connection = await prisma.diagnosticsConnection.findFirst({
        where: { id: input.connectionId, tenantKey, isDeleted: false, status: { not: 'revoked' } },
      });
      if (!connection) throw new NotFoundError();

      // R7.10: distinguish the three refusal reasons. Order: a Team that is not
      // owned at all is a not-owned failure; an owned-but-deleted Team is a
      // deleted failure; a live link for the same (connection, scope) is a
      // duplicate. None of these writes a row or an audit entry.
      const team = await prisma.team.findFirst({ where: { id: input.teamId, userId } });
      if (!team) throw new ScopeLinkError('TEAM_NOT_OWNED');
      if (team.isDeleted) throw new ScopeLinkError('TEAM_DELETED');

      const existing = await prisma.connectionScope.findFirst({
        where: {
          tenantKey,
          connectionId: input.connectionId,
          scopeId: input.scopeId,
          isDeleted: false,
        },
      });
      if (existing) throw new ScopeLinkError('DUPLICATE');

      // Undo of an unlink: re-linking the same board on the same Connection
      // restores the most recent unlinked row, so its configuration versions,
      // Snapshots, experiments and backfills stay attached. Retention keeps an
      // unlinked row's experiment data for UNLINK_GRACE_DAYS.
      const sameConnection = await prisma.connectionScope.findFirst({
        where: {
          tenantKey,
          connectionId: input.connectionId,
          scopeId: input.scopeId,
          isDeleted: true,
        },
        orderBy: { updatedAt: 'desc' },
      });
      // Credential rotation: the board was linked on an earlier Connection to
      // the SAME Jira site that has since been revoked. Move that link to the
      // new Connection so its configuration, Snapshots and experiments carry on.
      const carriedOver = sameConnection
        ? null
        : await prisma.connectionScope.findFirst({
            where: {
              tenantKey,
              scopeId: input.scopeId,
              connection: { siteId: connection.siteId, status: 'revoked' },
            },
            orderBy: { updatedAt: 'desc' },
          });
      const unlinked = sameConnection ?? carriedOver;

      // R7.2/R32.7: create (or restore) exactly one ConnectionScope and its audit
      // entry in one transaction; a failing audit insert rolls the link back.
      const created = await prisma.$transaction(async (tx) => {
        const row = unlinked
          ? await tx.connectionScope.update({
              where: { id: unlinked.id },
              data: {
                isDeleted: false,
                connectionId: input.connectionId,
                teamId: input.teamId,
                ...(input.scopeName ? { scopeName: input.scopeName } : {}),
              },
            })
          : await tx.connectionScope.create({
              data: {
                tenantKey,
                connectionId: input.connectionId,
                scopeId: input.scopeId,
                scopeName: input.scopeName ?? input.scopeId,
                teamId: input.teamId,
              },
            });

        await logAudit(audit, tx, {
          action: 'DIAG_SCOPE_LINKED',
          actor: userId,
          metadata: buildAuditMetadata({
            tenantKey,
            connectionId: input.connectionId,
            connectionScopeId: row.id,
            scopeId: input.scopeId,
          }),
        });

        return row;
      });

      return toScopeDTO(created);
    },

    async unlinkScope(userId: string, connectionScopeId: string): Promise<void> {
      const tenantKey = userId;
      // R6.12/R32.6: a missing/cross-tenant scope is a not-found; no write.
      const row = await findOwnedScope(tenantKey, connectionScopeId);

      // Soft delete + audit in one transaction; a failing audit insert rolls the
      // soft delete back (R32.7). Configuration versions and snapshots are left
      // untouched by design.
      await prisma.$transaction(async (tx) => {
        await tx.connectionScope.update({
          where: { id: row.id },
          data: { isDeleted: true },
        });

        await logAudit(audit, tx, {
          action: 'DIAG_SCOPE_DELETED',
          actor: userId,
          metadata: buildAuditMetadata({
            tenantKey,
            connectionScopeId: row.id,
            scopeId: row.scopeId,
          }),
        });
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (module-private)
// ---------------------------------------------------------------------------

/** Writes an audit entry within the given transaction (pollId is null). */
async function logAudit(
  audit: AuditLogger,
  tx: PrismaTransactionClient,
  entry: {
    action: Parameters<AuditLogger['log']>[0]['action'];
    actor: string;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  await audit.log({ action: entry.action, actor: entry.actor, metadata: entry.metadata }, tx);
}

function toConfigDTO(row: TeamConfigurationVersion): TeamConfigurationDTO {
  return {
    connectionScopeId: row.connectionScopeId,
    version: row.version,
    config: row.config as unknown as TeamConfiguration,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function toScopeDTO(row: ConnectionScope): ConnectionScopeDTO {
  return {
    id: row.id,
    connectionId: row.connectionId,
    scopeId: row.scopeId,
    scopeName: row.scopeName,
    teamId: row.teamId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Singleton instance for app-wide use. */
export const configurationService = createConfigurationService();
