import 'server-only';
import { createHash } from 'node:crypto';
import { Prisma, type ExtractionJob, type EvidenceSnapshot } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import {
  auditLogger as defaultAuditLogger,
  type AuditLogger,
  type PrismaTransactionClient,
} from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import { configurationService as defaultConfigurationService } from '@/lib/services/configurationService';
import type { ConfigurationService } from '@/lib/services/configurationService';
import { requestCounter as defaultRequestCounter } from '@/lib/services/requestCounter';
import type { RequestCounter } from '@/lib/services/requestCounter';
import { reconciles } from '@/lib/diagnostics/core/completeness';
import { selectAsOfTime } from '@/lib/diagnostics/core/asOfReconstructor';
import type {
  AsOfSelectionResult,
  AsOfSelectionNote,
} from '@/lib/diagnostics/core/asOfReconstructor';
import { loadRuleSet, RULE_SET_VERSION } from '@/lib/diagnostics/core/ruleSet';
import { evaluateEvidence } from '@/lib/diagnostics/core';
import { definitionHash } from '@/lib/diagnostics/core/definitionHash';
import { computeRetroPoint, RETRO_POINT_FAILURE_TEXT } from '@/lib/diagnostics/core/retroPoint';
import { workingCalendarFrom } from '@/lib/diagnostics/core/workingDays';
import { MEASURE_SET_VERSION_2 } from '@/lib/diagnostics/core/measures';
import {
  deriveRequestOptions,
  requestedFieldNames,
} from '@/lib/diagnostics/connectors/jira/requestOptions';
import { withDefaults } from '@/lib/validators/diagnostics';
import { normalize, type MalformedRecord } from '@/lib/diagnostics/core/normalizer';
import { resolveThresholds } from '@/lib/diagnostics/core/thresholdResolver';
import { computeContinuity, presentContinuityFlags, type ContinuityResult } from '@/lib/diagnostics/core/continuity';
import { basisFromBoard, loadPreviousBasis, loadThresholdContext } from '@/lib/services/snapshotBaseline';
import { classifyHistory } from '@/lib/diagnostics/core/pagination';
import {
  mapJiraChangelog,
  mapJiraIssue,
  type FieldIds,
  type SourceHistory,
  type SourceItem,
} from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import { pseudonymService } from '@/lib/services/pseudonymService';
import { deriveIterationGaps } from '@/lib/diagnostics/core/iterationGaps';
import { buildSourceLink } from '@/lib/diagnostics/sourceLink';
import { toSnapshotWorkItemData } from '@/lib/services/snapshotRows';
import type {
  CapabilityReport,
  CompletenessRecord,
  EvidenceInput,
  EvidenceOutput,
  HistoryState,
  IterationSummary,
  Measure,
  Observation,
  QualityState,
  ReasonCode,
  ResolvedThreshold,
  TeamConfiguration,
} from '@/lib/diagnostics/core/types';

/**
 * Snapshot_Service — refresh request handling (task 15.1).
 *
 * This file is the home of the three-stage Snapshot pipeline from the design's
 * `SnapshotService` interface: `requestRefresh` (enqueue a job or return the
 * already-published Snapshot), `buildAndStage` (NORMALIZE + CALCULATE, task
 * 15.5) and `publish` (atomic flip, task 15.6). ONLY `requestRefresh` is
 * implemented here; `buildAndStage` and `publish` are scaffolded so the later
 * tasks slot in without reshaping the factory.
 *
 * `requestRefresh` responsibilities (R11.1, R9.1-9.3, R9.11, R27.7-9, R32.1):
 *   - Single-Iteration validation. The caller must identify exactly one
 *     Iteration; a request that names none, or names one when several are
 *     active and none was chosen, is rejected with {@link IterationRequiredError}
 *     (R11.1 / Discovery R8.8). No job is created.
 *   - As_Of_Time resolution by reusing the pure core `selectAsOfTime`. An
 *     out-of-range selection (before Iteration start, after receipt, future
 *     Iteration, bad offset) becomes {@link AsOfOutOfRangeError} naming the
 *     violated bound (R9.1, R9.2, R9.3, R9.11). No job is created.
 *   - A deterministic idempotency hash over the inputs that define a Snapshot's
 *     identity (design: `sha256(tenantKey|connectionId|scopeId|iterationId|
 *     asOfIso|configVersion|ruleSetVersion)`), here as a stable sha256 hex over
 *     a canonical JSON of those components with sorted keys.
 *   - `INSERT … ON CONFLICT DO NOTHING` on `ExtractionJob` keyed by the partial
 *     unique index over OPEN states (`queued | running | waiting_rate_limit`),
 *     then a `SELECT` of the open row. Concurrent identical refreshes therefore
 *     collapse to exactly ONE open job (R27.7).
 *   - Returns the highest-revision PUBLISHED Snapshot for the hash when one
 *     exists and `repull` is not set (R27.8). `repull=true` always enqueues a
 *     new job (R27.8); the new revision is assigned later at publish under the
 *     unique `(idempotencyHash, revision)` constraint (R27.9).
 *   - Audits `DIAG_REFRESH_REQUESTED` (or `DIAG_REPULL_REQUESTED` for a re-pull)
 *     in the SAME transaction as the insert, so a failing audit insert rolls the
 *     enqueue back (R32.1, R32.7). NO source request is made here — this only
 *     enqueues; the Extraction_Job_Runner (task 15.2) performs all source I/O.
 *
 * Conventions (match `connectionService.ts` / `configurationService.ts`):
 *   - Factory `createSnapshotService(deps)` + singleton `snapshotService`,
 *     exported from `lib/services/index.ts`.
 *   - Tenant isolation: Tenant_Key equals the Facilitator's `userId`; every
 *     query filters by `tenantKey`, and a cross-tenant id is indistinguishable
 *     from a missing one (R32.2, R32.3, R32.6).
 *   - All raw SQL uses Prisma tagged-template parameterisation (`${value}`
 *     placeholders); no value is concatenated into SQL. Identifiers are the
 *     Prisma model field names, double-quoted exactly as declared.
 *
 * Requirements: 11.1, 9.1, 9.2, 9.3, 9.11, 27.7, 27.8, 27.9, 32.1.
 */

// ---------------------------------------------------------------------------
// Input and result shapes
// ---------------------------------------------------------------------------

/**
 * Input to {@link SnapshotService.requestRefresh}.
 *
 * The route-level `RefreshInput` (`lib/validators/diagnostics.ts`) carries only
 * `{ iterationId, asOf?, repull? }`; this service input is a superset because
 * `requestRefresh` must resolve the As_Of_Time WITHOUT making a source request
 * (R9.1-9.3). The refresh route (task 15.9) resolves the chosen Iteration from
 * Discovery and the Connection_Scope ids it already owns, then passes them here.
 * No value in this input reaches the source; it only drives selection and the
 * identity hash.
 */
export interface RefreshInput {
  /** Connection_Scope the refresh targets; tenant-checked before any write. */
  connectionScopeId: string;
  /**
   * The single Iteration to reconstruct. When the caller cannot narrow the
   * active Iterations down to one it leaves this empty, which is rejected with
   * {@link IterationRequiredError} (R11.1).
   */
  iteration: IterationSummary | null;
  /** Optional explicit As_Of_Time, UTC ISO 8601 with offset (R9.11). */
  asOf?: string;
  /**
   * `retro_point`: measure at the board's retro point (flow-experiment-support
   * R23) when its configuration has a rule. When the moment is not reached yet
   * or cannot be computed, the default As_Of applies and the reason is returned
   * in `retroPointFallback`.
   */
  asOfMode?: 'retro_point';
  /** Re-pull: always enqueue a fresh job even when a published Snapshot exists. */
  repull?: boolean;
  /**
   * UTC request receipt time; the upper bound for any As_Of_Time (R9.3, R9.11).
   * Supplied by the caller (never read from a clock here) so the selection is
   * deterministic and testable. Defaults to `new Date()` at the boundary.
   */
  receivedAt?: Date;
}

/** `requestRefresh` either enqueued a job or resolved an existing Snapshot. */
export type RefreshResult = ({ jobId: string } | { snapshotId: string }) & {
  /** Present only when `asOfMode: 'retro_point'` was asked for but the default As_Of applied. */
  retroPointFallback?: RetroPointFallback;
};
export type RetroPointFallbackCode =
  | 'RETRO_POINT_NOT_REACHED'
  | 'RETRO_POINT_BEFORE_ITERATION_START'
  | 'RETRO_POINT_NOT_COMPUTABLE';
export interface RetroPointFallback {
  code: RetroPointFallbackCode;
  /** Plain words for the UI. */
  message: string;
}

/** The seven hash components that define a Snapshot's identity (design). */
interface IdempotencyComponents {
  tenantKey: string;
  connectionId: string;
  connectionScopeId: string;
  iterationId: string;
  asOfIso: string;
  configVersion: number;
  ruleSetVersion: string;
  /** Measure_Set_Version the Snapshot is built with (R13.3). */
  measureSetVersion: number;
  /** Definition_Hash of the configuration, after defaults (R13.3, R14.1). */
  definitionHash: string;
}

// ---------------------------------------------------------------------------
// Typed domain errors (routes in task 15.9 map these to HTTP)
// ---------------------------------------------------------------------------

/**
 * The refresh request did not identify exactly one Iteration (R11.1, R8.8).
 * No Extraction_Job is created. Routes return 400 `ITERATION_REQUIRED`.
 */
export class IterationRequiredError extends Error {
  readonly code = 'ITERATION_REQUIRED' as const;
  constructor() {
    super('Exactly one Iteration must be selected for an evidence refresh');
    this.name = 'IterationRequiredError';
  }
}

/** Which As_Of_Time bound a refresh request violated (R9.11). */
export type AsOfBound =
  | 'FUTURE_ITERATION'
  | 'AS_OF_BEFORE_ITERATION_START'
  | 'AS_OF_AFTER_RECEIPT'
  | 'INVALID_OFFSET';

/**
 * The requested (or computed) As_Of_Time fell outside the permitted range
 * (R9.11). Carries the specific bound that was violated and a message naming it.
 * No Extraction_Job is created. Routes return 400 `AS_OF_OUT_OF_RANGE`.
 */
export class AsOfOutOfRangeError extends Error {
  readonly code = 'AS_OF_OUT_OF_RANGE' as const;
  readonly bound: AsOfBound;
  constructor(bound: AsOfBound, message: string) {
    super(message);
    this.name = 'AsOfOutOfRangeError';
    this.bound = bound;
  }
}

/**
 * Which publication precondition a staged Snapshot failed (R27.1, R27.11). Each
 * value is the reason code the PUBLISH phase writes onto the failed
 * Extraction_Job (design step 2: `PUBLISH_PRECONDITION_LEDGER | _COMPLETENESS |
 * _REFERENCES`):
 *   - `PUBLISH_PRECONDITION_LEDGER`       — a Page_Ledger entry is still pending
 *     / not in a terminal `completed | failed` state (R27.1a).
 *   - `PUBLISH_PRECONDITION_COMPLETENESS` — the Completeness_Record does not
 *     reconcile, or `items_total` does not equal the staged distinct Work_Item
 *     count (R27.1b).
 *   - `PUBLISH_PRECONDITION_REFERENCES`   — a staged Measure / Observation /
 *     Quality_Issue references a Work_Item, Measure or Rule_Version that is not
 *     staged in the same Snapshot (R27.1c).
 */
export type PublishPreconditionCode =
  | 'PUBLISH_PRECONDITION_LEDGER'
  | 'PUBLISH_PRECONDITION_COMPLETENESS'
  | 'PUBLISH_PRECONDITION_REFERENCES';

/**
 * A publication precondition (R27.1) was not met after every Page_Ledger entry
 * reached a terminal state. No Evidence_Snapshot is published and the staged
 * records stay invisible. The PUBLISH phase body (task 15.3/15.2 seam) catches
 * this and marks the Extraction_Job `failed` with {@link code} as the reason
 * code (R27.11); the message names the unmet condition.
 */
export class PublishPreconditionError extends Error {
  readonly code: PublishPreconditionCode;
  constructor(code: PublishPreconditionCode, message: string) {
    super(message);
    this.name = 'PublishPreconditionError';
    this.code = code;
  }
}

/**
 * An attempt to mutate a published / frozen Evidence_Snapshot through the
 * Snapshot_Service (R27.5). The DB immutability triggers (P0001 SNAPSHOT_FROZEN,
 * `diagnostics_evidence_engine_raw.sql`) enforce this at the row level; this
 * app-level guard refuses first so the service never issues a doomed write and
 * surfaces a typed `SNAPSHOT_FROZEN` to the caller.
 */
export class SnapshotFrozenError extends Error {
  readonly code = 'SNAPSHOT_FROZEN' as const;
  constructor(message = 'The Evidence_Snapshot is published and frozen; it cannot be modified') {
    super(message);
    this.name = 'SnapshotFrozenError';
  }
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface SnapshotService {
  /**
   * Enqueues an Extraction_Job for a Snapshot, or returns the existing
   * published Snapshot. Makes NO source request. One open job per identity hash
   * under concurrency (R27.7); the published Snapshot is returned unless
   * `repull` is set (R27.8).
   */
  requestRefresh(userId: string, input: RefreshInput): Promise<RefreshResult>;
  /** NORMALIZE + CALCULATE staging — implemented in task 15.5. */
  buildAndStage(jobId: string): Promise<void>;
  /** Atomic publish flip — implemented in task 15.6. */
  publish(jobId: string): Promise<string>;
  /**
   * Re-evaluates a published Snapshot's stored Raw_Payloads under the CURRENT
   * Team_Configuration, with no source request (flow-experiment-support R13.5).
   * Enqueues a `restage` job that starts at NORMALIZE; publishing it creates a
   * new revision and never alters the published row. Concurrent requests for the
   * same identity collapse to one open job. Throws {@link RestageUnavailableError}
   * when a re-pull is required instead.
   */
  restage(userId: string, snapshotId: string): Promise<{ jobId: string }>;
  /**
   * Published Snapshots of a Connection_Scope, the latest revision per
   * Iteration, ascending by Iteration start, with iteration gaps derived on read
   * (R28.7). `closedIterations` is the scope's closed Iterations when the caller
   * could load them, or `null` when it could not (gaps are then not derived).
   * Reads stored data only; a failed job never removes an earlier Snapshot.
   */
  list(
    userId: string,
    connectionScopeId: string,
    closedIterations?: readonly IterationSummary[] | null,
  ): Promise<SnapshotListDTO>;
  /**
   * One Work_Item of a published Snapshot. Assignee and actor display names are
   * included ONLY when `prepare` is true and the caller owns the Snapshot
   * (R26.7); the Pseudonymous_Account_Reference is never returned.
   */
  itemDetail(
    userId: string,
    snapshotId: string,
    sourceId: string,
    options?: { prepare?: boolean },
  ): Promise<ItemDetailDTO>;
  /**
   * Appends an Annotation to a published Snapshot (R28.8). Append-only: the
   * Snapshot row is untouched. Audit metadata carries identifiers only, never
   * the text (R32.8).
   */
  annotate(userId: string, snapshotId: string, text: string): Promise<AnnotationDTO>;
  /** Annotations of a published Snapshot, oldest first. */
  listAnnotations(userId: string, snapshotId: string): Promise<AnnotationDTO[]>;
}

/** One entry of the Snapshot series. No people, no payload. */
export interface SnapshotSummaryDTO {
  id: string;
  iterationId: string;
  iterationName: string;
  iterationStart: string | null;
  /** Planned end of the Iteration as stored on the Snapshot; null when unknown. */
  iterationEnd: string | null;
  revision: number | null;
  asOf: string;
  /** How the As_Of_Time was chosen: "retro_point", "completion", "now", … */
  asOfMode: string;
  /** Business timezone of the Snapshot's configuration, when readable. */
  timezone: string | null;
  qualityState: string;
  continuityFlags: string[];
  publishedAt: string | null;
  /** Closed Iterations with no published Snapshot between the previous entry and this one. */
  gapBefore: { id: string; name: string }[] | null;
}

export interface SnapshotListDTO {
  snapshots: SnapshotSummaryDTO[];
  /** False when the closed Iterations could not be loaded; gaps are then unknown. */
  gapsAvailable: boolean;
}

export interface ItemDetailDTO {
  sourceId: string;
  /** WorkItem without assignee. */
  data: Record<string, unknown>;
  results: unknown;
  sourceLink: string | null;
  events: { eventId: string; seq: number; data: Record<string, unknown> }[];
  /** Present only for the owner with `prepare=true`. Display names only. */
  people?: {
    assignee: { displayName: string } | null;
    actors: { eventId: string; displayName: string }[];
  };
}

export interface AnnotationDTO {
  id: string;
  snapshotId: string;
  text: string;
  createdAt: string;
}

/** The annotation table is not available yet (schema change not applied). */
export class AnnotationsUnavailableError extends Error {
  readonly code = 'ANNOTATIONS_UNAVAILABLE' as const;
  constructor() {
    super('Annotations are not available yet. The database update for annotations has not been applied.');
    this.name = 'AnnotationsUnavailableError';
  }
}

/** Prisma "table does not exist" (P2021) or Postgres undefined_table (42P01). */
function isMissingTableError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2021') return true;
    const meta = error.meta as { code?: unknown } | undefined;
    return meta?.code === '42P01';
  }
  return false;
}

/**
 * Annotation counts per Snapshot, for deriving MANUAL on read (R28.8). A
 * database without the annotation table yields no counts (no MANUAL) rather
 * than failing the read.
 */
export async function countAnnotationsBySnapshot(
  tenantKey: string,
  snapshotIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (snapshotIds.length === 0) return counts;
  try {
    // Annotations are few per Snapshot, so ids are counted in memory.
    const rows = await prisma.snapshotAnnotation.findMany({
      where: { tenantKey, snapshotId: { in: [...snapshotIds] } },
      select: { snapshotId: true },
    });
    for (const row of rows ?? []) counts.set(row.snapshotId, (counts.get(row.snapshotId) ?? 0) + 1);
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }
  return counts;
}

/** Display name from a stored PersonContext; the reference is deliberately never read. */
function personDisplayName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const name = (value as { displayName?: unknown }).displayName;
  return typeof name === 'string' && name.trim() ? name : null;
}

/** Why a restage cannot run and a re-pull is required (R13.5). */
export type RestageUnavailableReason = 'PAYLOADS_PURGED' | 'FIELD_NOT_RETRIEVED' | 'NO_SOURCE_JOB';

/**
 * A restage is not possible: the Raw_Payloads were purged, or a field the
 * current definitions need was never requested. The message tells the
 * Facilitator that a re-pull is required.
 */
export class RestageUnavailableError extends Error {
  readonly code = 'RESTAGE_UNAVAILABLE' as const;
  readonly reason: RestageUnavailableReason;
  constructor(reason: RestageUnavailableReason, detail?: string) {
    super(
      `A re-pull is required: ${
        reason === 'PAYLOADS_PURGED'
          ? 'the stored source data has been removed'
          : reason === 'FIELD_NOT_RETRIEVED'
            ? `the current definitions need data that was not retrieved${detail ? ` (${detail})` : ''}`
            : 'the original extraction is not available'
      }.`,
    );
    this.name = 'RestageUnavailableError';
    this.reason = reason;
  }
}

export interface SnapshotServiceDeps {
  auditLogger?: AuditLogger;
  /** Configuration_Service used to read the current Team_Configuration version. */
  configurationService?: Pick<ConfigurationService, 'current'>;
  /** Rule-set version folded into the identity hash; injectable for tests. */
  ruleSetVersion?: string;
  /** Per-job request counter; `finalizeToJob` is called in the publish tx (R12.13). */
  requestCounter?: Pick<RequestCounter, 'finalizeToJob'>;
}

/** Open (non-terminal) Extraction_Job states, mirroring the partial unique index. */
const OPEN_JOB_STATES = ['queued', 'running', 'waiting_rate_limit'] as const;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createSnapshotService(deps: SnapshotServiceDeps = {}): SnapshotService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const configuration = deps.configurationService ?? defaultConfigurationService;
  const ruleSetVersion = deps.ruleSetVersion ?? RULE_SET_VERSION;
  const counter = deps.requestCounter ?? defaultRequestCounter;

  return {
    async requestRefresh(userId: string, input: RefreshInput): Promise<RefreshResult> {
      const tenantKey = userId;
      const receivedAt = input.receivedAt ?? new Date();

      // R11.1 / R8.8: a request that does not identify exactly one Iteration is
      // rejected before any read or write. The caller resolves the single
      // Iteration from Discovery; a missing one lands here.
      const iteration = input.iteration;
      if (iteration === null || !iteration.id) throw new IterationRequiredError();

      // R32.6: the Connection_Scope must belong to the Facilitator and be live.
      // A missing/cross-tenant/deleted scope is an indistinguishable not-found,
      // with no job created. We read the connectionId from the same row so the
      // hash and the job carry the owning Connection (R27.7).
      const scope = await prisma.connectionScope.findFirst({
        where: { id: input.connectionScopeId, tenantKey, isDeleted: false },
        select: { id: true, connectionId: true },
      });
      if (!scope) throw new NotFoundError();

      // Current Team_Configuration version for the scope. `current` throws
      // NotFoundError when no version exists; a refresh needs a configuration.
      const currentConfig = await configuration.current(userId, scope.id);
      const configVersion = currentConfig.version;
      const offsetMinutes = currentConfig.config.asOfOffsetMinutes;

      // R9.1-9.3, R9.11: resolve the As_Of_Time with the pure core selector.
      // No clock and no source request — all instants are supplied.
      let retroPointFallback: RetroPointFallback | undefined;
      let retroAsOf: string | undefined;
      const retroRule = currentConfig.config.retroPoint;
      if (input.asOfMode === 'retro_point' && input.asOf === undefined) {
        // Without a rule the request is an ordinary one: no fallback to report.
        if (retroRule) {
          const plannedEndMs = iteration.endTime ? Date.parse(iteration.endTime) : Number.NaN;
          const startMs = iteration.startTime ? Date.parse(iteration.startTime) : Number.NaN;
          const computed = computeRetroPoint({
            rule: retroRule,
            plannedEndMs,
            sprintStartMs: Number.isNaN(startMs) ? null : startMs,
            calendar: workingCalendarFrom(withDefaults(currentConfig.config as unknown as Parameters<typeof withDefaults>[0])),
          });
          if (!computed.ok) {
            retroPointFallback = {
              code: computed.reason === 'BEFORE_SPRINT_START' ? 'RETRO_POINT_BEFORE_ITERATION_START' : 'RETRO_POINT_NOT_COMPUTABLE',
              message: `${RETRO_POINT_FAILURE_TEXT[computed.reason]}; measured at the default moment`,
            };
          } else if (computed.asOfMs > receivedAt.getTime()) {
            retroPointFallback = { code: 'RETRO_POINT_NOT_REACHED', message: 'Retro point not reached yet; measured now' };
          } else {
            retroAsOf = new Date(computed.asOfMs).toISOString();
          }
        }
      }
      const selection = resolveAsOf(iteration, offsetMinutes, retroAsOf ?? input.asOf, receivedAt);
      if (!selection.ok) {
        throw new AsOfOutOfRangeError(selection.code, selection.message);
      }
      const asOfDate = new Date(selection.asOf);
      const asOfIso = asOfDate.toISOString();
      const asOfMode = retroAsOf !== undefined ? 'retro_point' : asOfModeFor(selection, offsetMinutes);

      // Deterministic identity hash over the seven components (design).
      const idempotencyHash = computeIdempotencyHash({
        tenantKey,
        connectionId: scope.connectionId,
        connectionScopeId: scope.id,
        iterationId: iteration.id,
        asOfIso,
        configVersion,
        ruleSetVersion,
        measureSetVersion: MEASURE_SET_VERSION_2,
        definitionHash: hashDefinitions(currentConfig.config as TeamConfiguration),
      });

      // R27.8: unless re-pulling, return the highest-revision PUBLISHED Snapshot
      // for this identity if one already exists. No job is enqueued.
      if (!input.repull) {
        const published = await findPublishedSnapshot(tenantKey, idempotencyHash);
        if (published) return { snapshotId: published.id, ...(retroPointFallback ? { retroPointFallback } : {}) };
      }

      // Enqueue: INSERT … ON CONFLICT DO NOTHING on the partial unique index over
      // open states, then SELECT the open row — all in one transaction together
      // with the audit entry (R27.7, R32.1, R32.7). Concurrent identical
      // refreshes collapse to one open job: the loser's insert is a no-op and it
      // SELECTs the winner's row.
      const action = input.repull ? 'DIAG_REPULL_REQUESTED' : 'DIAG_REFRESH_REQUESTED';

      const job = await prisma.$transaction(async (tx) => {
        await insertJobIfAbsent(tx, {
          tenantKey,
          connectionId: scope.connectionId,
          connectionScopeId: scope.id,
          iterationId: iteration.id,
          asOf: asOfDate,
          asOfMode,
          configVersion,
          ruleSetVersion,
          idempotencyHash,
          repull: input.repull === true,
        });

        const open = await selectOpenJob(tx, tenantKey, idempotencyHash);
        if (!open) {
          // Defensive: the row we just inserted (or a concurrent one) must be
          // open. A null here means a terminal state raced in; surface it rather
          // than returning a half-formed result.
          throw new Error('Failed to locate the open Extraction_Job after insert');
        }

        await audit.log(
          {
            action,
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey,
              connectionId: scope.connectionId,
              connectionScopeId: scope.id,
              extractionJobId: open.id,
              iterationId: iteration.id,
              configurationVersion: configVersion,
              asOf: asOfDate,
            }),
          },
          tx,
        );

        return open;
      });

      return { jobId: job.id, ...(retroPointFallback ? { retroPointFallback } : {}) };
    },

    async restage(userId: string, snapshotId: string): Promise<{ jobId: string }> {
      const tenantKey = userId;

      // Tenant-filtered; a foreign or unpublished id is an indistinguishable not-found.
      const snapshot = await prisma.evidenceSnapshot.findFirst({
        where: { id: snapshotId, tenantKey, status: 'published' },
        select: { jobId: true, connectionScopeId: true },
      });
      if (!snapshot) throw new NotFoundError();

      // The extraction that holds the Raw_Payloads: a restage of a restage reads
      // the original job's payloads.
      const published = await prisma.extractionJob.findFirst({
        where: { id: snapshot.jobId, tenantKey },
      });
      if (!published) throw new RestageUnavailableError('NO_SOURCE_JOB');
      const rootJob =
        published.sourceJobId !== null
          ? await prisma.extractionJob.findFirst({ where: { id: published.sourceJobId, tenantKey } })
          : published;
      const cursor = (rootJob?.phaseCursor as unknown as StoredPhaseCursor | null) ?? null;
      if (!rootJob || !cursor || !cursor.iteration) throw new RestageUnavailableError('NO_SOURCE_JOB');

      const scope = await prisma.connectionScope.findFirst({
        where: { id: snapshot.connectionScopeId, tenantKey, isDeleted: false },
        select: { id: true, connectionId: true },
      });
      if (!scope) throw new NotFoundError();

      // Payloads must still exist: every completed page needs its stored body.
      const purged = await prisma.pageLedgerEntry.count({
        where: { jobId: rootJob.id, tenantKey, status: 'completed', payload: null },
      });
      if (purged > 0) throw new RestageUnavailableError('PAYLOADS_PURGED');

      // The restage runs under the CURRENT configuration (R13.5).
      const currentConfig = await configuration.current(userId, scope.id);
      const config = currentConfig.config as TeamConfiguration;

      // Fields the definitions need that the original job never requested. Item
      // links are not required: without them clone detection reports not-run.
      const retrieved = new Set(asStringArray((rootJob.requestedFields as Prisma.JsonValue | null) ?? null));
      const needed = requestedFieldNames(
        deriveRequestOptions(config, cursor.fields?.blockerCategoryFieldId ?? null),
      ).filter((name) => name !== 'issuelinks' || config.excludeClonedItems === true);
      const missing = needed.filter((name) => !retrieved.has(name));
      if (missing.length > 0) throw new RestageUnavailableError('FIELD_NOT_RETRIEVED', missing.join(', '));

      const idempotencyHash = computeIdempotencyHash({
        tenantKey,
        connectionId: scope.connectionId,
        connectionScopeId: scope.id,
        iterationId: rootJob.iterationId,
        asOfIso: rootJob.asOf.toISOString(),
        configVersion: currentConfig.version,
        ruleSetVersion,
        measureSetVersion: MEASURE_SET_VERSION_2,
        definitionHash: hashDefinitions(config),
      });

      const job = await prisma.$transaction(async (tx) => {
        await insertJobIfAbsent(tx, {
          tenantKey,
          connectionId: scope.connectionId,
          connectionScopeId: scope.id,
          iterationId: rootJob.iterationId,
          asOf: rootJob.asOf,
          asOfMode: rootJob.asOfMode,
          configVersion: currentConfig.version,
          ruleSetVersion,
          idempotencyHash,
          repull: false,
          restage: {
            sourceJobId: rootJob.id,
            phaseCursor: cursor,
            requestedFields: [...retrieved].sort(),
          },
        });
        const open = await selectOpenJob(tx, tenantKey, idempotencyHash);
        if (!open) throw new Error('Failed to locate the open Extraction_Job after insert');

        await audit.log(
          {
            action: 'DIAG_REFRESH_REQUESTED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey,
              connectionId: scope.connectionId,
              connectionScopeId: scope.id,
              extractionJobId: open.id,
              iterationId: rootJob.iterationId,
              configurationVersion: currentConfig.version,
              asOf: rootJob.asOf,
            }),
          },
          tx,
        );
        return open;
      });
      return { jobId: job.id };
    },

    async list(userId, connectionScopeId, closedIterations = null): Promise<SnapshotListDTO> {
      const tenantKey = userId;
      const scope = await prisma.connectionScope.findFirst({
        where: { id: connectionScopeId, tenantKey, isDeleted: false },
        select: { id: true },
      });
      if (!scope) throw new NotFoundError();

      // Published only: staged rows and failed jobs never appear, and earlier
      // published Snapshots stay listed whatever later jobs did (R29.12).
      const rows = await prisma.evidenceSnapshot.findMany({
        where: { connectionScopeId: scope.id, tenantKey, status: 'published' },
        orderBy: [{ iterationStart: 'asc' }, { revision: 'desc' }],
        select: {
          id: true,
          iterationId: true,
          iterationStart: true,
          iteration: true,
          revision: true,
          asOf: true,
          asOfMode: true,
          config: true,
          qualityState: true,
          continuityFlags: true,
          publishedAt: true,
        },
      });

      // Latest revision per Iteration; a retro-point Snapshot wins over any other mode.
      const latest = new Map<string, (typeof rows)[number]>();
      const rank = (r: (typeof rows)[number]): number => (r.asOfMode === 'retro_point' ? 1 : 0);
      for (const row of rows) {
        const current = latest.get(row.iterationId);
        if (
          !current ||
          rank(row) > rank(current) ||
          (rank(row) === rank(current) && (row.revision ?? 0) > (current.revision ?? 0))
        ) {
          latest.set(row.iterationId, row);
        }
      }
      const series = [...latest.values()].sort(
        (a, b) =>
          (a.iterationStart?.getTime() ?? Number.NEGATIVE_INFINITY) -
            (b.iterationStart?.getTime() ?? Number.NEGATIVE_INFINITY) ||
          a.iterationId.localeCompare(b.iterationId),
      );

      const gapsAvailable = closedIterations !== null;
      const gapByIteration = new Map<string, { id: string; name: string }[]>();
      if (closedIterations) {
        const gaps = deriveIterationGaps(
          series.map((s) => ({ iterationId: s.iterationId, startMs: s.iterationStart?.getTime() ?? null })),
          closedIterations
            .filter((it) => it.state === 'closed')
            .map((it) => ({
              id: it.id,
              name: it.name,
              startMs: it.startTime ? Date.parse(it.startTime) : null,
            }))
            .map((it) => ({ ...it, startMs: Number.isNaN(it.startMs) ? null : it.startMs })),
        );
        for (const gap of gaps) gapByIteration.set(gap.beforeIterationId, gap.missing);
      }

      const annotationCounts = await countAnnotationsBySnapshot(
        tenantKey,
        series.map((s) => s.id),
      );

      return {
        gapsAvailable,
        snapshots: series.map((s) => {
          const iteration = (s.iteration ?? {}) as { name?: unknown; endTime?: unknown };
          const zone = (s.config as { timezone?: unknown } | null)?.timezone;
          return {
            id: s.id,
            iterationId: s.iterationId,
            iterationName: typeof iteration.name === 'string' ? iteration.name : s.iterationId,
            iterationStart: s.iterationStart ? s.iterationStart.toISOString() : null,
            iterationEnd: typeof iteration.endTime === 'string' ? iteration.endTime : null,
            revision: s.revision,
            asOf: s.asOf.toISOString(),
            asOfMode: s.asOfMode,
            timezone: typeof zone === 'string' ? zone : null,
            qualityState: s.qualityState,
            continuityFlags: presentContinuityFlags(s.continuityFlags, annotationCounts.get(s.id) ?? 0),
            publishedAt: s.publishedAt ? s.publishedAt.toISOString() : null,
            gapBefore: gapByIteration.get(s.iterationId) ?? null,
          };
        }),
      };
    },

    async itemDetail(userId, snapshotId, sourceId, options = {}): Promise<ItemDetailDTO> {
      const tenantKey = userId;
      // Ownership is part of the WHERE: a foreign Snapshot is the same not-found
      // as a missing one, so another caller can never reach the people branch
      // (R26.7, R32.6).
      const snapshot = await prisma.evidenceSnapshot.findFirst({
        where: { id: snapshotId, tenantKey, status: 'published' },
        select: {
          id: true,
          connectionScope: { select: { connection: { select: { siteUrl: true } } } },
        },
      });
      if (!snapshot) throw new NotFoundError();

      // The people columns are NOT in these selects; they are read below only
      // for the owner's Preparation_View request.
      const item = await prisma.snapshotWorkItem.findFirst({
        where: { snapshotId: snapshot.id, tenantKey, sourceId },
        select: { sourceId: true, data: true, results: true },
      });
      if (!item) throw new NotFoundError();

      const events = await prisma.snapshotFlowEvent.findMany({
        where: { snapshotId: snapshot.id, tenantKey, workItemSourceId: sourceId },
        orderBy: { seq: 'asc' },
        select: { eventId: true, seq: true, data: true },
      });

      const data = (item.data ?? {}) as Record<string, unknown>;
      const storedLink = typeof data.sourceLink === 'string' && data.sourceLink.length > 0 ? data.sourceLink : null;
      const dto: ItemDetailDTO = {
        sourceId: item.sourceId,
        data,
        results: item.results,
        sourceLink: storedLink ?? buildSourceLink(snapshot.connectionScope?.connection?.siteUrl ?? null, data.key),
        events: events.map((e) => ({
          eventId: e.eventId,
          seq: e.seq,
          data: (e.data ?? {}) as Record<string, unknown>,
        })),
      };

      if (options.prepare !== true) return dto;

      const [assigneeRow, actorRows] = await Promise.all([
        prisma.snapshotWorkItem.findFirst({
          where: { snapshotId: snapshot.id, tenantKey, sourceId },
          select: { assignee: true },
        }),
        prisma.snapshotFlowEvent.findMany({
          where: { snapshotId: snapshot.id, tenantKey, workItemSourceId: sourceId },
          orderBy: { seq: 'asc' },
          select: { eventId: true, actor: true },
        }),
      ]);
      const assigneeName = personDisplayName(assigneeRow?.assignee);
      dto.people = {
        assignee: assigneeName ? { displayName: assigneeName } : null,
        actors: actorRows.flatMap((row) => {
          const name = personDisplayName(row.actor);
          return name ? [{ eventId: row.eventId, displayName: name }] : [];
        }),
      };
      return dto;
    },

    async annotate(userId, snapshotId, text): Promise<AnnotationDTO> {
      const tenantKey = userId;
      const snapshot = await prisma.evidenceSnapshot.findFirst({
        where: { id: snapshotId, tenantKey, status: 'published' },
        select: { id: true, connectionScopeId: true, iterationId: true },
      });
      if (!snapshot) throw new NotFoundError();

      try {
        return await prisma.$transaction(async (tx) => {
          // Append-only: a new row in its own table; the frozen Snapshot is not touched.
          const row = await tx.snapshotAnnotation.create({
            data: { snapshotId: snapshot.id, tenantKey, authorId: userId, text },
            select: { id: true, snapshotId: true, text: true, createdAt: true },
          });
          // Identifiers only; the text never reaches the audit log (R32.8).
          await audit.log(
            {
              action: 'DIAG_ANNOTATION_CREATED',
              actor: userId,
              metadata: buildAuditMetadata({
                tenantKey,
                connectionScopeId: snapshot.connectionScopeId,
                evidenceSnapshotId: snapshot.id,
                iterationId: snapshot.iterationId,
                annotationId: row.id,
              }),
            },
            tx,
          );
          return { id: row.id, snapshotId: row.snapshotId, text: row.text, createdAt: row.createdAt.toISOString() };
        });
      } catch (error) {
        if (isMissingTableError(error)) throw new AnnotationsUnavailableError();
        throw error;
      }
    },

    async listAnnotations(userId, snapshotId): Promise<AnnotationDTO[]> {
      const tenantKey = userId;
      const snapshot = await prisma.evidenceSnapshot.findFirst({
        where: { id: snapshotId, tenantKey, status: 'published' },
        select: { id: true },
      });
      if (!snapshot) throw new NotFoundError();
      try {
        const rows = await prisma.snapshotAnnotation.findMany({
          where: { snapshotId: snapshot.id, tenantKey },
          orderBy: { createdAt: 'asc' },
          select: { id: true, snapshotId: true, text: true, createdAt: true },
        });
        return rows.map((r) => ({
          id: r.id,
          snapshotId: r.snapshotId,
          text: r.text,
          createdAt: r.createdAt.toISOString(),
        }));
      } catch (error) {
        if (isMissingTableError(error)) throw new AnnotationsUnavailableError();
        throw error;
      }
    },

    // ---- Scaffolded members (later tasks) ---------------------------------

    async buildAndStage(jobId: string): Promise<void> {
      // Task 15.5: NORMALIZE + CALCULATE (R27.3, R27.4, R15.1, R23.9, R26.6,
      // R32.4). Reads ONLY stored payloads for the job — no source request —
      // reconstructs the neutral SourceItems/SourceHistories via the Jira
      // mapper, normalizes them, runs the composed pure `evaluateEvidence`, and
      // writes a `status='staged'` EvidenceSnapshot plus every child row with
      // `createMany`. Staged rows are invisible to every reader (which all
      // filter `status='published'`), so a re-stage can replace them freely;
      // only the atomic publish (task 15.6) ever makes a Snapshot visible.

      // --- Load the job (identity, As_Of, config/rule/connector versions) ----
      const job = await prisma.extractionJob.findUnique({ where: { id: jobId } });
      if (!job) throw new NotFoundError();
      const tenantKey = job.tenantKey;

      // The resolved DISCOVER cursor: board/status config, capability report,
      // resolved fields, the selected Iteration and the earlier Iteration IDs.
      // Everything NORMALIZE/CALCULATE needs beyond the stored payloads.
      const cursor = (job.phaseCursor as unknown as StoredPhaseCursor | null) ?? null;
      if (!cursor || !cursor.iteration) {
        // DISCOVER never completed — there is nothing to stage. This is a
        // precondition the runner/publish (task 15.6) surfaces; here we refuse
        // rather than write an empty Snapshot.
        throw new Error('buildAndStage: job has no resolved DISCOVER cursor');
      }

      // The frozen Team_Configuration is the exact version named by the job
      // (R23.9, R27.4), NOT the current head. Read the versioned row directly.
      const configRow = await prisma.teamConfigurationVersion.findFirst({
        where: {
          tenantKey,
          connectionScopeId: job.connectionScopeId,
          version: job.configVersion,
        },
        select: { config: true, version: true },
      });
      if (!configRow) throw new Error('buildAndStage: frozen configuration version not found');
      const config = configRow.config as unknown as TeamConfiguration;

      // Connector version recorded on the Snapshot (R27.4). Read from the pure
      // adapter port; building it needs only a pseudonymiser, no credentials.
      const connectorVersion = connectorVersionFor(tenantKey);

      // --- Read ONLY stored payloads (R27.3) --------------------------------
      // Every completed PageLedgerEntry for the job with its RawPayload body.
      const ledgerRows = await prisma.pageLedgerEntry.findMany({
        // A restage reads the original job's Raw_Payloads (R13.4); no source request.
        where: { jobId: job.sourceJobId ?? jobId, tenantKey },
        orderBy: [{ sequenceKey: 'asc' }, { pageIndex: 'asc' }],
        select: {
          phase: true,
          sequenceKey: true,
          pageIndex: true,
          status: true,
          responseCursor: true,
          failureCode: true,
          itemSet: true,
          payload: { select: { body: true } },
        },
      });

      // Field IDs resolved in DISCOVER, in the mapper's neutral shape.
      const fieldIds: FieldIds = {
        iterationFieldId: cursor.fields?.iterationFieldId ?? null,
        flaggedFieldId: cursor.fields?.blockingFieldId ?? null,
        blockerCategoryFieldId: cursor.fields?.blockerCategoryFieldId ?? null,
      };
      const pseudonymize = (raw: string): string => pseudonymService.ref(tenantKey, raw);

      // --- NORMALIZE: stored payloads → neutral records → Work/Flow ---------
      const { items, histories, historyState, reasonCodes } = reconstructSources(
        ledgerRows,
        fieldIds,
        pseudonymize,
        // Only the candidates the supplementary pass KEPT (under the cap) are
        // Work_Items; the rest of the page the cap stopped on were never given a
        // changelog, so they must not enter the Snapshot with unknown membership.
        cursor.supplementaryIds ? new Set(cursor.supplementaryIds) : undefined,
      );

      const normalized = normalize({ items, histories, config });

      // --- CALCULATE: compose the pure evidence pipeline (R26.6 strips people)
      // Advanced Threshold_Sources read only earlier PUBLISHED Snapshots of the
      // same Scope (R23.2); no source request is made. The result is frozen on
      // the Snapshot and never recomputed (R23.10).
      const thresholdContext = await loadThresholdContext({
        tenantKey,
        connectionScopeId: job.connectionScopeId,
        iteration: cursor.iteration,
        cursorIterations: cursor.earlierIterations,
        config,
      });
      const thresholds: ResolvedThreshold[] = resolveThresholds(config, thresholdContext);
      const ruleSet = loadRuleSet().descriptor;
      const capabilityReport: CapabilityReport = cursor.capabilityReport ?? { entries: [] };

      const asOfMs = job.asOf.getTime();
      // Carry-over only reads each earlier Iteration's `id` (design R17.1); the
      // DISCOVER cursor stores just the IDs, so minimal summaries suffice.
      const earlierIterations: IterationSummary[] = (cursor.earlierIterationIds ?? []).map(
        (id) => ({
          id,
          name: id,
          state: 'closed' as const,
          scopeId: cursor.scopeId ?? '',
        }),
      );

      const evidenceInput: EvidenceInput = {
        items: normalized.workItems,
        events: normalized.flowEvents,
        history: historyState,
        reasonCodes,
        iteration: cursor.iteration,
        earlierIterations,
        asOf: asOfMs,
        config,
        capabilities: capabilityReport,
        thresholds,
        ruleSet,
        measureSetVersion: MEASURE_SET_VERSION_2,
      };

      const output: EvidenceOutput = evaluateEvidence(evidenceInput);

      // --- qualityAssessor step (R15.1) -------------------------------------
      // `evaluateEvidence` already reconciled Completeness and assessed the
      // Snapshot Quality_State from the per-item history / membership / reason
      // codes. The qualityAssessor layer records the Snapshot-scoped findings
      // the ledger implies — SUPPLEMENTARY_CAP_REACHED and
      // BOARD_CONFIG_UNAVAILABLE — alongside the core's Quality_Issues, and
      // derives the stored Quality_State from the merged set.
      const quality = assessQuality({
        core: output,
        supplementaryCapReached: cursor.supplementaryCapReached === true,
        boardConfig: cursor.boardConfig ?? null,
        malformed: normalized.malformed,
      });

      // --- Stage the Snapshot + children atomically (R27.3) ------------------
      // --- Continuity_Flags against the Previous_Published_Snapshot (R28) ----
      const previous = await loadPreviousBasis({
        tenantKey,
        connectionScopeId: job.connectionScopeId,
        iteration: cursor.iteration,
      });
      const continuity = computeContinuity(
        {
          configVersion: job.configVersion,
          config: {
            scopeId: config.scopeId,
            sets: config.sets,
            stageRanks: config.stageRanks,
            thresholds: config.thresholds,
            percentileMinSampleSize: config.percentileMinSampleSize,
          },
          ruleVersions: ruleSet.rules,
          ...basisFromBoard(cursor.boardConfig ?? null),
          qualityState: quality.qualityState as QualityState,
          thresholds,
        },
        previous?.basis ?? null,
        previous?.snapshotId ?? null,
      );

      await stageSnapshot({
        job,
        config,
        connectorVersion,
        ruleSet,
        thresholds,
        iteration: cursor.iteration,
        boardConfig: cursor.boardConfig ?? null,
        normalized,
        output,
        quality,
        capabilityReport,
        continuity,
      });
    },

    async publish(jobId: string): Promise<string> {
      // Task 15.6: PUBLISH phase. Checks the three R27.1 preconditions against
      // the staged Snapshot, then flips it to published+frozen with a race-safe
      // revision in ONE terminal transaction that also audits the publication,
      // marks the job `completed` and finalizes its request counts (R12.13).
      //
      // ATOMICITY: the status flip, `frozen`, `revision`, `publishedAt`, the
      // `EVIDENCE_SNAPSHOT_PUBLISHED` audit entry, the job→`completed` update
      // and `requestCounter.finalizeToJob` ALL run inside a single
      // `prisma.$transaction`. Any failure rolls the whole thing back, leaving
      // the Snapshot unpublished with no audit entry and the job retryable
      // (R27.2, R27.12).

      // The job carries the identity (idempotencyHash) and tenant. No source
      // request is made here.
      const job = await prisma.extractionJob.findUnique({
        where: { id: jobId },
        select: { id: true, tenantKey: true, idempotencyHash: true },
      });
      if (!job) throw new NotFoundError();
      const tenantKey = job.tenantKey;

      // The staged Snapshot for this job. `jobId` is @unique, so there is at
      // most one. R27.12 at-most-once: if it is already published (a retry after
      // a winning publish, or a lost race), return its id without re-publishing.
      const snapshot = await prisma.evidenceSnapshot.findUnique({
        where: { jobId },
        select: {
          id: true,
          status: true,
          frozen: true,
          idempotencyHash: true,
          completeness: true,
          measures: true,
        },
      });
      if (!snapshot) {
        // CALCULATE never staged a Snapshot for this job. Treated as a ledger
        // precondition failure: there is nothing to publish.
        throw new PublishPreconditionError(
          'PUBLISH_PRECONDITION_LEDGER',
          'No staged Evidence_Snapshot exists for the Extraction_Job',
        );
      }
      if (snapshot.status === 'published' || snapshot.frozen) {
        // Already published — at-most-once (R27.12). Return the existing id.
        return snapshot.id;
      }

      // --- Precondition (a): no pending Page_Ledger entries (R27.1a) ---------
      // Every ledger row for the job must be in a terminal `completed | failed`
      // state. Any `pending` (or other non-terminal) row blocks publication.
      const [{ pending }] = await prisma.$queryRaw<Array<{ pending: bigint }>>`
        SELECT count(*)::bigint AS pending
        FROM "PageLedgerEntry"
        WHERE "jobId" = ${jobId}
          AND "tenantKey" = ${tenantKey}
          AND "status" NOT IN ('completed', 'failed')
      `;
      if (Number(pending) > 0) {
        throw new PublishPreconditionError(
          'PUBLISH_PRECONDITION_LEDGER',
          `${Number(pending)} Page_Ledger entr${Number(pending) === 1 ? 'y is' : 'ies are'} not yet in a terminal state`,
        );
      }

      // --- Precondition (b): Completeness reconciles with staged count (R27.1b)
      // The Completeness_Record's five category counts must sum to its own
      // `items_total` (reconciles, R15.3), and `items_total` must equal the
      // number of distinct staged Work_Items for the Snapshot (R27.1b).
      const completeness = snapshot.completeness as unknown as CompletenessRecord;
      if (!reconciles(completeness)) {
        throw new PublishPreconditionError(
          'PUBLISH_PRECONDITION_COMPLETENESS',
          'The Completeness_Record category counts do not reconcile to items_total',
        );
      }
      const [{ staged }] = await prisma.$queryRaw<Array<{ staged: bigint }>>`
        SELECT count(DISTINCT "sourceId")::bigint AS staged
        FROM "SnapshotWorkItem"
        WHERE "snapshotId" = ${snapshot.id}
          AND "tenantKey" = ${tenantKey}
      `;
      if (Number(staged) !== completeness.itemsTotal) {
        throw new PublishPreconditionError(
          'PUBLISH_PRECONDITION_COMPLETENESS',
          `Completeness items_total (${completeness.itemsTotal}) does not equal the staged distinct Work_Item count (${Number(staged)})`,
        );
      }

      // --- Precondition (c): references resolve within the Snapshot (R27.1c) --
      // Every staged Observation must reference a staged Work_Item, and every
      // staged Quality_Issue must reference staged Measures. Checked in memory
      // against the staged Work_Item source IDs and staged Measure keys, which
      // are read with count-backed SELECTs over the child tables (design: "in
      // memory from the staged evidence output, then a count query").
      await assertReferencesResolve(snapshot.id, tenantKey, snapshot.measures);

      // --- Race-safe revision assignment (R27.9) -----------------------------
      // `revision = max(published revision for this idempotencyHash) + 1`,
      // computed inside the publish transaction. The unique
      // (idempotencyHash, revision) index is the real guard: if a concurrent
      // publisher takes the same number first, the INSERT-equivalent UPDATE
      // raises P2002 and we treat it as a lost race (R27.12) → return the
      // existing published Snapshot id. The design permits one retry; a single
      // recompute-and-retry covers the common two-writer case.
      const published = await publishWithRevision({
        counter,
        audit,
        tenantKey,
        jobId,
        snapshotId: snapshot.id,
        idempotencyHash: snapshot.idempotencyHash,
      });
      return published;
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (module-private)
// ---------------------------------------------------------------------------

/**
 * Maps an {@link IterationSummary} and the configured offset onto the pure
 * `selectAsOfTime` input and runs it. All ISO instants are resolved to UTC ms
 * here; absent times are omitted (never defaulted) so the selector applies its
 * own rules (R9.1, R9.2, R9.3, R9.9, R9.11).
 */
function resolveAsOf(
  iteration: IterationSummary,
  offsetMinutes: number,
  explicitAsOf: string | undefined,
  receivedAt: Date,
): AsOfSelectionResult {
  const iterationStart = iteration.startTime ? Date.parse(iteration.startTime) : Number.NaN;
  const plannedEnd = iteration.endTime ? Date.parse(iteration.endTime) : undefined;
  const completionTime = iteration.completionTime
    ? Date.parse(iteration.completionTime)
    : undefined;

  return selectAsOfTime({
    iterationState: iteration.state,
    iterationStart,
    ...(plannedEnd !== undefined && !Number.isNaN(plannedEnd) ? { plannedEnd } : {}),
    ...(completionTime !== undefined && !Number.isNaN(completionTime) ? { completionTime } : {}),
    offsetMinutes,
    receivedAt: receivedAt.getTime(),
    ...(explicitAsOf !== undefined ? { explicitAsOf: Date.parse(explicitAsOf) } : {}),
  });
}

/**
 * Derives the stored `asOfMode` enum from the selection result and offset. The
 * ExtractionJob/EvidenceSnapshot column allows
 * "completion" | "completion_offset" | "planned_end" | "now" | "explicit".
 */
function asOfModeFor(
  selection: Extract<AsOfSelectionResult, { ok: true }>,
  offsetMinutes: number,
): string {
  // An active-Iteration default is labelled `now` (R9.3).
  if (selection.asOfNow) return 'now';
  // The planned end stood in for a missing completion time (R9.9).
  const note: AsOfSelectionNote | undefined = selection.note;
  if (note === 'PLANNED_END_USED_FOR_COMPLETION') return 'planned_end';
  // A closed-Iteration default anchored on completion time, with/without offset.
  // (An explicit As_Of request also returns no note and asOfNow=false; it is
  // treated as a completion-anchored mode here because the ExtractionJob column
  // has no dedicated `explicit` default path in Milestone 1 — the explicit value
  // is already baked into the As_Of itself and the hash.)
  return offsetMinutes > 0 ? 'completion_offset' : 'completion';
}

/**
 * Computes the deterministic identity hash: a stable sha256 hex over a canonical
 * JSON of the seven components with sorted keys. Canonicalisation (sorted keys,
 * no insignificant whitespace, explicit value coercion) guarantees the same hash
 * for the same identity regardless of property order (design: R27.7).
 */
function computeIdempotencyHash(components: IdempotencyComponents): string {
  const canonical = canonicalJson({
    asOfIso: components.asOfIso,
    configVersion: components.configVersion,
    connectionId: components.connectionId,
    connectionScopeId: components.connectionScopeId,
    iterationId: components.iterationId,
    ruleSetVersion: components.ruleSetVersion,
    tenantKey: components.tenantKey,
    measureSetVersion: components.measureSetVersion,
    definitionHash: components.definitionHash,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Definition_Hash of a stored configuration. Defaults are applied first so a
 * legacy configuration (new fields absent) and one that spells out the defaults
 * hash equal (R14.1, R14.5).
 */
function hashDefinitions(config: TeamConfiguration): string {
  // A stored configuration already passed validation; `withDefaults` only fills
  // absent fields, so narrowing it to the input shape is safe.
  const filled = withDefaults(config as unknown as Parameters<typeof withDefaults>[0]);
  return definitionHash(filled, MEASURE_SET_VERSION_2);
}

/** Serialises an object to JSON with keys sorted ascending, recursively. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * Returns the highest-revision PUBLISHED Snapshot for the identity hash, or null
 * (R27.8). Tenant-filtered; a published Snapshot always has a non-null revision,
 * so ordering by revision desc yields the latest.
 */
async function findPublishedSnapshot(
  tenantKey: string,
  idempotencyHash: string,
): Promise<Pick<EvidenceSnapshot, 'id'> | null> {
  return prisma.evidenceSnapshot.findFirst({
    where: { tenantKey, idempotencyHash, status: 'published' },
    orderBy: { revision: 'desc' },
    select: { id: true },
  });
}

/**
 * `INSERT … ON CONFLICT DO NOTHING` keyed by the partial unique index over open
 * states (`ExtractionJob_idempotencyHash_open_key`). When an open job already
 * exists for the hash the insert is a no-op, so concurrent identical refreshes
 * create exactly one job (R27.7). The conflict target names the index predicate
 * so Postgres infers the partial index.
 */
async function insertJobIfAbsent(
  tx: PrismaTransactionClient,
  job: {
    tenantKey: string;
    connectionId: string;
    connectionScopeId: string;
    iterationId: string;
    asOf: Date;
    asOfMode: string;
    configVersion: number;
    ruleSetVersion: string;
    idempotencyHash: string;
    repull: boolean;
    /** A restage job starts at NORMALIZE with the source job's resolved cursor. */
    restage?: { sourceJobId: string; phaseCursor: unknown; requestedFields: string[] };
  },
): Promise<void> {
  if (job.restage) {
    await tx.$executeRaw`
      INSERT INTO "ExtractionJob" (
        "id", "tenantKey", "connectionId", "connectionScopeId", "iterationId",
        "asOf", "asOfMode", "configVersion", "ruleSetVersion", "idempotencyHash",
        "repull", "state", "phase", "phaseCursor", "kind", "sourceJobId", "requestedFields",
        "createdAt", "updatedAt"
      )
      VALUES (
        gen_random_uuid(), ${job.tenantKey}, ${job.connectionId}, ${job.connectionScopeId},
        ${job.iterationId}, ${job.asOf}, ${job.asOfMode}, ${job.configVersion},
        ${job.ruleSetVersion}, ${job.idempotencyHash}, ${job.repull}, 'queued', 'NORMALIZE',
        ${JSON.stringify(job.restage.phaseCursor)}::jsonb, 'restage', ${job.restage.sourceJobId},
        ${JSON.stringify(job.restage.requestedFields)}::jsonb, NOW(), NOW()
      )
      ON CONFLICT ("idempotencyHash")
        WHERE "state" IN ('queued', 'running', 'waiting_rate_limit')
        DO NOTHING
    `;
    return;
  }
  await tx.$executeRaw`
    INSERT INTO "ExtractionJob" (
      "id", "tenantKey", "connectionId", "connectionScopeId", "iterationId",
      "asOf", "asOfMode", "configVersion", "ruleSetVersion", "idempotencyHash",
      "repull", "state", "createdAt", "updatedAt"
    )
    VALUES (
      gen_random_uuid(), ${job.tenantKey}, ${job.connectionId}, ${job.connectionScopeId},
      ${job.iterationId}, ${job.asOf}, ${job.asOfMode}, ${job.configVersion},
      ${job.ruleSetVersion}, ${job.idempotencyHash}, ${job.repull}, 'queued', NOW(), NOW()
    )
    ON CONFLICT ("idempotencyHash")
      WHERE "state" IN ('queued', 'running', 'waiting_rate_limit')
      DO NOTHING
  `;
}
/**
 * Selects the single open Extraction_Job for the identity hash within the
 * transaction. Tenant-filtered; mirrors the partial unique index so at most one
 * row is returned.
 */
async function selectOpenJob(
  tx: PrismaTransactionClient,
  tenantKey: string,
  idempotencyHash: string,
): Promise<Pick<ExtractionJob, 'id'> | null> {
  const rows = await tx.$queryRaw<Array<Pick<ExtractionJob, 'id'>>>`
    SELECT "id"
    FROM "ExtractionJob"
    WHERE "tenantKey" = ${tenantKey}
      AND "idempotencyHash" = ${idempotencyHash}
      AND "state" IN ('queued', 'running', 'waiting_rate_limit')
    ORDER BY "createdAt" ASC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

// ===========================================================================
// NORMALIZE + CALCULATE staging (task 15.5)
// ===========================================================================

/**
 * Shape of `ExtractionJob.phaseCursor` written by the Extraction phases (task
 * 15.3). Read-only here: `buildAndStage` consumes the resolved Iteration,
 * earlier-Iteration IDs, board/status config, resolved fields and capability
 * report that DISCOVER persisted. Mirrors the private `PhaseCursor` in
 * `extractionPhases.ts`; kept as a local structural type so this service does
 * not import the phases module (no seam coupling). Unknown/absent fields are
 * tolerated.
 */
interface StoredPhaseCursor {
  scopeId?: string;
  siteId?: string;
  fields?: {
    iterationFieldId: string | null;
    blockingFieldId: string | null;
    blockerCategoryFieldId?: string | null;
  };
  boardConfig?: StoredBoardConfig | null;
  capabilityReport?: CapabilityReport | null;
  iteration?: IterationSummary | null;
  earlierIterationIds?: string[];
  earlierIterations?: IterationSummary[];
  memberIds?: string[];
  supplementaryIds?: string[];
  supplementaryCapReached?: boolean;
  recheckIds?: string[];
}

/** Neutral board/status config the DISCOVER cursor stored (connector `SourceBoardConfig`). */
interface StoredBoardConfig {
  columns: { name: string; statusIds: string[] }[];
  statuses: { id: string; name: string; category: 'todo' | 'in_progress' | 'done' }[];
  scopeFilter: { id: string | null; query: string | null };
}

/** One completed/failed ledger page with its stored raw payload body. */
interface LedgerRow {
  phase: string;
  sequenceKey: string;
  pageIndex: number;
  status: string;
  responseCursor: string | null;
  failureCode: string | null;
  itemSet: Prisma.JsonValue | null;
  payload: { body: Prisma.JsonValue } | null;
}

/** The neutral records and per-item classifications rebuilt from stored payloads. */
interface ReconstructedSources {
  items: SourceItem[];
  histories: SourceHistory[];
  historyState: Record<string, HistoryState>;
  reasonCodes: Record<string, ReasonCode>;
}

/**
 * Rebuilds the connector-neutral `SourceItem`s and `SourceHistory`s from the
 * stored Page_Ledger payloads (R27.3) — NO source request. Work-item payloads
 * come from SEARCH / SUPPLEMENTARY / recheck pages; changelog payloads from
 * HISTORY pages. Items are deduped by source ID keeping the first
 * `(sequenceKey, pageIndex)` seen (the normalizer also dedupes, R13.1). Per-item
 * Full_History / partial state is classified from the HISTORY ledger pages with
 * the pure `classifyHistory` (R10.7), and reason codes are read from the
 * recorded exclusion markers (R14.1, R14.3).
 */
function reconstructSources(
  ledger: readonly LedgerRow[],
  fields: FieldIds,
  pseudonymize: (raw: string) => string,
  keptSupplementary?: ReadonlySet<string>,
): ReconstructedSources {
  const itemById = new Map<string, SourceItem>();
  const historyById = new Map<string, SourceHistory>();
  const reasonCodes: Record<string, ReasonCode> = {};

  // Per-item HISTORY ledger pages for classifyHistory. Keyed by source ID; a
  // page's items are the single-item itemSet for per-item/recheck pages, else
  // every mapped history sourceId on a bulk page.
  const historyPages = new Map<string, { status: 'completed' | 'failed' | 'pending'; responseCursor: string | null }[]>();
  const addHistoryPage = (
    sourceId: string,
    status: 'completed' | 'failed' | 'pending',
    responseCursor: string | null,
  ): void => {
    const list = historyPages.get(sourceId) ?? [];
    list.push({ status, responseCursor });
    historyPages.set(sourceId, list);
  };

  for (const row of ledger) {
    const body = row.payload?.body ?? null;

    // --- Work-item pages (SEARCH / SUPPLEMENTARY board-filter / recheck) ----
    if (row.phase === 'SEARCH' || row.sequenceKey === 'supp' || row.sequenceKey.startsWith('recheck:')) {
      if (row.status === 'completed') {
        for (const raw of extractIssues(body)) {
          const mapped = mapJiraIssue(raw, fields, pseudonymize);
          // A supplementary candidate past the cap was never kept (R8.10).
          if (row.sequenceKey === 'supp' && keptSupplementary && mapped.sourceId && !keptSupplementary.has(mapped.sourceId)) {
            continue;
          }
          if (mapped.sourceId && !itemById.has(mapped.sourceId)) {
            itemById.set(mapped.sourceId, mapped);
          }
        }
        // A recheck page that resolved no issue → the previous-Snapshot item was
        // not found; classify DELETED_OR_MOVED / EXCLUDED_PERMISSION from the
        // probe statuses carried in the payload (R14.1, R14.3).
        if (row.sequenceKey.startsWith('recheck:')) {
          classifyRecheck(row, itemById, reasonCodes);
        }
      }
      continue;
    }

    // --- Changelog pages (HISTORY bulk / per-item, SUPPLEMENTARY history) ---
    if (row.phase === 'HISTORY' || row.sequenceKey.startsWith('supp-history:')) {
      const itemSet = asStringArray(row.itemSet);

      if (row.status === 'completed') {
        // A per-item page that recorded an explicit exclusion marker.
        const excluded = exclusionMarker(body);
        if (excluded && itemSet.length === 1 && itemSet[0]) {
          reasonCodes[itemSet[0]] = excluded;
          addHistoryPage(itemSet[0], 'completed', row.responseCursor);
          continue;
        }
        const mapped = extractHistories(body, fields, pseudonymize);
        for (const h of mapped) {
          if (!historyById.has(h.sourceId)) historyById.set(h.sourceId, h);
          addHistoryPage(h.sourceId, 'completed', row.responseCursor);
        }
        // Bulk/per-item pages whose itemSet lists IDs that produced no history
        // still count as a completed page for those IDs (empty changelog).
        for (const id of itemSet) {
          if (!historyPages.has(id)) addHistoryPage(id, 'completed', row.responseCursor);
        }
      } else if (row.status === 'failed') {
        for (const id of itemSet) addHistoryPage(id, 'failed', null);
      }
      continue;
    }
    // DISCOVER pages carry config/fields/capabilities already read from the
    // phaseCursor; no neutral records to rebuild from them here.
  }

  const items = [...itemById.values()];
  const histories = [...historyById.values()];

  // Per-item history state (R10.7). An item with no HISTORY page at all is
  // `partial` (its changelog was never retrieved); the normalizer / core treat
  // `partial` as non-Full_History.
  const historyState: Record<string, HistoryState> = {};
  for (const item of items) {
    const pages = historyPages.get(item.sourceId) ?? [];
    historyState[item.sourceId] = classifyHistory(pages).state;
  }
  // A dropped (unparseable-timestamp) changelog entry means the history is
  // incomplete: mark it partial so Quality_State degrades honestly (R13.9).
  for (const h of histories) {
    if ((h.droppedEntries?.length ?? 0) > 0 && h.sourceId in historyState) {
      historyState[h.sourceId] = 'partial';
    }
  }

  return { items, histories, historyState, reasonCodes };
}

/** Pull raw Jira issues out of a stored work-item search payload (verbatim body). */
function extractIssues(body: Prisma.JsonValue | null): JiraIssueLike[] {
  if (body === null || typeof body !== 'object') return [];
  const record = body as Record<string, unknown>;
  // A plain `search/jql` body: `{ issues: [...] }`.
  const direct = record.issues;
  if (Array.isArray(direct)) return direct as JiraIssueLike[];
  // A by-ids recheck body wraps the search under `search` with `probes`.
  const search = record.search;
  if (search && typeof search === 'object' && Array.isArray((search as Record<string, unknown>).issues)) {
    return (search as Record<string, unknown>).issues as JiraIssueLike[];
  }
  return [];
}

/** Map a stored changelog payload (bulk or per-item) to neutral SourceHistory records. */
function extractHistories(
  body: Prisma.JsonValue | null,
  fields: FieldIds,
  pseudonymize: (raw: string) => string,
): SourceHistory[] {
  if (body === null || typeof body !== 'object') return [];
  const record = body as Record<string, unknown>;
  const out: SourceHistory[] = [];

  // Bulk body: `{ issueChangeLogs: [{ issueId, changeHistories }] }`.
  const bulk = record.issueChangeLogs;
  if (Array.isArray(bulk)) {
    for (const entry of bulk) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const sourceId = e.issueId != null ? String(e.issueId) : '';
      if (!sourceId) continue;
      const histories = Array.isArray(e.changeHistories) ? e.changeHistories : [];
      out.push(mapJiraChangelog(sourceId, histories as never[], fields, pseudonymize, entry));
    }
    return out;
  }

  // Per-item fallback body: `{ perIssue: [{ id, status, json }] }`.
  const perIssue = record.perIssue;
  if (Array.isArray(perIssue)) {
    for (const entry of perIssue) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const id = e.id != null ? String(e.id) : '';
      const json = e.json;
      if (!id || !json || typeof json !== 'object') continue;
      const values = (json as Record<string, unknown>).values;
      const histories = Array.isArray(values) ? values : [];
      out.push(mapJiraChangelog(id, histories as never[], fields, pseudonymize, json));
    }
  }
  return out;
}

/** The recorded `{ excluded: ReasonCode, sourceId }` marker a per-item 403 page stores. */
function exclusionMarker(body: Prisma.JsonValue | null): ReasonCode | null {
  if (body === null || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const code = record.excluded;
  if (code === 'EXCLUDED_PERMISSION' || code === 'DELETED_OR_MOVED' || code === 'MOVED_OUT_OF_SCOPE' || code === 'EXCLUDED_ERROR') {
    return code;
  }
  return null;
}

/**
 * Classify a recheck page's probe statuses into a reason code for the target
 * item (R14.1 404 → DELETED_OR_MOVED, R14.3 403 → EXCLUDED_PERMISSION). A
 * recheck whose item was actually found leaves no reason code.
 */
function classifyRecheck(
  row: LedgerRow,
  itemById: ReadonlyMap<string, SourceItem>,
  reasonCodes: Record<string, ReasonCode>,
): void {
  const targetId = row.sequenceKey.slice('recheck:'.length);
  if (!targetId || itemById.has(targetId)) return; // Found → no reason code.
  const body = row.payload?.body;
  const probes = body && typeof body === 'object'
    ? (body as Record<string, unknown>).probes
    : null;
  let reason: ReasonCode = 'EXCLUDED_ERROR';
  if (Array.isArray(probes)) {
    for (const p of probes) {
      if (!p || typeof p !== 'object') continue;
      const status = (p as Record<string, unknown>).status;
      if (status === 404) reason = 'DELETED_OR_MOVED';
      else if (status === 403) reason = 'EXCLUDED_PERMISSION';
    }
  }
  reasonCodes[targetId] = reason;
}

/** Narrow a stored JSON `itemSet` to a string array. */
function asStringArray(value: Prisma.JsonValue | null): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/** Minimal structural view of a raw Jira issue for the mapper. */
type JiraIssueLike = Parameters<typeof mapJiraIssue>[0];

/**
 * Reads the connector version off the pure Jira adapter port. Building the port
 * requires only a pseudonymiser (no credentials, no I/O), so this is safe to
 * call during staging. Isolated in a helper so the single `createJiraAdapter`
 * import is easy to find.
 */
function connectorVersionFor(tenantKey: string): string {
  const adapter = createJiraAdapter({
    pseudonymize: (raw: string) => pseudonymService.ref(tenantKey, raw),
  });
  return adapter.connectorVersion;
}

// ---------------------------------------------------------------------------
// qualityAssessor step (R15.1)
// ---------------------------------------------------------------------------

/** Quality result the staging writer persists: merged issues + Snapshot state. */
export interface QualityResult {
  qualityState: string;
  qualityIssues: EvidenceOutput['qualityIssues'];
}

/**
 * Thin wrapper over the core's completeness + Quality_State output (design
 * "Quality_Assessor": `core/qualityState.ts` + `core/completeness.ts`, with the
 * service gathering ledger/capability inputs). `evaluateEvidence` already
 * produced the core Quality_Issues and the Snapshot Quality_State; this step
 * folds in the two Snapshot-scoped findings the ledger / capability report
 * imply — SUPPLEMENTARY_CAP_REACHED (R8.10) and BOARD_CONFIG_UNAVAILABLE
 * (R2.15) — and re-derives the stored Quality_State so a new warning degrades a
 * `complete` Snapshot (R15.7).
 */
export function assessQuality(input: {
  core: EvidenceOutput;
  supplementaryCapReached: boolean;
  boardConfig: StoredBoardConfig | null;
  /** Records the Normalizer skipped (bad dates, missing IDs); never silent. */
  malformed?: readonly MalformedRecord[];
}): QualityResult {
  const issues = [...input.core.qualityIssues];

  const malformed = input.malformed ?? [];
  if (malformed.length > 0) {
    const droppedItems = malformed.filter((m) => m.kind === 'item').length;
    const droppedEntries = malformed.length - droppedItems;
    issues.push({
      code: 'MALFORMED_RECORDS',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures: [],
      affectedItemCount: droppedItems,
      remediation: `${droppedItems} work item(s) and ${droppedEntries} history entr${droppedEntries === 1 ? 'y' : 'ies'} could not be read (for example a missing or unreadable date) and were left out. Counts may be lower than in Jira; re-pull after checking the source data.`,
    });
  }

  if (input.supplementaryCapReached) {
    issues.push({
      code: 'SUPPLEMENTARY_CAP_REACHED',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures: [],
      affectedItemCount: 0,
      remediation:
        'The supplementary candidate limit was reached; some Work_Items outside the iteration field may be missing. Narrow the iteration or raise the supplementary cap.',
    });
  }

  // Board columns unavailable (401/403 on board config, R2.15): the status list
  // may still be present, but column/scope-filter data is not.
  const boardColumnsMissing =
    input.boardConfig === null ||
    (input.boardConfig.columns.length === 0 && input.boardConfig.scopeFilter.id === null);
  if (boardColumnsMissing) {
    issues.push({
      code: 'BOARD_CONFIG_UNAVAILABLE',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures: [],
      affectedItemCount: 0,
      remediation:
        'Board column configuration was unavailable; column-derived data is omitted. Grant the board-config read scope to restore it.',
    });
  }

  // Precedence (R15.6, R15.7, R15.12): `invalid` > `partial` > `degraded` >
  // `complete`. A core `invalid`/`partial` stands; otherwise any new warning
  // degrades at least to `degraded`.
  const core = input.core.qualityState;
  let qualityState: string = core;
  if (core !== 'invalid' && core !== 'partial' && issues.length > input.core.qualityIssues.length) {
    qualityState = 'degraded';
  }

  return { qualityState, qualityIssues: issues };
}

// ---------------------------------------------------------------------------
// Snapshot + child staging writes (R27.3)
// ---------------------------------------------------------------------------

/** The `measureKey` column value for each Measure ID (mirrors the schema comment). */
function measureKeyFor(measureId: string): string {
  return measureId;
}

/**
 * Writes the staged `EvidenceSnapshot` and every child row in ONE transaction
 * (R27.3): the parent with `status='staged'`, `frozen=false`, then
 * SnapshotWorkItem, SnapshotFlowEvent, SnapshotMeasure, SnapshotObservation,
 * SnapshotQualityIssue and the ConfigurationSnapshot via `createMany`. People
 * are NOT persisted on staged rows: `evaluateEvidence` already stripped every
 * PersonContext (R26.6), so the `assignee` / `actor` columns are left null here
 * (the owner-only reveal path populates them from a separate source, never from
 * staged evidence).
 *
 * Re-run safety: staged rows are not frozen and are invisible to readers, so a
 * re-entry deletes any prior STAGED snapshot for this job and re-stages. A
 * PUBLISHED snapshot for the job (unique `jobId`) is never touched — the delete
 * is guarded by `status='staged'`, and the immutability triggers reject any
 * write to a published row regardless (R27.5).
 */
/**
 * Deep-copy a value for `jsonb` storage, removing NUL (`\u0000`) code points
 * from every string. Postgres `jsonb`/`text` cannot store a NUL byte and raises
 * `22P05 unsupported Unicode escape sequence`. The pure core uses `\u0000` as an
 * internal separator in some hashed IDs and ordering tie-break keys, which can
 * surface inside an Observation/Work_Item payload; strip them before persisting.
 * The stored evidence is for display, so dropping NULs is lossless in practice.
 */
function jsonSafe(value: unknown): Prisma.InputJsonValue {
  const cleaned = JSON.parse(
    JSON.stringify(value ?? null, (_key, v) =>
      typeof v === 'string' ? v.replace(/\u0000/g, '') : v,
    ),
  );
  return cleaned as Prisma.InputJsonValue;
}

async function stageSnapshot(args: {
  job: ExtractionJob;
  config: TeamConfiguration;
  connectorVersion: string;
  ruleSet: ReturnType<typeof loadRuleSet>['descriptor'];
  thresholds: ResolvedThreshold[];
  iteration: IterationSummary;
  boardConfig: StoredBoardConfig | null;
  normalized: ReturnType<typeof normalize>;
  output: EvidenceOutput;
  quality: QualityResult;
  capabilityReport: CapabilityReport;
  continuity: ContinuityResult;
}): Promise<void> {
  const { job, config, connectorVersion, ruleSet, thresholds, iteration, boardConfig } = args;
  const { normalized, output, quality, capabilityReport } = args;
  const tenantKey = job.tenantKey;

  const iterationStartIso = iteration.startTime ? new Date(iteration.startTime) : null;

  await prisma.$transaction(async (tx) => {
    // Re-run safety: drop a prior STAGED snapshot (and its children) for this
    // job. A PUBLISHED snapshot is left intact (the filter excludes it). The
    // unique `jobId` means there is at most one snapshot row per job; deleting
    // the staged one frees the slot for the fresh stage.
    const prior = await tx.evidenceSnapshot.findUnique({
      where: { jobId: job.id },
      select: { id: true, status: true },
    });
    if (prior && prior.status === 'staged') {
      await deleteStagedChildren(tx, prior.id);
      await tx.evidenceSnapshot.delete({ where: { id: prior.id } });
    } else if (prior && prior.status === 'published') {
      // Already published: staging is a no-op (publish is at-most-once, R27.12).
      return;
    }

    const snapshot = await tx.evidenceSnapshot.create({
      data: {
        tenantKey,
        connectionScopeId: job.connectionScopeId,
        jobId: job.id,
        iterationId: job.iterationId,
        iterationStart: iterationStartIso,
        iteration: jsonSafe(iteration),
        idempotencyHash: job.idempotencyHash,
        // revision is assigned at publish (task 15.6); staged rows have none.
        status: 'staged',
        frozen: false,
        asOf: job.asOf,
        asOfMode: job.asOfMode,
        connectorVersion,
        configVersion: job.configVersion,
        config: jsonSafe(config),
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        ruleSet: jsonSafe(ruleSet),
        thresholds: jsonSafe(thresholds),
        completeness: jsonSafe(output.completeness),
        qualityState: quality.qualityState,
        capabilityReport: jsonSafe(capabilityReport),
        // Computed against the Previous_Published_Snapshot (R28.10) and fixed
        // here; MANUAL is never stored (derived on read, R28.8).
        continuityFlags: args.continuity.flags,
        continuityDetail: jsonSafe(args.continuity.detail),
        measures: jsonSafe(output.measures),
        // Flow experiment support (R13.2, R11.4). The Definition_Hash is taken
        // after defaults so legacy and new configurations hash equal.
        measureSetVersion: output.measureSetVersion ?? 1,
        definitionHash: output.measureSetVersion ? hashDefinitions(config) : null,
        blockingSignal: output.blockingSignal ?? null,
        closeLagHours: output.closeLagHours ?? null,
        ...(output.populationInfo ? { populationInfo: jsonSafe(output.populationInfo) } : {}),
      },
      select: { id: true },
    });
    const snapshotId = snapshot.id;

    // Index per-item results by source ID for the SnapshotWorkItem `results`.
    const resultBySourceId = new Map(output.items.map((r) => [r.sourceId, r]));

    // --- SnapshotWorkItem rows (R14.5: excluded items carry only a reason) ---
    // Stage only the Work_Items the engine evaluated (R8.11): supplementary
    // candidates that were never Iteration_Members are not part of the Snapshot,
    // so the staged count equals Completeness `items_total` (R27.1b).
    const stagedItems = normalized.workItems.filter((item) => resultBySourceId.has(item.sourceId));
    const workItemRows = stagedItems.map((item) => {
      const result = resultBySourceId.get(item.sourceId);
      const reasonCode = result?.reasonCode ?? null;
      // People are stripped from staged evidence (R26.6): persist the WorkItem
      // without its assignee, and leave the `assignee` column null.
      // Raw labels/components/priority (`classificationInputs`) are stripped the
      // same way (FX5); see `toSnapshotWorkItemData`.
      const data = toSnapshotWorkItemData(item, reasonCode);
      return {
        snapshotId,
        tenantKey,
        sourceId: item.sourceId,
        data: jsonSafe(data),
        results: jsonSafe(result ?? {}),
      };
    });
    if (workItemRows.length > 0) {
      await tx.snapshotWorkItem.createMany({ data: workItemRows });
    }

    // --- SnapshotFlowEvent rows (R26.6: actor stripped, column left null) ----
    const seqByItem = new Map<string, number>();
    const flowEventRows = normalized.flowEvents.filter((event) => resultBySourceId.has(event.workItemId)).map((event) => {
      const seq = seqByItem.get(event.workItemId) ?? 0;
      seqByItem.set(event.workItemId, seq + 1);
      const { actor: _actor, ...eventWithoutActor } = event;
      return {
        snapshotId,
        tenantKey,
        eventId: event.id,
        workItemSourceId: event.workItemId,
        seq,
        data: jsonSafe(eventWithoutActor),
      };
    });
    if (flowEventRows.length > 0) {
      await tx.snapshotFlowEvent.createMany({ data: flowEventRows });
    }

    // --- SnapshotMeasure rows -----------------------------------------------
    const measureRows = output.measures.map((measure) => ({
      snapshotId,
      tenantKey,
      measureKey: measureKeyFor(measure.id),
      data: jsonSafe(measure),
    }));
    if (measureRows.length > 0) {
      await tx.snapshotMeasure.createMany({ data: measureRows });
    }

    // --- SnapshotObservation rows (ordinal = ordered position, R24.14) -------
    const observationRows = output.observations.map((observation, index) => ({
      snapshotId,
      tenantKey,
      ordinal: index,
      data: jsonSafe(observation),
    }));
    if (observationRows.length > 0) {
      await tx.snapshotObservation.createMany({ data: observationRows });
    }

    // --- SnapshotQualityIssue rows (merged core + Snapshot-scoped findings) --
    const qualityIssueRows = quality.qualityIssues.map((issue) => ({
      snapshotId,
      tenantKey,
      code: issue.code,
      severity: issue.severity,
      data: jsonSafe({
        affectedCapabilities: issue.affectedCapabilities,
        affectedMeasures: issue.affectedMeasures,
        affectedItemCount: issue.affectedItemCount,
        remediation: issue.remediation,
      }),
    }));
    if (qualityIssueRows.length > 0) {
      await tx.snapshotQualityIssue.createMany({ data: qualityIssueRows });
    }

    // --- ConfigurationSnapshot (deferred from DISCOVER, task 15.3) ----------
    // DISCOVER built the board/status config onto the job phaseCursor; its row
    // can only be inserted now that the EvidenceSnapshot exists (its snapshotId
    // FK is required, @unique). Persist the board columns + scope filter and the
    // status/category list from the stored config (R28.1).
    await tx.configurationSnapshot.create({
      data: {
        snapshotId,
        tenantKey,
        configVersion: job.configVersion,
        board: jsonSafe({
          columns: boardConfig?.columns ?? [],
          scopeFilter: boardConfig?.scopeFilter ?? { id: null, query: null },
        }),
        statuses: jsonSafe(boardConfig?.statuses ?? []),
      },
    });
  });
}

/**
 * Deletes every child row of a STAGED snapshot before the parent, inside the
 * staging transaction. Only staged children are ever deleted here; the
 * immutability triggers reject any delete on a published/frozen snapshot's rows
 * (R27.5), which is the final guard against touching a published Snapshot.
 */
async function deleteStagedChildren(
  tx: PrismaTransactionClient,
  snapshotId: string,
): Promise<void> {
  await tx.snapshotWorkItem.deleteMany({ where: { snapshotId } });
  await tx.snapshotFlowEvent.deleteMany({ where: { snapshotId } });
  await tx.snapshotMeasure.deleteMany({ where: { snapshotId } });
  await tx.snapshotObservation.deleteMany({ where: { snapshotId } });
  await tx.snapshotQualityIssue.deleteMany({ where: { snapshotId } });
  await tx.configurationSnapshot.deleteMany({ where: { snapshotId } });
}

/** Snapshot payload schema version recorded on every EvidenceSnapshot. */
const SNAPSHOT_SCHEMA_VERSION = 'evidence-snapshot@1' as const;

// ===========================================================================
// Atomic publish (task 15.6)
// ===========================================================================

/** Prisma P2002 unique-constraint violation code (lost revision race, R27.12). */
const PRISMA_UNIQUE_VIOLATION = 'P2002' as const;

/** How many times `publishWithRevision` recomputes the revision after a conflict. */
const PUBLISH_REVISION_RETRIES = 1;

/**
 * Verifies the R27.1c reference precondition: every staged Observation points at
 * a staged Work_Item, and every staged Quality_Issue's `affectedMeasures`
 * reference a staged Measure. Reads the staged source IDs and Measure keys from
 * the child tables (count-backed SELECTs), then checks the references in memory.
 * Observations with a null `workItemSourceId` are Iteration/Snapshot-level and
 * reference nothing to resolve (R24: null for aggregate scopes). Throws
 * {@link PublishPreconditionError} `PUBLISH_PRECONDITION_REFERENCES` naming the
 * first dangling reference found.
 */
async function assertReferencesResolve(
  snapshotId: string,
  tenantKey: string,
  stagedMeasuresJson: Prisma.JsonValue,
): Promise<void> {
  // Staged Work_Item source IDs for the Snapshot.
  const workItemRows = await prisma.snapshotWorkItem.findMany({
    where: { snapshotId, tenantKey },
    select: { sourceId: true },
  });
  const stagedSourceIds = new Set(workItemRows.map((r) => r.sourceId));

  // Staged Measure keys (the Measure ID is the measureKey, see `measureKeyFor`).
  const measureRows = await prisma.snapshotMeasure.findMany({
    where: { snapshotId, tenantKey },
    select: { measureKey: true },
  });
  const stagedMeasureKeys = new Set(measureRows.map((r) => r.measureKey));

  // The staged Measures JSON copy carries the canonical Measure IDs; fold them
  // in so a Measure present only in the JSON column (not a row) still resolves.
  const measuresJson = Array.isArray(stagedMeasuresJson)
    ? (stagedMeasuresJson as unknown as Measure[])
    : [];
  for (const measure of measuresJson) {
    if (measure && typeof measure.id === 'string') stagedMeasureKeys.add(measure.id);
  }

  // Observation → Work_Item references.
  const observationRows = await prisma.snapshotObservation.findMany({
    where: { snapshotId, tenantKey },
    orderBy: { ordinal: 'asc' },
    select: { data: true },
  });
  for (const row of observationRows) {
    const observation = row.data as unknown as Observation;
    const refs: string[] = [];
    if (observation.workItemSourceId) refs.push(observation.workItemSourceId);
    if (Array.isArray(observation.workItemSourceIds)) refs.push(...observation.workItemSourceIds);
    for (const sourceId of refs) {
      if (!stagedSourceIds.has(sourceId)) {
        throw new PublishPreconditionError(
          'PUBLISH_PRECONDITION_REFERENCES',
          `Observation references Work_Item "${sourceId}" that is not staged in the Snapshot`,
        );
      }
    }
  }

  // Quality_Issue → Measure references.
  const qualityIssueRows = await prisma.snapshotQualityIssue.findMany({
    where: { snapshotId, tenantKey },
    select: { data: true },
  });
  for (const row of qualityIssueRows) {
    const data = row.data as { affectedMeasures?: unknown } | null;
    const affected = data && Array.isArray(data.affectedMeasures) ? data.affectedMeasures : [];
    for (const measureId of affected) {
      if (typeof measureId === 'string' && !stagedMeasureKeys.has(measureId)) {
        throw new PublishPreconditionError(
          'PUBLISH_PRECONDITION_REFERENCES',
          `Quality_Issue references Measure "${measureId}" that is not staged in the Snapshot`,
        );
      }
    }
  }
}

/**
 * Runs the single atomic publish transaction (design "Snapshot build and atomic
 * publication" step 3; R27.2, R27.9, R27.12). In ONE `prisma.$transaction`:
 *
 *   1. compute `revision = max(revision) + 1` over PUBLISHED Snapshots for the
 *      idempotencyHash (first ever is revision 1, R27.9);
 *   2. a GUARDED UPDATE flips the staged row:
 *        UPDATE "EvidenceSnapshot"
 *          SET status='published', frozen=true, publishedAt=now(), revision=$r
 *          WHERE id=$id AND status='staged'
 *        RETURNING id
 *      The `WHERE status='staged'` makes this a compare-and-set: a zero-row
 *      result means someone else already published (lost race) → return the
 *      existing published id (R27.12, at-most-once). Because the OLD row is NOT
 *      yet frozen, the DB immutability trigger (`diag_guard_snapshot`) permits
 *      this staged→published+frozen flip (it only blocks when OLD.frozen or
 *      OLD.status='published');
 *   3. audit `EVIDENCE_SNAPSHOT_PUBLISHED` (R27.2);
 *   4. mark the Extraction_Job `completed`, record the snapshotId and clear the
 *      lease, and copy request counts via `requestCounter.finalizeToJob` in the
 *      SAME transaction (R12.13).
 *
 * The unique (idempotencyHash, revision) index guards the revision: a concurrent
 * publisher that grabbed the same number first makes our UPDATE raise P2002; we
 * roll back (no audit, no job change — R27.12) and retry once with a recomputed
 * revision. If the staged row was published out from under us in the meantime,
 * the retry's guarded UPDATE returns zero rows and we return the existing id.
 */
async function publishWithRevision(args: {
  counter: Pick<RequestCounter, 'finalizeToJob'>;
  audit: AuditLogger;
  tenantKey: string;
  jobId: string;
  snapshotId: string;
  idempotencyHash: string;
}): Promise<string> {
  const { counter, audit, tenantKey, jobId, snapshotId, idempotencyHash } = args;

  for (let attempt = 0; attempt <= PUBLISH_REVISION_RETRIES; attempt += 1) {
    try {
      const publishedId = await prisma.$transaction(async (tx) => {
        // 1. Next revision for this identity (R27.9). Published rows always
        // carry a non-null revision; the first publish yields 1.
        const [{ maxRevision }] = await tx.$queryRaw<Array<{ maxRevision: number | null }>>`
          SELECT max("revision") AS "maxRevision"
          FROM "EvidenceSnapshot"
          WHERE "tenantKey" = ${tenantKey}
            AND "idempotencyHash" = ${idempotencyHash}
            AND "status" = 'published'
        `;
        const nextRevision = (maxRevision ?? 0) + 1;

        // 2. Guarded compare-and-set flip. Zero rows → already published.
        const flipped = await tx.$queryRaw<Array<{ id: string }>>`
          UPDATE "EvidenceSnapshot"
          SET "status" = 'published',
              "frozen" = true,
              "publishedAt" = now(),
              "revision" = ${nextRevision}
          WHERE "id" = ${snapshotId}
            AND "status" = 'staged'
          RETURNING "id"
        `;
        if (flipped.length === 0) {
          // Lost the race / already published: return the existing published id
          // so retries publish at most one Snapshot (R27.12). Signalled with a
          // null revision sentinel so the caller returns the existing id.
          return null;
        }

        // 3. Audit the publication in the same transaction (R27.2). A failing
        // audit insert rolls the whole flip back (R27.12).
        await audit.log(
          {
            action: 'EVIDENCE_SNAPSHOT_PUBLISHED',
            actor: tenantKey,
            metadata: buildAuditMetadata({
              tenantKey,
              extractionJobId: jobId,
              evidenceSnapshotId: snapshotId,
              status: 'published',
            }),
          },
          tx,
        );

        // 4. Terminal job transition + request-count finalisation (R12.13).
        // Guarded by the open states so a concurrently cancelled/failed job is
        // not re-opened; the publish still stands (the Snapshot is published).
        await tx.$executeRaw`
          UPDATE "ExtractionJob"
          SET "state" = 'completed',
              "phase" = 'PUBLISH',
              "snapshotId" = ${snapshotId},
              "leaseOwner" = NULL,
              "leaseExpiresAt" = NULL,
              "finishedAt" = now(),
              "failureReason" = NULL,
              "updatedAt" = now()
          WHERE "id" = ${jobId}
            AND "state" IN ('queued', 'running', 'waiting_rate_limit')
        `;
        await counter.finalizeToJob(jobId, tx);

        return snapshotId;
      });

      if (publishedId !== null) return publishedId;

      // Zero-row flip: fetch and return the existing published Snapshot id.
      const existing = await findPublishedSnapshot(tenantKey, idempotencyHash);
      if (existing) return existing.id;
      // No published row yet but our flip found none to update: the staged row
      // was removed or re-staged. Surface as a ledger precondition failure.
      throw new PublishPreconditionError(
        'PUBLISH_PRECONDITION_LEDGER',
        'The staged Evidence_Snapshot is no longer available to publish',
      );
    } catch (error) {
      // A lost revision race (P2002 on the unique (idempotencyHash, revision)
      // index): roll back left nothing behind (R27.12). Recompute and retry
      // once; a further failure or an intervening publish is resolved by the
      // guarded UPDATE returning the existing id on the next attempt.
      if (isUniqueViolation(error) && attempt < PUBLISH_REVISION_RETRIES) continue;
      if (isUniqueViolation(error)) {
        const existing = await findPublishedSnapshot(tenantKey, idempotencyHash);
        if (existing) return existing.id;
      }
      // Defensive: if the DB immutability trigger fired (it should not for a
      // staged→published flip, since OLD is not yet frozen), surface the typed
      // SNAPSHOT_FROZEN guard rather than the raw P0001 (R27.5).
      if (isSnapshotFrozenTrigger(error)) throw new SnapshotFrozenError();
      throw error;
    }
  }

  // Exhausted retries without a published id: a concurrent publisher won; return
  // its Snapshot (at-most-once, R27.12).
  const existing = await findPublishedSnapshot(tenantKey, idempotencyHash);
  if (existing) return existing.id;
  throw new PublishPreconditionError(
    'PUBLISH_PRECONDITION_LEDGER',
    'The staged Evidence_Snapshot could not be published after a revision conflict',
  );
}

/** True when `error` is a Prisma P2002 unique-constraint violation. */
function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === PRISMA_UNIQUE_VIOLATION
  );
}

/**
 * True when `error` is the DB immutability trigger firing (`P0001` with message
 * `SNAPSHOT_FROZEN`, raised by `diag_guard_snapshot` / `diag_guard_child` in
 * `diagnostics_evidence_engine_raw.sql`). The raw-query error surfaces as a
 * `PrismaClientKnownRequestError` with code `P0001`; the message carries the
 * raised text.
 */
function isSnapshotFrozenTrigger(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P0001' &&
    typeof error.message === 'string' &&
    error.message.includes('SNAPSHOT_FROZEN')
  );
}

/**
 * App-level SNAPSHOT_FROZEN guard (R27.5). Refuses to mutate a published /
 * frozen Evidence_Snapshot BEFORE any write is attempted, so the service never
 * issues a doomed statement and surfaces a typed {@link SnapshotFrozenError}
 * rather than relying solely on the DB trigger. Write paths that mutate a
 * Snapshot or its children (e.g. a future re-stage or correction) call this
 * first; the DB triggers remain the row-level backstop (P0001 SNAPSHOT_FROZEN).
 * Exported for those write paths and for tests.
 */
export async function assertSnapshotWritable(
  client: typeof prisma | PrismaTransactionClient,
  snapshotId: string,
  tenantKey: string,
): Promise<void> {
  const snapshot = await client.evidenceSnapshot.findFirst({
    where: { id: snapshotId, tenantKey },
    select: { frozen: true, status: true },
  });
  if (snapshot && (snapshot.frozen || snapshot.status === 'published')) {
    throw new SnapshotFrozenError();
  }
}

/** Singleton instance for app-wide use. */
export const snapshotService = createSnapshotService();

// Referenced to keep the open-state list in sync with the migration's partial
// unique index; exported for the runner (task 15.2) and tests.
export { OPEN_JOB_STATES };
