import 'server-only';
import type { FlowExperiment, FlowExperimentIteration } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import {
  auditLogger as defaultAuditLogger,
  type AuditLogger,
} from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import { discoveryService as defaultDiscoveryService } from '@/lib/services/discoveryService';
import type { DiscoveryService } from '@/lib/services/discoveryService';
import {
  validateAssignments,
  type ExperimentPeriod,
  type PeriodAssignmentInput,
} from '@/lib/diagnostics/core/experimentPeriods';
import { ExperimentRuleError } from '@/lib/services/experimentErrors';

/**
 * Experiment_Service (flow-experiment-support task 14.1; R1.4, R15.1-15.6).
 *
 * A Flow_Experiment groups the Iterations of one Connection_Scope into a
 * baseline period and an experiment period. This service owns the record, its
 * status and the period assignments. It never reads or changes an
 * Evidence_Snapshot (R15.6).
 *
 * Conventions (match `configurationService.ts`):
 *  - Factory + singleton; every mutation runs in `prisma.$transaction` and the
 *    audit row uses the SAME transaction client, so a failing audit insert
 *    rolls the mutation back (R15.5).
 *  - Tenant isolation: Tenant_Key is the Facilitator's `userId`; every query
 *    filters by it and a foreign ID is the same {@link NotFoundError} as a
 *    missing one (R1.4).
 *  - Soft delete: `remove` sets `isDeleted`. Period assignments carry no
 *    `isDeleted` column (the schema is fixed), so a replacement set removes the
 *    previous rows; the audit entry records the change.
 *  - Audit metadata is IDs, enums and counts only (`buildAuditMetadata`).
 *    The name and description are Facilitator text and never reach the audit
 *    log or an Observation (R15.4).
 */

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export type ExperimentStatus = 'draft' | 'running' | 'completed' | 'abandoned';

export interface ExperimentDTO {
  id: string;
  connectionScopeId: string;
  name: string;
  description: string | null;
  status: ExperimentStatus;
  plannedIterationCount: number;
  /** UTC ISO; set the first time the experiment moves to `running`. */
  startedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExperimentIterationDTO {
  iterationId: string;
  period: ExperimentPeriod;
  ordinal: number;
}

export interface ExperimentDetailDTO extends ExperimentDTO {
  iterations: ExperimentIterationDTO[];
}

export interface CreateExperimentInput {
  connectionScopeId: string;
  name: string;
  description?: string;
  plannedIterationCount?: number;
}

export interface UpdateExperimentInput {
  name?: string;
  description?: string | null;
  plannedIterationCount?: number;
  status?: ExperimentStatus;
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface ExperimentService {
  create(userId: string, input: CreateExperimentInput): Promise<ExperimentDTO>;
  list(userId: string): Promise<ExperimentDTO[]>;
  get(userId: string, id: string): Promise<ExperimentDetailDTO>;
  update(userId: string, id: string, input: UpdateExperimentInput): Promise<ExperimentDTO>;
  setStatus(userId: string, id: string, status: ExperimentStatus): Promise<ExperimentDTO>;
  /** Replaces the period assignments after checking R15.2 and R15.3. */
  assignIterations(
    userId: string,
    id: string,
    assignments: readonly PeriodAssignmentInput[],
  ): Promise<ExperimentDetailDTO>;
  /** Soft delete. */
  remove(userId: string, id: string): Promise<void>;
}

export interface ExperimentServiceDeps {
  auditLogger?: AuditLogger;
  /** Source of the Iteration list used to check assignments. */
  discoveryService?: Pick<DiscoveryService, 'listIterations'>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createExperimentService(deps: ExperimentServiceDeps = {}): ExperimentService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const discovery = deps.discoveryService ?? defaultDiscoveryService;

  /** Tenant-filtered, live experiment or {@link NotFoundError}. */
  async function findOwned(userId: string, id: string): Promise<FlowExperiment> {
    const row = await prisma.flowExperiment.findFirst({
      where: { id, tenantKey: userId, isDeleted: false },
    });
    if (!row) throw new NotFoundError();
    return row;
  }

  async function detail(row: FlowExperiment, userId: string): Promise<ExperimentDetailDTO> {
    const assigned = await prisma.flowExperimentIteration.findMany({
      where: { experimentId: row.id, tenantKey: userId },
      orderBy: [{ period: 'asc' }, { ordinal: 'asc' }],
    });
    return { ...toDto(row), iterations: assigned.map(toIterationDto) };
  }

  const service: ExperimentService = {
    async create(userId, input) {
      const tenantKey = userId;
      // R1.4: the Connection_Scope must be the caller's. A foreign or missing
      // scope is the same not-found and nothing is written.
      const scope = await prisma.connectionScope.findFirst({
        where: { id: input.connectionScopeId, tenantKey, isDeleted: false },
        select: { id: true },
      });
      if (!scope) throw new NotFoundError();

      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.flowExperiment.create({
          data: {
            tenantKey,
            connectionScopeId: scope.id,
            name: input.name,
            description: input.description ?? null,
            plannedIterationCount: input.plannedIterationCount ?? 3,
          },
        });
        await audit.log(
          {
            action: 'DIAG_EXPERIMENT_CREATED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey,
              experimentId: created.id,
              connectionScopeId: scope.id,
              status: created.status,
            }),
          },
          tx,
        );
        return created;
      });
      return toDto(row);
    },

    async list(userId) {
      const rows = await prisma.flowExperiment.findMany({
        where: { tenantKey: userId, isDeleted: false },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map(toDto);
    },

    async get(userId, id) {
      const row = await findOwned(userId, id);
      return detail(row, userId);
    },

    async update(userId, id, input) {
      const existing = await findOwned(userId, id);
      const statusChanged = input.status !== undefined && input.status !== existing.status;

      const row = await prisma.$transaction(async (tx) => {
        const updated = await tx.flowExperiment.update({
          where: { id: existing.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.plannedIterationCount !== undefined
              ? { plannedIterationCount: input.plannedIterationCount }
              : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            // R15.6: record when the experiment first started running.
            ...(input.status === 'running' && existing.startedAt === null
              ? { startedAt: new Date() }
              : {}),
          },
        });
        await audit.log(
          {
            action: 'DIAG_EXPERIMENT_UPDATED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey: userId,
              experimentId: existing.id,
              connectionScopeId: existing.connectionScopeId,
              status: updated.status,
              ...(statusChanged ? { previousStatus: existing.status } : {}),
            }),
          },
          tx,
        );
        return updated;
      });
      return toDto(row);
    },

    async setStatus(userId, id, status) {
      return service.update(userId, id, { status });
    },

    async assignIterations(userId, id, assignments) {
      const existing = await findOwned(userId, id);
      const iterations = await discovery.listIterations(userId, existing.connectionScopeId);

      const checked = validateAssignments(
        assignments,
        iterations.map((it) => ({
          id: it.id,
          state: it.state,
          ...(it.startTime !== undefined ? { startTime: it.startTime } : {}),
        })),
      );
      if (!checked.ok) {
        throw new ExperimentRuleError(checked.rule, checked.message, checked.iterationId);
      }

      await prisma.$transaction(async (tx) => {
        await tx.flowExperimentIteration.deleteMany({
          where: { experimentId: existing.id, tenantKey: userId },
        });
        if (checked.rows.length > 0) {
          await tx.flowExperimentIteration.createMany({
            data: checked.rows.map((r) => ({
              tenantKey: userId,
              experimentId: existing.id,
              iterationId: r.iterationId,
              period: r.period,
              ordinal: r.ordinal,
            })),
          });
        }
        await audit.log(
          {
            action: 'DIAG_EXPERIMENT_ITERATIONS_ASSIGNED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey: userId,
              experimentId: existing.id,
              connectionScopeId: existing.connectionScopeId,
              iterationCount: checked.rows.length,
            }),
          },
          tx,
        );
      });
      return detail(existing, userId);
    },

    async remove(userId, id) {
      const existing = await findOwned(userId, id);
      await prisma.$transaction(async (tx) => {
        await tx.flowExperiment.update({ where: { id: existing.id }, data: { isDeleted: true } });
        await audit.log(
          {
            action: 'DIAG_EXPERIMENT_DELETED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey: userId,
              experimentId: existing.id,
              connectionScopeId: existing.connectionScopeId,
            }),
          },
          tx,
        );
      });
    },
  };
  return service;
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

function toDto(row: FlowExperiment): ExperimentDTO {
  return {
    id: row.id,
    connectionScopeId: row.connectionScopeId,
    name: row.name,
    description: row.description,
    status: row.status as ExperimentStatus,
    plannedIterationCount: row.plannedIterationCount,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toIterationDto(row: FlowExperimentIteration): ExperimentIterationDTO {
  return {
    iterationId: row.iterationId,
    period: row.period as ExperimentPeriod,
    ordinal: row.ordinal,
  };
}

export const experimentService = createExperimentService();
