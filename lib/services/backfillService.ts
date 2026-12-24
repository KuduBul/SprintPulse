import 'server-only';
import { Prisma, type BackfillRun } from '@prisma/client';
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
  ConnectionNotReadyError,
  DiscoveryFailedError,
} from '@/lib/services/discoveryService';
import {
  snapshotService as defaultSnapshotService,
  AsOfOutOfRangeError,
  IterationRequiredError,
} from '@/lib/services/snapshotService';
import type { SnapshotService } from '@/lib/services/snapshotService';
import {
  extractionJobRunner as defaultJobRunner,
  type ExtractionJobRunner,
  type JobProgressDTO,
} from '@/lib/services/extractionJobRunner';
import {
  entryFromJobOutcome,
  finalRunStatus,
  firstOpenIndex,
  isTerminalEntry,
  nextBackfillAction,
  type BackfillEntry,
  type JobOutcomeState,
} from '@/lib/diagnostics/core/backfillPlan';
import { configurationService as defaultConfigurationService } from '@/lib/services/configurationService';
import type { ConfigurationService } from '@/lib/services/configurationService';
import { BackfillRuleError } from '@/lib/services/experimentErrors';

/**
 * Backfill_Service (flow-experiment-support task 15.1; R16.1-16.6, FX8).
 *
 * A Backfill_Run builds Evidence_Snapshots for 1 to 12 closed Iterations of one
 * Connection_Scope under the current definitions. It adds NO extraction path:
 * `step` drives the existing refresh (`snapshotService.requestRefresh`) and job
 * runner (`extractionJobRunner.step`), one Iteration at a time.
 *
 * Resumability (R16.3): the run's persisted `results` are the only state. Each
 * `step` asks the pure planner (`nextBackfillAction`) for the first Iteration
 * that is not terminal and either starts it through the refresh operation (which
 * collapses repeats to one open job) or drives the job already recorded for it.
 * An interruption between the refresh and the write that records its job is
 * therefore harmless: the next step requests the refresh again and gets the same
 * open job back. One active run per Connection_Scope is enforced by the partial
 * unique index in `prisma/flow_experiment_support.sql`.
 *
 * The browser drives `step`, the same way `JobProgress` drives job steps. A
 * failed Iteration is recorded and the run continues (R16.2).
 *
 * Conventions match `experimentService.ts`: tenant filter on every query,
 * identical not-found for foreign IDs, audit in the same transaction.
 */

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export type BackfillStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';

/** Live progress of the Extraction_Job being driven, for the progress screen. */
export interface BackfillCurrentJobDTO {
  iterationId: string;
  jobId: string;
  state: JobProgressDTO['state'];
  phase: JobProgressDTO['phase'];
  pagesCompleted: number;
  itemsRetrieved: number;
  resumeAt: string | null;
  waitReason: string | null;
  requestCounts: JobProgressDTO['requestCounts'];
}

export interface BackfillDTO {
  id: string;
  connectionScopeId: string;
  status: BackfillStatus;
  total: number;
  /** Index of the Iteration being processed; equals `total` when all are done. */
  currentIndex: number;
  entries: BackfillEntry[];
  createdAt: string;
  finishedAt: string | null;
  current: BackfillCurrentJobDTO | null;
}

export interface BackfillEstimate {
  /** Expected source requests, or 'unknown' when no earlier job has a recorded count. */
  requests: number | 'unknown';
  /** Earlier jobs the estimate is based on. */
  basedOnJobs: number;
  /** The board has a retro point rule, so each Sprint is measured at it. */
  retroPoint: boolean;
}

export interface BackfillService {
  estimate(
    userId: string,
    connectionScopeId: string,
    iterationIds: readonly string[],
  ): Promise<BackfillEstimate>;
  start(
    userId: string,
    connectionScopeId: string,
    iterationIds: readonly string[],
    options?: { repull?: boolean },
  ): Promise<BackfillDTO>;
  /** Advances the run by at most one job step. */
  step(userId: string, id: string): Promise<BackfillDTO>;
  get(userId: string, id: string): Promise<BackfillDTO>;
  cancel(userId: string, id: string): Promise<BackfillDTO>;
}

export interface BackfillServiceDeps {
  auditLogger?: AuditLogger;
  discoveryService?: Pick<DiscoveryService, 'listIterations'>;
  snapshotService?: Pick<SnapshotService, 'requestRefresh'>;
  jobRunner?: Pick<ExtractionJobRunner, 'step' | 'get' | 'cancel'>;
  configurationService?: Pick<ConfigurationService, 'current'>;
}

const ACTIVE_STATUSES = ['queued', 'running'] as const;
/** Earlier jobs sampled for the cost estimate. */
const ESTIMATE_SAMPLE = 20;

function isActive(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createBackfillService(deps: BackfillServiceDeps = {}): BackfillService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const discovery = deps.discoveryService ?? defaultDiscoveryService;
  const snapshots = deps.snapshotService ?? defaultSnapshotService;
  const runner = deps.jobRunner ?? defaultJobRunner;
  const configuration = deps.configurationService ?? defaultConfigurationService;

  async function findOwned(userId: string, id: string): Promise<BackfillRun> {
    const row = await prisma.backfillRun.findFirst({
      where: { id, tenantKey: userId, isDeleted: false },
    });
    if (!row) throw new NotFoundError();
    return row;
  }

  /**
   * Persists new entries; guarded so a cancelled or finished run is not
   * revived. When every entry is terminal the run finishes in the same write.
   */
  async function saveEntries(run: BackfillRun, entries: BackfillEntry[]): Promise<BackfillRun> {
    const allTerminal = entries.length > 0 && firstOpenIndex(entries) >= entries.length;
    await prisma.backfillRun.updateMany({
      where: { id: run.id, tenantKey: run.tenantKey, status: { in: [...ACTIVE_STATUSES] } },
      data: {
        results: entries as unknown as Prisma.InputJsonValue,
        currentIndex: firstOpenIndex(entries),
        status: allTerminal ? finalRunStatus(entries) : 'running',
        ...(allTerminal ? { finishedAt: new Date() } : {}),
      },
    });
    return findOwned(run.tenantKey, run.id);
  }

  /** Validates the Iterations and returns the scope; throws the R16.1 rules. */
  async function validateRequest(
    userId: string,
    connectionScopeId: string,
    iterationIds: readonly string[],
  ): Promise<{ id: string }> {
    const scope = await prisma.connectionScope.findFirst({
      where: { id: connectionScopeId, tenantKey: userId, isDeleted: false },
      select: { id: true },
    });
    if (!scope) throw new NotFoundError();

    const seen = new Set<string>();
    for (const id of iterationIds) {
      if (seen.has(id)) {
        throw new BackfillRuleError('DUPLICATE_ITERATION', `Iteration ${id} is listed more than once.`, {
          iterationId: id,
        });
      }
      seen.add(id);
    }

    // R16.4: listing refuses with ConnectionNotReadyError while the Connection
    // is not healthy, before any run is created.
    const iterations = await discovery.listIterations(userId, scope.id);
    const byId = new Map(iterations.map((it) => [it.id, it] as const));
    for (const id of iterationIds) {
      const found = byId.get(id);
      if (!found) {
        throw new BackfillRuleError('ITERATION_NOT_FOUND', `Iteration ${id} does not belong to this board.`, {
          iterationId: id,
        });
      }
      if (found.state !== 'closed') {
        throw new BackfillRuleError('ITERATION_NOT_CLOSED', `Iteration ${id} is not closed.`, {
          iterationId: id,
        });
      }
    }
    return scope;
  }

  /** Whether the scope's current configuration has a retro point rule; false when none is saved. */
  async function hasRetroRule(userId: string, connectionScopeId: string): Promise<boolean> {
    try {
      return (await configuration.current(userId, connectionScopeId)).config.retroPoint !== undefined;
    } catch (error) {
      if (error instanceof NotFoundError) return false;
      throw error;
    }
  }
  async function currentJob(userId: string, run: BackfillRun): Promise<BackfillCurrentJobDTO | null> {
    if (!isActive(run.status)) return null;
    const entries = readEntries(run);
    const action = nextBackfillAction(entries);
    if (action.kind !== 'drive') return null;
    const entry = entries[action.index];
    if (!entry) return null;
    try {
      return toCurrent(entry.iterationId, await runner.get(userId, action.jobId));
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  const service: BackfillService = {
    async estimate(userId, connectionScopeId, iterationIds) {
      const scope = await prisma.connectionScope.findFirst({
        where: { id: connectionScopeId, tenantKey: userId, isDeleted: false },
        select: { id: true },
      });
      if (!scope) throw new NotFoundError();

      // Average the recorded request totals of the scope's earlier completed
      // refreshes. A restage makes no source request, so it is not a sample.
      const jobs = await prisma.extractionJob.findMany({
        where: { tenantKey: userId, connectionScopeId: scope.id, state: 'completed', kind: 'refresh' },
        orderBy: { finishedAt: 'desc' },
        take: ESTIMATE_SAMPLE,
        select: { requestCounts: true },
      });
      const totals = jobs
        .map((j) => totalOf(j.requestCounts))
        .filter((n): n is number => n !== null);
      const retroPoint = await hasRetroRule(userId, scope.id);
      if (totals.length === 0) return { requests: 'unknown', basedOnJobs: 0, retroPoint };
      const average = totals.reduce((a, b) => a + b, 0) / totals.length;
      return { requests: Math.ceil(average * iterationIds.length), basedOnJobs: totals.length, retroPoint };
    },

    async start(userId, connectionScopeId, iterationIds, options) {
      const scope = await validateRequest(userId, connectionScopeId, iterationIds);

      const active = await prisma.backfillRun.findFirst({
        where: { tenantKey: userId, connectionScopeId: scope.id, isDeleted: false, status: { in: [...ACTIVE_STATUSES] } },
        select: { id: true },
      });
      if (active) throw activeRunError(active.id);

      const entries: BackfillEntry[] = iterationIds.map((iterationId) => ({
        iterationId,
        state: 'pending',
        ...(options?.repull ? { repull: true } : {}),
      }));
      let run: BackfillRun;
      try {
        run = await prisma.$transaction(async (tx) => {
          const created = await tx.backfillRun.create({
            data: {
              tenantKey: userId,
              connectionScopeId: scope.id,
              status: 'queued',
              iterationIds: [...iterationIds] as unknown as Prisma.InputJsonValue,
              results: entries as unknown as Prisma.InputJsonValue,
            },
          });
          await audit.log(
            {
              action: 'DIAG_BACKFILL_REQUESTED',
              actor: userId,
              metadata: buildAuditMetadata({
                tenantKey: userId,
                backfillRunId: created.id,
                connectionScopeId: scope.id,
                iterationCount: iterationIds.length,
              }),
            },
            tx,
          );
          return created;
        });
      } catch (error) {
        // Two starts raced past the check: the partial unique index (one
        // active run per scope) rejects the loser.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          const winner = await prisma.backfillRun.findFirst({
            where: { tenantKey: userId, connectionScopeId: scope.id, isDeleted: false, status: { in: [...ACTIVE_STATUSES] } },
            select: { id: true },
          });
          throw activeRunError(winner?.id);
        }
        throw error;
      }
      return toDto(run, null);
    },

    async step(userId, id) {
      let run = await findOwned(userId, id);
      if (!isActive(run.status)) return toDto(run, null);

      const entries = readEntries(run);
      const action = nextBackfillAction(entries);

      if (action.kind === 'finish') {
        run = await saveEntries(run, entries);
        return toDto(run, null);
      }

      const entry = entries[action.index];
      if (!entry) throw new Error('Backfill plan pointed at a missing entry');

      if (action.kind === 'start') {
        const started = await startIteration(userId, run, entry);
        const next = entries.map((e, i) => (i === action.index ? started : e));
        run = await saveEntries(run, next);
        return toDto(run, null);
      }

      // action.kind === 'drive': one job step through the existing runner.
      const progress = await runner.step(userId, action.jobId);
      if (isTerminalJob(progress.state)) {
        const done = entryFromJobOutcome(entry, {
          state: progress.state,
          snapshotId: progress.snapshotId,
          failureReason: progress.failureReason,
          requests: progress.requestCounts.total,
        });
        const next = entries.map((e, i) => (i === action.index ? done : e));
        run = await saveEntries(run, next);
        return toDto(run, null);
      }
      run = await saveEntries(run, entries);
      return toDto(run, toCurrent(entry.iterationId, progress));
    },

    async get(userId, id) {
      const run = await findOwned(userId, id);
      return toDto(run, await currentJob(userId, run));
    },

    async cancel(userId, id) {
      const run = await findOwned(userId, id);
      // Cancelling a finished run changes nothing and writes no audit entry.
      if (!isActive(run.status)) return toDto(run, null);

      const entries = readEntries(run);
      const openJobIds = entries
        .filter((e) => !isTerminalEntry(e) && e.jobId !== undefined)
        .map((e) => e.jobId as string);
      const cancelled = entries.map<BackfillEntry>((e) =>
        isTerminalEntry(e) ? e : { ...e, state: 'cancelled', reasonCode: 'RUN_CANCELLED' },
      );

      // Stop starting new jobs first, then cancel the open job (R16.5).
      const updated = await prisma.$transaction(async (tx) => {
        const result = await tx.backfillRun.updateMany({
          where: { id: run.id, tenantKey: userId, status: { in: [...ACTIVE_STATUSES] } },
          data: {
            status: 'cancelled',
            finishedAt: new Date(),
            results: cancelled as unknown as Prisma.InputJsonValue,
            currentIndex: cancelled.length,
          },
        });
        if (result.count === 0) return false;
        await audit.log(
          {
            action: 'DIAG_BACKFILL_CANCELLED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey: userId,
              backfillRunId: run.id,
              connectionScopeId: run.connectionScopeId,
              iterationCount: entries.length,
            }),
          },
          tx,
        );
        return true;
      });

      if (updated) {
        for (const jobId of openJobIds) {
          try {
            await runner.cancel(userId, jobId);
          } catch (error) {
            if (!(error instanceof NotFoundError)) throw error;
          }
        }
      }
      return toDto(await findOwned(userId, id), null);
    },
  };

  /**
   * Starts the refresh for one Iteration. A published Snapshot that already
   * satisfies the request completes the entry without a job. Source failures
   * for this Iteration are recorded, not thrown, so the run continues (R16.2).
   */
  async function startIteration(
    userId: string,
    run: BackfillRun,
    entry: BackfillEntry,
  ): Promise<BackfillEntry> {
    try {
      const iterations = await discovery.listIterations(userId, run.connectionScopeId);
      const iteration = iterations.find((it) => it.id === entry.iterationId) ?? null;
      // A board with a retro point rule measures every Iteration at it; the
      // refresh falls back to the default moment (and says why) when it cannot.
      const retroRule = await hasRetroRule(userId, run.connectionScopeId);
      const result = await snapshots.requestRefresh(userId, {
        connectionScopeId: run.connectionScopeId,
        iteration,
        ...(retroRule ? { asOfMode: 'retro_point' as const } : {}),
        ...(entry.repull ? { repull: true } : {}),
      });
      const fallback = result.retroPointFallback;
      const retroPoint = retroRule
        ? { retroPoint: { used: fallback === undefined, ...(fallback ? { fallbackReason: fallback.code } : {}) } }
        : {};
      if ('snapshotId' in result) {
        return { ...entry, ...retroPoint, state: 'completed', snapshotId: result.snapshotId, requests: 0 };
      }
      // Tag the job with its run. Safe to repeat: the job id is stable.
      await prisma.extractionJob.updateMany({
        where: { id: result.jobId, tenantKey: userId },
        data: { backfillRunId: run.id },
      });
      return { ...entry, ...retroPoint, state: 'running', jobId: result.jobId };
    } catch (error) {
      const reasonCode = recordableReason(error);
      if (reasonCode === null) throw error;
      return { ...entry, state: 'failed', reasonCode };
    }
  }

  return service;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function activeRunError(activeRunId: string | undefined): BackfillRuleError {
  return new BackfillRuleError(
    'ACTIVE_RUN_EXISTS',
    'A backfill is already running for this board. Open it, or cancel it before starting another.',
    activeRunId === undefined ? {} : { activeRunId },
  );
}

/** Failures that belong to one Iteration; anything else is a real error. */
function recordableReason(error: unknown): string | null {
  if (error instanceof ConnectionNotReadyError) return 'CONNECTION_NOT_READY';
  if (error instanceof DiscoveryFailedError) return 'DISCOVERY_FAILED';
  if (error instanceof IterationRequiredError) return 'ITERATION_NOT_FOUND';
  if (error instanceof AsOfOutOfRangeError) return 'AS_OF_OUT_OF_RANGE';
  return null;
}

function isTerminalJob(state: string): state is JobOutcomeState {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

function totalOf(value: Prisma.JsonValue | null): number | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const total = (value as Record<string, unknown>).total;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : null;
}

function readEntries(run: BackfillRun): BackfillEntry[] {
  return Array.isArray(run.results) ? (run.results as unknown as BackfillEntry[]) : [];
}

function toCurrent(iterationId: string, progress: JobProgressDTO): BackfillCurrentJobDTO {
  return {
    iterationId,
    jobId: progress.jobId,
    state: progress.state,
    phase: progress.phase,
    pagesCompleted: progress.pagesCompleted,
    itemsRetrieved: progress.itemsRetrieved,
    resumeAt: progress.resumeAt,
    waitReason: progress.waitReason,
    requestCounts: progress.requestCounts,
  };
}

function toDto(run: BackfillRun, current: BackfillCurrentJobDTO | null): BackfillDTO {
  const entries = readEntries(run);
  return {
    id: run.id,
    connectionScopeId: run.connectionScopeId,
    status: run.status as BackfillStatus,
    total: entries.length,
    currentIndex: run.currentIndex,
    entries,
    createdAt: run.createdAt.toISOString(),
    finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
    current,
  };
}

export const backfillService = createBackfillService();
