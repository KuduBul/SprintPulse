import 'server-only';

/**
 * Extraction phases with the Page_Ledger (task 15.3).
 *
 * This module supplies the per-phase body that {@link
 * createExtractionJobRunner} (task 15.2) injects through its single
 * {@link PhaseStepFn} seam: `(job) => Promise<PhaseStepOutcome>`. The runner
 * owns the lease, step-budget loop, timeout/attempts accounting and
 * cancellation; this file owns what one step *does* inside a phase — the source
 * requests, the deterministic Page_Ledger rows, the atomic payload writes, the
 * rate-limit parking and the per-endpoint request counting.
 *
 * Phases (design "Phases, stored on the job"):
 *   - DISCOVER:      resolve the iteration + earlier iterations of the Scope,
 *                    build the board/status Configuration_Snapshot, verify the
 *                    Sprint/Flagged fields and the capability report; the
 *                    resolved config is persisted on `ExtractionJob.phaseCursor`
 *                    (the `ConfigurationSnapshot` ROW is written in CALCULATE,
 *                    task 15.5, because its `snapshotId` FK needs the staged
 *                    EvidenceSnapshot — see "Seam notes" below).
 *   - SEARCH:        members JQL pages (`"<sprintField>" = <id>`), one ledger
 *                    page per source page, `nextPageToken` continuation.
 *   - SUPPLEMENTARY: board-filter pass (`filter = <id> AND updated >= …`) with
 *                    the `project in (…)` fallback, then the Sprint changelog
 *                    filter that keeps only candidates whose iteration history
 *                    references this Iteration; a `DIAGNOSTICS_SUPPLEMENTARY_MAX_ITEMS`
 *                    cap raises `SUPPLEMENTARY_CAP_REACHED`; plus the R14.7
 *                    by-IDs recheck of items from the previous published Snapshot.
 *   - HISTORY:       bulk changelog batches (deterministic 250–500 ID batches),
 *                    per-item `GET …/changelog` fallback for failed/forbidden
 *                    batches; cursor-loop detection via the pure core.
 *
 * Ledger mechanics (critical, design "Page plan and ledger"):
 *   - Deterministic `sequenceKey` / `pageIndex` so a replay rebuilds identical
 *     rows: `discover:*`, `search`, `supp`, `supp-history:{batchNo}`,
 *     `recheck:{id}`, `hist:bulk:{batchNo}`, `hist:item:{sourceId}` with
 *     `pageIndex` the 0-based continuation page within a sequence.
 *   - A `PageLedgerEntry` is written `pending` BEFORE the request; the fetched
 *     `RawPayload` and the flip to `completed`/`failed` happen in the SAME
 *     Prisma `$transaction`, so a page is atomic (R10.6, R11.3).
 *   - Resume picks the first non-`completed` ledger entry in
 *     (phaseOrder, sequenceKey, pageIndex) order and never re-requests a
 *     completed page (R11.5, Property 26).
 *   - Cursor loop (a continuation cursor already followed in the same
 *     sequence) → the page is `failed` with `CURSOR_LOOP` (R10.9), reusing
 *     `core/pagination.ts` `unionPages`.
 *   - Rate waits: `rateLimiter.acquire` refusing, or `recordResponse` returning
 *     a gate, parks the job `waiting_rate_limit` with `resumeAt`; the waited
 *     time is added to `rateWaitMs` so it is excluded from `JOB_TIMEOUT`
 *     (R11.11). The runner resumes after `resumeAt`.
 *   - Every request ACTUALLY sent increments the per-job request counter via
 *     the adapter's `onRequest` hook with the logical endpoint name (R12.13).
 *
 * SAFETY: no credential value is read, logged or stored here. `RawPayload`
 * bodies are the verbatim source payloads the adapter returns (the mapper has
 * already pseudonymised people on the neutral `SourceItem`; the raw body is
 * retained for replay per R10.12 and is never returned by any API). All raw SQL
 * uses Prisma tagged-template parameterisation; identifiers are the Prisma
 * field names, double-quoted exactly as declared.
 *
 * Requirements: 8.1, 8.8, 8.9, 8.10, 10.1, 10.2, 10.3, 10.4, 10.6, 10.9, 10.10,
 * 10.12, 11.3, 11.5, 12.6, 14.7, 28.1.
 */
import { Prisma, type ExtractionJob } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import {
  connectionService as defaultConnectionService,
  type ConnectionService,
} from '@/lib/services/connectionService';
import {
  rateLimiter as defaultRateLimiter,
  type RateLimiter,
  type RetryDecision,
  type WaitReason,
} from '@/lib/services/rateLimiter';
import {
  requestCounter as defaultRequestCounter,
  type RequestCounter,
} from '@/lib/services/requestCounter';
import {
  snapshotService as defaultSnapshotService,
  type SnapshotService,
  PublishPreconditionError,
} from '@/lib/services/snapshotService';
import { getJobEnv, type JobEnv } from '@/lib/diagnostics/env';
import { pseudonymService } from '@/lib/services/pseudonymService';
import type { PhaseStepFn, PhaseStepOutcome } from '@/lib/services/extractionJobRunner';
import { RulesetRejectedError } from '@/lib/diagnostics/core/ruleSet';
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import type {
  ConnectorContext,
  ConnectorPort,
  Page,
  PageRequest,
  SourceBoardConfig,
} from '@/lib/diagnostics/connectors/port';
import type { EndpointName } from '@/lib/diagnostics/connectors/jira/endpoints';
import type { RequestHookContext } from '@/lib/diagnostics/connectors/jira/httpClient';
import type { SourceItem, SourceHistory } from '@/lib/diagnostics/connectors/jira/mapJiraPayload';
import type {
  CapabilityReport,
  IterationSummary,
  TeamConfiguration,
} from '@/lib/diagnostics/core/types';
import {
  blockerCategoryFieldNameOf,
  deriveRequestOptions,
  requestedFieldNames,
} from '@/lib/diagnostics/connectors/jira/requestOptions';
import { batchChangelogIds } from '@/lib/diagnostics/core/pagination';

/** Wait before re-trying a page whose request timed out or failed at the network level. */
const TRANSIENT_RETRY_DELAY_MS = 5_000;

/**
 * True for a request that timed out (the HTTP client's AbortController fires an
 * `AbortError` / `TimeoutError`) or failed at the network level (`fetch` throws a
 * `TypeError`, often "fetch failed", with a socket/DNS `cause`). Such a failure
 * says nothing about the data, so the page is retried rather than the step
 * failing. Programming errors (validation, allow-list guard) are not transient.
 */
export function isTransientRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  if (error.name === 'TypeError' && /fetch failed|network|socket|ECONNRESET|ETIMEDOUT|terminated/i.test(error.message)) {
    return true;
  }
  const cause = (error as { cause?: { code?: unknown } }).cause;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_[A-Z_]+)$/.test(code);
}

// ---------------------------------------------------------------------------
// Constants: phase order and ledger sequence keys
// ---------------------------------------------------------------------------

/**
 * Source-request phases this module advances, in order. NORMALIZE / CALCULATE /
 * PUBLISH are staging phases (tasks 15.5 / 15.6) that do no source I/O; when the
 * job reaches NORMALIZE this body hands back to the runner (see {@link runPhaseStep}).
 */
const SOURCE_PHASES = ['DISCOVER', 'SEARCH', 'SUPPLEMENTARY', 'HISTORY'] as const;
type SourcePhase = (typeof SOURCE_PHASES)[number];

/** The phase that follows HISTORY; the runner drives it via snapshotService (task 15.5). */
const FIRST_STAGING_PHASE = 'NORMALIZE';

/**
 * Deterministic DISCOVER ledger sequence keys, in the order they are attempted.
 * Each is a single page (`pageIndex` 0) that performs one logical discovery
 * request group.
 */
const DISCOVER_SEQUENCES = [
  'discover:iteration',
  'discover:earlier',
  'discover:config',
  'discover:fields',
  'discover:capabilities',
] as const;
type DiscoverSequence = (typeof DISCOVER_SEQUENCES)[number];

/** Ledger status values (mirror the schema comment on `PageLedgerEntry.status`). */
type LedgerStatus = 'pending' | 'completed' | 'failed';

// ---------------------------------------------------------------------------
// phaseCursor shape persisted on ExtractionJob.phaseCursor (Json?)
// ---------------------------------------------------------------------------

/**
 * Everything DISCOVER resolves and later phases replay, persisted on
 * `ExtractionJob.phaseCursor`. It carries NO credentials and no PII — only
 * source IDs, the neutral board/status config, resolved field IDs and the
 * capability report. It is the single source of truth for SEARCH /
 * SUPPLEMENTARY / HISTORY so a resumed job never re-discovers.
 */
interface PhaseCursor {
  /** Source Scope (board) ID from the Connection_Scope row. */
  scopeId: string;
  /** Connection's site ID (cloudId / host) for the Rate_Limiter gate key. */
  siteId: string;
  /**
   * Resolved Sprint / Flagged field IDs (verified in DISCOVER), plus the blocker
   * category field when configured by name. `blockerCategoryFieldId` is optional
   * so cursors written before it existed stay valid.
   */
  fields: {
    iterationFieldId: string | null;
    blockingFieldId: string | null;
    blockerCategoryFieldId?: string | null;
  };
  /** Neutral board + status config (the Configuration_Snapshot content, R28.1). */
  boardConfig: SourceBoardConfig | null;
  /** Capability report derived in DISCOVER (stored verbatim for the Snapshot). */
  capabilityReport: CapabilityReport | null;
  /** The selected Iteration summary (for supplementary date window + scope link). */
  iteration: IterationSummary | null;
  /** Earlier closed Iterations of the same Scope, for carry-over (R17). */
  earlierIterationIds: string[];
  /** Same Iterations with state and dates (absent on cursors from older jobs). */
  earlierIterations?: IterationSummary[];
  /** Member Work_Item source IDs found by SEARCH (sorted, deduped). */
  memberIds: string[];
  /** Supplementary candidate IDs kept after the changelog filter (sorted). */
  supplementaryIds: string[];
  /** True once the supplementary cap was hit (R8.10). */
  supplementaryCapReached: boolean;
  /** Item IDs to recheck by ID from the previous published Snapshot (R14.7). */
  recheckIds: string[];
  /**
   * Recheck IDs that the by-ID search FOUND (sorted). Their changelog is fetched
   * in HISTORY like any other retrieved Work_Item, so their membership is known
   * instead of staying unknown (absent on cursors written before this field).
   */
  recheckFoundIds?: string[];
}

function emptyCursor(scopeId: string, siteId: string): PhaseCursor {
  return {
    scopeId,
    siteId,
    fields: { iterationFieldId: null, blockingFieldId: null },
    boardConfig: null,
    capabilityReport: null,
    iteration: null,
    earlierIterationIds: [],
    memberIds: [],
    supplementaryIds: [],
    supplementaryCapReached: false,
    recheckIds: [],
  };
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface ExtractionPhasesDeps {
  connectionService?: Pick<ConnectionService, 'getContext'>;
  rateLimiter?: RateLimiter;
  requestCounter?: RequestCounter;
  /**
   * Staging driver for the NORMALIZE/CALCULATE and PUBLISH phases (tasks 15.5,
   * 15.6). `buildAndStage` reads only stored payloads and writes the staged
   * EvidenceSnapshot; `publish` atomically publishes it. Defaults to the real
   * singleton. Injected so the staging phases stay testable.
   */
  snapshotService?: Pick<SnapshotService, 'buildAndStage' | 'publish'>;
  /**
   * Factory for the connector port, bound to the job's request counter via the
   * `onRequest` hook. Defaults to the real Jira adapter wired with the tenant
   * pseudonymiser. The factory receives the per-request hook so every request
   * actually sent is counted (R12.13).
   */
  createAdapter?: (
    tenantKey: string,
    onRequest: (ctx: RequestHookContext) => Promise<void>,
  ) => ConnectorPort<SourceItem, SourceHistory>;
  /** Job env reader (supplementary cap, batch sizes). Defaults to the typed env. */
  getJobEnv?: () => JobEnv;
  /** Injected clock for deterministic rate-wait accounting (ms since epoch). */
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Factory — returns the runPhaseStep the runner injects
// ---------------------------------------------------------------------------

/**
 * Build the injectable {@link PhaseStepFn}. Wire it into the runner with
 * `createExtractionJobRunner({ runPhaseStep: createExtractionPhases(deps) })`.
 */
export function createExtractionPhases(deps: ExtractionPhasesDeps = {}): PhaseStepFn {
  const connections = deps.connectionService ?? defaultConnectionService;
  const limiter = deps.rateLimiter ?? defaultRateLimiter;
  const counter = deps.requestCounter ?? defaultRequestCounter;
  const snapshots = deps.snapshotService ?? defaultSnapshotService;
  const readJobEnv = deps.getJobEnv ?? getJobEnv;
  const nowMs = deps.now ?? (() => Date.now());

  const makeAdapter =
    deps.createAdapter ??
    ((tenantKey: string, onRequest: (ctx: RequestHookContext) => Promise<void>) =>
      createJiraAdapter({
        pseudonymize: (raw: string) => pseudonymService.ref(tenantKey, raw),
        onRequest,
      }));

  // -------------------------------------------------------------------------
  // Per-page ledger primitives (deterministic key + atomic write)
  // -------------------------------------------------------------------------

  /**
   * Resume helper: has this (sequenceKey, pageIndex) page already `completed`?
   * A completed page is never re-requested (R11.5). A `pending`/`failed`/absent
   * row means the page must be (re)attempted.
   */
  async function isPageCompleted(
    jobId: string,
    sequenceKey: string,
    pageIndex: number,
  ): Promise<boolean> {
    const row = await prisma.pageLedgerEntry.findUnique({
      where: { jobId_sequenceKey_pageIndex: { jobId, sequenceKey, pageIndex } },
      select: { status: true },
    });
    return row?.status === 'completed';
  }

  /** Read the stored request cursors already followed for a sequence (loop guard, R10.9). */
  async function followedCursors(jobId: string, sequenceKey: string): Promise<Set<string>> {
    const rows = await prisma.pageLedgerEntry.findMany({
      where: { jobId, sequenceKey },
      select: { requestCursor: true },
    });
    const set = new Set<string>();
    for (const r of rows) if (r.requestCursor) set.add(r.requestCursor);
    return set;
  }

  /**
   * Insert the ledger row `pending` BEFORE the request (R10.6, R11.3). Idempotent
   * under the `@@unique([jobId, sequenceKey, pageIndex])` constraint: a replay of
   * a page whose pending row already exists is a no-op insert, so the same request
   * is attempted at most once per ledger position.
   */
  async function writePending(args: {
    job: ExtractionJob;
    phase: SourcePhase;
    sequenceKey: string;
    pageIndex: number;
    endpoint: EndpointName;
    requestCursor: string | null;
    itemSet?: string[];
  }): Promise<void> {
    const { job, phase, sequenceKey, pageIndex, endpoint, requestCursor, itemSet } = args;
    await prisma.$executeRaw`
      INSERT INTO "PageLedgerEntry"
        ("id", "tenantKey", "jobId", "phase", "sequenceKey", "pageIndex",
         "endpoint", "itemSet", "requestCursor", "itemCount", "attempts",
         "status", "createdAt")
      VALUES
        (gen_random_uuid(), ${job.tenantKey}, ${job.id}, ${phase}, ${sequenceKey},
         ${pageIndex}, ${endpoint},
         ${itemSet ? JSON.stringify(itemSet) : null}::jsonb,
         ${requestCursor}, 0, 0, 'pending', NOW())
      ON CONFLICT ("jobId", "sequenceKey", "pageIndex") DO NOTHING
    `;
  }

  /**
   * Atomically flip the pending ledger row to its terminal page status and store
   * the RawPayload in the SAME transaction (R10.6, R11.3). Also increments
   * `attempts`, records `httpStatus`, `responseCursor`, `itemCount` and, for a
   * completed page, bumps the job's `pagesCompleted` / `itemsRetrieved` and the
   * `progressMarker` (count of completed pages + phase index) so the runner's
   * step-attempt accounting sees progress (R11.5).
   */
  async function completePage(args: {
    job: ExtractionJob;
    phase: SourcePhase;
    sequenceKey: string;
    pageIndex: number;
    status: Exclude<LedgerStatus, 'pending'>;
    httpStatus: number | null;
    responseCursor: string | null;
    itemCount: number;
    failureCode: string | null;
    rawPayload: unknown;
  }): Promise<void> {
    const {
      job,
      phase,
      sequenceKey,
      pageIndex,
      status,
      httpStatus,
      responseCursor,
      itemCount,
      failureCode,
      rawPayload,
    } = args;
    const phaseIndex = SOURCE_PHASES.indexOf(phase);

    await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE "PageLedgerEntry"
        SET "status" = ${status},
            "httpStatus" = ${httpStatus},
            "responseCursor" = ${responseCursor},
            "itemCount" = ${itemCount},
            "failureCode" = ${failureCode},
            "attempts" = "attempts" + 1,
            "fetchedAt" = NOW()
        WHERE "jobId" = ${job.id}
          AND "sequenceKey" = ${sequenceKey}
          AND "pageIndex" = ${pageIndex}
          AND "status" <> 'completed'
        RETURNING "id"
      `;
      const ledger = rows[0];
      // Already completed by a concurrent/previous run: nothing to persist again.
      if (!ledger) return;

      // Store the raw payload in the SAME transaction as the status flip, so a
      // completed/failed page always has its payload (or none) atomically. Only
      // completed pages carry a payload needed later by buildAndStage (R10.12).
      if (status === 'completed') {
        await tx.$executeRaw`
          INSERT INTO "RawPayload" ("id", "tenantKey", "ledgerId", "body", "fetchedAt")
          VALUES (gen_random_uuid(), ${job.tenantKey}, ${ledger.id},
                  ${JSON.stringify(rawPayload ?? null)}::jsonb, NOW())
          ON CONFLICT ("ledgerId") DO NOTHING
        `;
        await tx.$executeRaw`
          UPDATE "ExtractionJob"
          SET "pagesCompleted" = "pagesCompleted" + 1,
              "itemsRetrieved" = "itemsRetrieved" + ${itemCount},
              "progressMarker" = (
                SELECT COUNT(*)::int FROM "PageLedgerEntry"
                WHERE "jobId" = ${job.id} AND "status" = 'completed'
              ) + ${phaseIndex},
              "updatedAt" = NOW()
          WHERE "id" = ${job.id}
        `;
      }
    });
  }

  /** Persist the resolved phase cursor and the current phase on the job. */
  async function saveCursor(
    jobId: string,
    cursor: PhaseCursor,
    phase: string,
  ): Promise<void> {
    await prisma.extractionJob.update({
      where: { id: jobId },
      data: { phaseCursor: cursor as unknown as Prisma.InputJsonValue, phase },
    });
  }

  /** Advance the job to the next phase (resetting nothing the ledger owns). */
  async function advancePhase(jobId: string, nextPhase: string): Promise<void> {
    await prisma.extractionJob.update({
      where: { id: jobId },
      data: { phase: nextPhase },
    });
  }

  // -------------------------------------------------------------------------
  // Rate-limit parking: set waiting_rate_limit + resumeAt + accumulate rateWaitMs
  // -------------------------------------------------------------------------

  /**
   * Park the job on a rate-limit instruction (R11.6, R11.8, R12.6). Sets
   * `state='waiting_rate_limit'`, `resumeAt`, `waitReason`, and ADDS the wait
   * duration (`resumeAt - now`, floored at 0) to `rateWaitMs` so the wait is
   * excluded from `JOB_TIMEOUT` (R11.11). Returns a `waiting` outcome; the
   * runner ends the invocation and a later claim resumes after `resumeAt`.
   */
  async function park(
    job: ExtractionJob,
    resumeAt: Date,
    reason: WaitReason,
  ): Promise<PhaseStepOutcome> {
    const waitMs = Math.max(0, resumeAt.getTime() - nowMs());
    await prisma.$executeRaw`
      UPDATE "ExtractionJob"
      SET "state" = 'waiting_rate_limit',
          "resumeAt" = ${resumeAt},
          "waitReason" = ${reason},
          "rateWaitMs" = "rateWaitMs" + ${waitMs},
          "updatedAt" = NOW()
      WHERE "id" = ${job.id} AND "tenantKey" = ${job.tenantKey}
    `;
    return { kind: 'waiting', progressed: false };
  }

  /** Clear a rate-wait and move back to running (used after a resume succeeds). */
  async function clearWait(job: ExtractionJob): Promise<void> {
    if (job.state !== 'waiting_rate_limit' && job.resumeAt === null) return;
    await prisma.$executeRaw`
      UPDATE "ExtractionJob"
      SET "state" = CASE WHEN "state" = 'waiting_rate_limit' THEN 'running' ELSE "state" END,
          "resumeAt" = NULL,
          "waitReason" = NULL,
          "updatedAt" = NOW()
      WHERE "id" = ${job.id} AND "tenantKey" = ${job.tenantKey}
    `;
  }

  // -------------------------------------------------------------------------
  // One gated source request: acquire → send → recordResponse → branch
  // -------------------------------------------------------------------------

  /**
   * Outcome of a single gated page fetch. `ok` carries the port page; `park`
   * asks the caller to stop and wait; `retry` asks to back off then re-attempt;
   * `auth` pauses the job for re-authorisation; `item_forbidden` tells the
   * caller the item was excluded (R12.8).
   */
  type FetchOutcome<T> =
    | { kind: 'ok'; page: Page<T> }
    | { kind: 'park'; resumeAt: Date; reason: WaitReason }
    | { kind: 'retry'; delayMs: number }
    | { kind: 'auth' }
    | { kind: 'item_forbidden' };

  /**
   * Acquire a rate slot, run the fetch, then record the response and translate
   * the Rate_Limiter's decision (design's response-handling table) into a
   * {@link FetchOutcome}. The `fetch` closure performs exactly one source
   * request via the adapter (whose `onRequest` hook increments the counter), so
   * a refused `acquire` consumes no budget and is never counted (R12.13).
   */
  async function gatedFetch<T>(
    ctx: { tenantKey: string; siteId: string; connectionId: string },
    itemScoped: boolean,
    attempt: number,
    fetch: () => Promise<Page<T>>,
  ): Promise<FetchOutcome<T>> {
    const acquired = await limiter.acquire({ tenantKey: ctx.tenantKey, siteId: ctx.siteId });
    if (!acquired.ok) {
      return { kind: 'park', resumeAt: acquired.resumeAt, reason: acquired.reason };
    }

    let page: Page<T>;
    try {
      page = await fetch();
    } catch (error) {
      // A request that timed out (the HTTP client aborts after its timeout) or
      // failed at the network level is TRANSIENT: back off and retry the same
      // page, exactly like a 503 without Retry-After, instead of failing the
      // whole step. Anything else is a real defect and still propagates.
      if (!isTransientRequestError(error)) throw error;
      return { kind: 'retry', delayMs: TRANSIENT_RETRY_DELAY_MS };
    }

    const decision: RetryDecision = await limiter.recordResponse(
      { tenantKey: ctx.tenantKey, siteId: ctx.siteId, connectionId: ctx.connectionId },
      { status: page.httpStatus, rateHeaders: page.rateHeaders },
      undefined,
      { itemScoped, attempt },
    );

    switch (decision.kind) {
      case 'ok':
        return { kind: 'ok', page };
      case 'wait':
        return { kind: 'park', resumeAt: decision.resumeAt, reason: decision.reason };
      case 'retry':
        return { kind: 'retry', delayMs: decision.delayMs };
      case 'auth':
        return { kind: 'auth' };
      case 'item_forbidden':
        return { kind: 'item_forbidden' };
    }
  }

  // =========================================================================
  // DISCOVER
  // =========================================================================

  /**
   * DISCOVER resolves the iteration, earlier iterations, board/status config,
   * fields and capabilities, recording one completed ledger page per discovery
   * sequence and persisting the result on `phaseCursor`. Each sequence's raw
   * payload (iteration summary, earlier list, board config, field list,
   * capability report) is stored so CALCULATE can build the
   * `ConfigurationSnapshot` and `capabilityReport` from stored data only.
   */
  async function runDiscover(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    scopeId: string,
    config: Partial<TeamConfiguration>,
  ): Promise<PhaseStepOutcome> {
    const cursor = (job.phaseCursor as unknown as PhaseCursor | null) ?? emptyCursor(scopeId, gate.siteId);
    const blockerCategoryFieldName = blockerCategoryFieldNameOf(config);

    // Resume at the first non-completed DISCOVER sequence (R11.5).
    for (const seq of DISCOVER_SEQUENCES) {
      if (await isPageCompleted(job.id, seq, 0)) continue;

      const outcome = await runDiscoverSequence(
        job,
        ctx,
        adapter,
        gate,
        scopeId,
        seq,
        cursor,
        blockerCategoryFieldName,
      );
      // A sequence either parks/retries/auths (stop this step) or completes and
      // we continue to the next sequence within the same step (budget permitting
      // — the runner loop re-enters us, but DISCOVER is cheap so we also fall
      // through to the next sequence inline after a completed one).
      if (outcome.kind !== 'continue') return outcome;
      // Persist the cursor progress after each completed discovery sequence.
      await saveCursor(job.id, cursor, 'DISCOVER');
      return { kind: 'continue', progressed: true };
    }

    // All DISCOVER sequences completed: resolve recheck IDs from the previous
    // published Snapshot (R14.7) and move to SEARCH.
    cursor.recheckIds = await previousSnapshotItemIds(job);
    // Record which optional fields this job requested, once, as DISCOVER ends.
    // Derived from the frozen config and the category field resolved above, so a
    // restage can tell what was retrieved. Re-running writes the same value.
    const requestedFields = requestedFieldNames(
      deriveRequestOptions(config, cursor.fields.blockerCategoryFieldId ?? null),
    );
    await prisma.extractionJob.update({
      where: { id: job.id },
      data: {
        phaseCursor: cursor as unknown as Prisma.InputJsonValue,
        phase: 'SEARCH',
        requestedFields: requestedFields as unknown as Prisma.InputJsonValue,
      },
    });
    return { kind: 'continue', progressed: true };
  }

  /** Run and complete a single DISCOVER sequence page. */
  async function runDiscoverSequence(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    scopeId: string,
    seq: DiscoverSequence,
    cursor: PhaseCursor,
    blockerCategoryFieldName: string | undefined,
  ): Promise<PhaseStepOutcome> {
    await writePending({
      job,
      phase: 'DISCOVER',
      sequenceKey: seq,
      pageIndex: 0,
      endpoint: endpointForDiscover(seq),
      requestCursor: null,
    });

    // Each discovery call is a small, non-paged read. We gate the first request
    // of each sequence through the limiter so budgets apply uniformly.
    const acquired = await limiter.acquire({ tenantKey: gate.tenantKey, siteId: gate.siteId });
    if (!acquired.ok) return park(job, acquired.resumeAt, acquired.reason);

    try {
      let payload: unknown;
      let itemCount = 0;

      switch (seq) {
        case 'discover:iteration': {
          const iteration = await adapter.get_iteration(ctx, job.iterationId);
          cursor.iteration = iteration;
          cursor.scopeId = iteration.scopeId || scopeId;
          payload = iteration;
          itemCount = 1;
          break;
        }
        case 'discover:earlier': {
          const summaries = new Map<string, IterationSummary>();
          const earlier = await listEarlierIterations(
            ctx,
            adapter,
            cursor.scopeId || scopeId,
            cursor.iteration,
            summaries,
          );
          cursor.earlierIterationIds = earlier;
          // Additive: dates and state for `team_percentile` baseline selection.
          cursor.earlierIterations = earlier
            .map((id) => summaries.get(id))
            .filter((it): it is IterationSummary => it !== undefined);
          payload = { earlierIterationIds: earlier };
          itemCount = earlier.length;
          break;
        }
        case 'discover:config': {
          const config = await adapter.get_scope_config(ctx, cursor.scopeId || scopeId);
          cursor.boardConfig = config;
          payload = config;
          itemCount = config.statuses.length;
          break;
        }
        case 'discover:fields': {
          const fields = await adapter.resolve_fields(
            ctx,
            blockerCategoryFieldName === undefined ? undefined : { blockerCategoryFieldName },
          );
          cursor.fields = {
            iterationFieldId: fields.iterationFieldId,
            blockingFieldId: fields.blockingFieldId,
            // Written only when a category field is configured, so cursors for
            // other configurations keep their previous shape.
            ...(blockerCategoryFieldName === undefined
              ? {}
              : { blockerCategoryFieldId: fields.blockerCategoryFieldId ?? null }),
          };
          payload = fields;
          itemCount = 0;
          break;
        }
        case 'discover:capabilities': {
          const report = await adapter.describe_capabilities(ctx);
          cursor.capabilityReport = report;
          payload = report;
          itemCount = report.entries.length;
          break;
        }
      }

      await completePage({
        job,
        phase: 'DISCOVER',
        sequenceKey: seq,
        pageIndex: 0,
        status: 'completed',
        httpStatus: 200,
        responseCursor: null,
        itemCount,
        failureCode: null,
        rawPayload: payload,
      });
      return { kind: 'continue', progressed: true };
    } catch {
      // A discovery read threw (allow-list guard, network, non-2xx get_iteration).
      // Mark the page failed; the runner's step-attempt accounting retries, and
      // JOB_ATTEMPTS_EXHAUSTED eventually terminates a persistent failure.
      await completePage({
        job,
        phase: 'DISCOVER',
        sequenceKey: seq,
        pageIndex: 0,
        status: 'failed',
        httpStatus: null,
        responseCursor: null,
        itemCount: 0,
        failureCode: 'DISCOVERY_FAILED',
        rawPayload: null,
      });
      return { kind: 'continue', progressed: true };
    }
  }

  /** Logical endpoint for a DISCOVER sequence (for request counting + ledger). */
  function endpointForDiscover(seq: DiscoverSequence): EndpointName {
    switch (seq) {
      case 'discover:iteration':
        return 'sprint_get';
      case 'discover:earlier':
        return 'sprint_list';
      case 'discover:config':
        return 'board_config';
      case 'discover:fields':
        return 'field_list';
      case 'discover:capabilities':
        // Capability derivation performs no new request in M1 (derived from
        // already-resolved fields); counted under field_list's group would be
        // wrong, so it is tagged with its nearest logical read.
        return 'status_list';
    }
  }

  /** Earlier closed Iterations of the Scope (start strictly before this one), sorted. */
  async function listEarlierIterations(
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    scopeId: string,
    iteration: IterationSummary | null,
    summaries?: Map<string, IterationSummary>,
  ): Promise<string[]> {
    const thisStart = iteration?.startTime ? Date.parse(iteration.startTime) : Number.NaN;
    const ids: string[] = [];
    let cursor: string | null = null;
    // Page through the Scope's iterations once (offset paging via the adapter).
    for (let guard = 0; guard < 1000; guard += 1) {
      const page: Page<IterationSummary> = await adapter.list_iterations(ctx, scopeId, {
        sequenceKey: 'discover:earlier',
        cursor,
      });
      for (const it of page.items) {
        if (it.id === iteration?.id) continue;
        const start = it.startTime ? Date.parse(it.startTime) : Number.NaN;
        // Earlier = has a start strictly before this iteration's start.
        if (!Number.isNaN(thisStart) && !Number.isNaN(start) && start < thisStart) {
          ids.push(it.id);
          // Kept for baseline selection (R23.5): needs state and end time.
          summaries?.set(it.id, it);
        }
      }
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return Array.from(new Set(ids)).sort(compareIds);
  }

  /** Item source IDs recorded in the most recent published Snapshot (R14.7 recheck set). */
  async function previousSnapshotItemIds(job: ExtractionJob): Promise<string[]> {
    const snapshot = await prisma.evidenceSnapshot.findFirst({
      where: {
        tenantKey: job.tenantKey,
        connectionScopeId: job.connectionScopeId,
        iterationId: job.iterationId,
        status: 'published',
      },
      orderBy: { revision: 'desc' },
      select: { id: true },
    });
    if (!snapshot) return [];
    const items = await prisma.snapshotWorkItem.findMany({
      where: { snapshotId: snapshot.id, tenantKey: job.tenantKey },
      select: { sourceId: true },
    });
    return Array.from(new Set(items.map((i) => i.sourceId))).sort(compareIds);
  }

  // =========================================================================
  // SEARCH — members JQL pages
  // =========================================================================

  /**
   * SEARCH pages the members query `"<sprintField>" = <iterationId>` with
   * `nextPageToken`, one ledger page (`sequenceKey='search'`, `pageIndex=n`) per
   * source page, resuming at the first non-completed page and never re-requesting
   * a completed one (R8.1, R10.1, R11.5). Cursor loops → `CURSOR_LOOP` (R10.9).
   */
  async function runSearch(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    cursor: PhaseCursor,
  ): Promise<PhaseStepOutcome> {
    const seq = 'search';
    const nextPageIndex = await firstPendingPageIndex(job.id, seq);
    const { requestCursor } = await cursorForPage(job.id, seq, nextPageIndex);

    // Cursor-loop guard (R10.9): a continuation cursor already followed.
    if (requestCursor !== null && (await followedCursors(job.id, seq)).has(requestCursor)) {
      await failCursorLoop(job, 'SEARCH', seq, nextPageIndex, requestCursor);
      return { kind: 'continue', progressed: true };
    }

    await writePending({
      job,
      phase: 'SEARCH',
      sequenceKey: seq,
      pageIndex: nextPageIndex,
      endpoint: 'search_jql',
      requestCursor,
    });

    const req: PageRequest = { sequenceKey: seq, cursor: requestCursor };
    const outcome = await gatedFetch(gate, false, nextPageIndex, () =>
      adapter.fetch_work_items(ctx, cursor.scopeId, { kind: 'iteration_members', iterationId: job.iterationId }, req),
    );

    const done = await handlePageOutcome(job, 'SEARCH', seq, nextPageIndex, outcome, (page) => {
      const ids = page.items.map((i) => i.sourceId);
      cursor.memberIds = mergeSortedIds(cursor.memberIds, ids);
      return { items: ids.length, nextCursor: page.nextCursor, payload: page.rawPayload };
    });
    if (done.kind !== 'advanced') return done.outcome;

    // Persist member IDs as they accumulate.
    await saveCursor(job.id, cursor, 'SEARCH');

    if (done.lastPage) {
      await advancePhase(job.id, 'SUPPLEMENTARY');
    }
    return { kind: 'continue', progressed: true };
  }

  // =========================================================================
  // SUPPLEMENTARY — board-filter pass, changelog filter, cap, R14.7 recheck
  // =========================================================================

  /**
   * SUPPLEMENTARY runs the board-filter pass (`supp` pages), then the Sprint
   * changelog filter over the extra candidates (`supp-history:{batchNo}`),
   * keeping only candidates whose iteration history references this Iteration,
   * then the R14.7 by-ID recheck (`recheck:{id}`). The candidate count is capped
   * at `DIAGNOSTICS_SUPPLEMENTARY_MAX_ITEMS`; reaching it sets
   * `supplementaryCapReached` so CALCULATE can raise `SUPPLEMENTARY_CAP_REACHED`
   * (R8.10). When the board filter is unreadable the adapter falls back to
   * `project in (…)`; if neither is available the pass is skipped and the cap/partial
   * Quality_Issue is raised downstream.
   */
  async function runSupplementary(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    cursor: PhaseCursor,
    env: JobEnv,
  ): Promise<PhaseStepOutcome> {
    const updatedSince = cursor.iteration?.startTime;

    // --- 1) board-filter search pages (sequenceKey 'supp') -----------------
    const suppSeq = 'supp';
    const suppIndex = await firstPendingPageIndex(job.id, suppSeq);
    const suppCursorInfo = await cursorForPage(job.id, suppSeq, suppIndex);

    // Only run the board-filter pass while under the candidate cap and while the
    // pass has not yet reached its last page.
    const suppLastDone = await sequenceReachedLastPage(job.id, suppSeq);
    const underCap = cursor.supplementaryIds.length < env.supplementaryMaxItems;

    if (!suppLastDone && underCap) {
      if (
        suppCursorInfo.requestCursor !== null &&
        (await followedCursors(job.id, suppSeq)).has(suppCursorInfo.requestCursor)
      ) {
        await failCursorLoop(job, 'SUPPLEMENTARY', suppSeq, suppIndex, suppCursorInfo.requestCursor);
        return { kind: 'continue', progressed: true };
      }

      await writePending({
        job,
        phase: 'SUPPLEMENTARY',
        sequenceKey: suppSeq,
        pageIndex: suppIndex,
        endpoint: 'search_jql',
        requestCursor: suppCursorInfo.requestCursor,
      });

      const req: PageRequest = { sequenceKey: suppSeq, cursor: suppCursorInfo.requestCursor };
      const outcome = await gatedFetch(gate, false, suppIndex, () =>
        adapter.fetch_work_items(ctx, cursor.scopeId, { kind: 'supplementary', updatedSince }, req),
      );

      const done = await handlePageOutcome(job, 'SUPPLEMENTARY', suppSeq, suppIndex, outcome, (page) => {
        // Drop IDs already found by the members query (R8.9 dedupe).
        const memberSet = new Set(cursor.memberIds);
        const fresh = page.items.map((i) => i.sourceId).filter((id) => !memberSet.has(id));
        // Cap the candidate list (R8.10).
        const remaining = env.supplementaryMaxItems - cursor.supplementaryIds.length;
        const capped = fresh.slice(0, Math.max(0, remaining));
        if (capped.length < fresh.length) cursor.supplementaryCapReached = true;
        cursor.supplementaryIds = mergeSortedIds(cursor.supplementaryIds, capped);
        return { items: capped.length, nextCursor: page.nextCursor, payload: page.rawPayload };
      });
      if (done.kind !== 'advanced') return done.outcome;
      await saveCursor(job.id, cursor, 'SUPPLEMENTARY');
      return { kind: 'continue', progressed: true };
    }

    if (!underCap && !cursor.supplementaryCapReached) {
      cursor.supplementaryCapReached = true;
      await saveCursor(job.id, cursor, 'SUPPLEMENTARY');
    }

    // --- 2) Sprint changelog filter over candidates (supp-history:{batchNo}) ---
    // Bulk-fetch changelogs for the candidates and keep only those whose Sprint
    // iteration history references this Iteration. The remaining candidates'
    // histories are already retrieved, so HISTORY does not re-fetch them.
    const histDone = await runSupplementaryHistory(job, ctx, adapter, gate, cursor, env);
    if (histDone.kind !== 'advanced') return histDone.outcome;
    if (!histDone.lastPage) return { kind: 'continue', progressed: true };

    // --- 3) R14.7 by-ID recheck of previous-Snapshot items -----------------
    const recheckDone = await runRecheck(job, ctx, adapter, gate, cursor);
    if (recheckDone.kind !== 'advanced') return recheckDone.outcome;
    if (!recheckDone.lastItem) return { kind: 'continue', progressed: true };

    await advancePhase(job.id, 'HISTORY');
    return { kind: 'continue', progressed: true };
  }

  /**
   * Bulk changelog pass over supplementary candidates (the Sprint changelog
   * filter, step 4–5 of the design's pass). One `supp-history:{batchNo}` ledger
   * page per deterministic batch; the raw payload is stored so CALCULATE can
   * apply the "keep only candidates whose iteration history references the
   * Iteration" rule from stored data. Batches are built from the sorted
   * candidate ID list so a replay rebuilds identical batches (R10.2).
   */
  async function runSupplementaryHistory(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    cursor: PhaseCursor,
    _env: JobEnv,
  ): Promise<AdvanceResult> {
    const batches = batchChangelogIds(cursor.supplementaryIds);
    if (batches.length === 0) return { kind: 'advanced', lastPage: true };

    for (let batchNo = 0; batchNo < batches.length; batchNo += 1) {
      const seq = `supp-history:${batchNo}`;
      if (await isPageCompleted(job.id, seq, 0)) continue;

      const batch = batches[batchNo] ?? [];
      await writePending({
        job,
        phase: 'SUPPLEMENTARY',
        sequenceKey: seq,
        pageIndex: 0,
        endpoint: 'changelog_bulk',
        requestCursor: null,
        itemSet: batch,
      });
      const req: PageRequest = { sequenceKey: seq, cursor: null };
      const outcome = await gatedFetch(gate, false, 0, () =>
        adapter.fetch_flow_events(ctx, { itemIds: batch, fieldIds: [], mode: 'bulk' }, req),
      );
      const done = await handlePageOutcome(job, 'SUPPLEMENTARY', seq, 0, outcome, (page) => ({
        items: page.items.length,
        nextCursor: page.nextCursor,
        payload: page.rawPayload,
      }));
      if (done.kind !== 'advanced') return { kind: 'stopped', outcome: done.outcome };
      return { kind: 'advanced', lastPage: batchNo === batches.length - 1 && done.lastPage };
    }
    return { kind: 'advanced', lastPage: true };
  }

  /**
   * R14.7 recheck: one `recheck:{id}` ledger page per previous-Snapshot item
   * missing from both the members query and the supplementary pass; a single
   * by-IDs search (with the adapter's single-issue 404/403 probe) per item so
   * `DELETED_OR_MOVED` / `EXCLUDED_PERMISSION` can be assigned downstream (R14.1,
   * R14.3, R14.7). One retrieval request per item per job.
   */
  async function runRecheck(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    cursor: PhaseCursor,
  ): Promise<RecheckResult> {
    const found = new Set([...cursor.memberIds, ...cursor.supplementaryIds]);
    const missing = cursor.recheckIds.filter((id) => !found.has(id));
    if (missing.length === 0) return { kind: 'advanced', lastItem: true };

    for (let i = 0; i < missing.length; i += 1) {
      const id = missing[i] as string;
      const seq = `recheck:${id}`;
      if (await isPageCompleted(job.id, seq, 0)) continue;

      await writePending({
        job,
        phase: 'SUPPLEMENTARY',
        sequenceKey: seq,
        pageIndex: 0,
        endpoint: 'search_jql',
        requestCursor: null,
        itemSet: [id],
      });
      const req: PageRequest = { sequenceKey: seq, cursor: null };
      const outcome = await gatedFetch(gate, true, 0, () =>
        adapter.fetch_work_items(ctx, cursor.scopeId, { kind: 'by_ids', ids: [id] }, req),
      );
      let resolved = false;
      const done = await handlePageOutcome(job, 'SUPPLEMENTARY', seq, 0, outcome, (page) => {
        resolved = page.items.some((it) => it.sourceId === id);
        return { items: page.items.length, nextCursor: null, payload: page.rawPayload };
      });
      if (done.kind !== 'advanced') return { kind: 'stopped', outcome: done.outcome };
      if (resolved) {
        cursor.recheckFoundIds = mergeSortedIds(cursor.recheckFoundIds ?? [], [id]);
        await saveCursor(job.id, cursor, 'SUPPLEMENTARY');
      }
      return { kind: 'advanced', lastItem: i === missing.length - 1 };
    }
    return { kind: 'advanced', lastItem: true };
  }

  // =========================================================================
  // HISTORY — bulk changelog batches + per-item fallback
  // =========================================================================

  /**
   * HISTORY fetches changelog for every retrieved Work_Item (members +
   * supplementary) in deterministic 250–500-ID batches (R10.2). Each batch is a
   * `hist:bulk:{batchNo}` sequence paged with `nextPageToken`. A batch-level
   * 404/403 or outright failure falls back to per-item `hist:item:{sourceId}`
   * pages (`GET …/changelog`, never `expand=changelog`) (R10.4, R10.5). Cursor
   * loops → `CURSOR_LOOP` (R10.9). When every batch (and any fallback) has
   * completed, the job advances to NORMALIZE.
   */
  async function runHistory(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    cursor: PhaseCursor,
  ): Promise<PhaseStepOutcome> {
    // The full history set is members ∪ supplementary; supplementary candidates'
    // histories were fetched during the Sprint changelog filter, but HISTORY
    // re-batches the union so classification has one ledger per item. Batches are
    // built from the sorted union so a replay is identical (R10.2, R11.10).
    // Found recheck items (R14.7) are retrieved Work_Items too: without their
    // changelog their membership would stay unknown and they would wrongly stay
    // in the Snapshot (R8.7) on every later pull.
    const allIds = mergeSortedIds(
      mergeSortedIds(cursor.memberIds, cursor.supplementaryIds),
      cursor.recheckFoundIds ?? [],
    );
    const batches = batchChangelogIds(allIds);
    if (batches.length === 0) {
      await advancePhase(job.id, FIRST_STAGING_PHASE);
      return { kind: 'continue', progressed: true };
    }

    for (let batchNo = 0; batchNo < batches.length; batchNo += 1) {
      const seq = `hist:bulk:${batchNo}`;
      const batch = batches[batchNo] ?? [];

      // Per-item fallback was triggered for this batch on a prior step?
      if (await batchFellBack(job.id, batch)) {
        const fb = await runPerItemFallback(job, ctx, adapter, gate, batch);
        if (fb.kind !== 'advanced') return fb.outcome;
        if (fb.lastItem) continue;
        return { kind: 'continue', progressed: true };
      }

      const nextPageIndex = await firstPendingPageIndex(job.id, seq);
      if (await sequenceReachedLastPage(job.id, seq)) continue;

      const { requestCursor } = await cursorForPage(job.id, seq, nextPageIndex);
      if (requestCursor !== null && (await followedCursors(job.id, seq)).has(requestCursor)) {
        await failCursorLoop(job, 'HISTORY', seq, nextPageIndex, requestCursor);
        return { kind: 'continue', progressed: true };
      }

      await writePending({
        job,
        phase: 'HISTORY',
        sequenceKey: seq,
        pageIndex: nextPageIndex,
        endpoint: 'changelog_bulk',
        requestCursor,
        itemSet: batch,
      });

      const req: PageRequest = { sequenceKey: seq, cursor: requestCursor };
      const outcome = await gatedFetch(gate, false, nextPageIndex, () =>
        adapter.fetch_flow_events(ctx, { itemIds: batch, fieldIds: [], mode: 'bulk' }, req),
      );

      // A batch-level auth/forbidden or persistent failure → mark the bulk page
      // failed and fall back per-item on the next re-entry (R10.4).
      if (outcome.kind === 'auth') {
        await completePageFail(job, 'HISTORY', seq, nextPageIndex, null, 'FORBIDDEN');
        const latest = await reload(job);
        return park(latest, new Date(nowMs()), 'AUTH');
      }
      if (outcome.kind === 'item_forbidden') {
        // Bulk is not item-scoped; treat as a batch failure → per-item fallback.
        await completePageFail(job, 'HISTORY', seq, nextPageIndex, 403, 'BATCH_FORBIDDEN');
        return { kind: 'continue', progressed: true };
      }

      const done = await handlePageOutcome(job, 'HISTORY', seq, nextPageIndex, outcome, (page) => ({
        items: page.items.length,
        nextCursor: page.nextCursor,
        payload: page.rawPayload,
      }));
      if (done.kind !== 'advanced') return done.outcome;
      return { kind: 'continue', progressed: true };
    }

    await advancePhase(job.id, FIRST_STAGING_PHASE);
    return { kind: 'continue', progressed: true };
  }

  /** Per-item changelog fallback for a batch that failed/was forbidden (R10.4). */
  async function runPerItemFallback(
    job: ExtractionJob,
    ctx: ConnectorContext,
    adapter: ConnectorPort<SourceItem, SourceHistory>,
    gate: { tenantKey: string; siteId: string; connectionId: string },
    batch: string[],
  ): Promise<RecheckResult> {
    for (let i = 0; i < batch.length; i += 1) {
      const id = batch[i] as string;
      const seq = `hist:item:${id}`;
      if (await isPageCompleted(job.id, seq, 0)) continue;

      await writePending({
        job,
        phase: 'HISTORY',
        sequenceKey: seq,
        pageIndex: 0,
        endpoint: 'changelog_item',
        requestCursor: null,
        itemSet: [id],
      });
      const req: PageRequest = { sequenceKey: seq, cursor: null };
      const outcome = await gatedFetch(gate, true, 0, () =>
        adapter.fetch_flow_events(ctx, { itemIds: [id], fieldIds: [], mode: 'per_item' }, req),
      );
      // A per-item 403 excludes the item; record it as a completed (empty) page
      // so classification treats the item as excluded, not pending (R12.8).
      if (outcome.kind === 'item_forbidden') {
        await completePage({
          job,
          phase: 'HISTORY',
          sequenceKey: seq,
          pageIndex: 0,
          status: 'completed',
          httpStatus: 403,
          responseCursor: null,
          itemCount: 0,
          failureCode: 'EXCLUDED_PERMISSION',
          rawPayload: { excluded: 'EXCLUDED_PERMISSION', sourceId: id },
        });
        return { kind: 'advanced', lastItem: i === batch.length - 1 };
      }
      const done = await handlePageOutcome(job, 'HISTORY', seq, 0, outcome, (page) => ({
        items: page.items.length,
        nextCursor: null,
        payload: page.rawPayload,
      }));
      if (done.kind !== 'advanced') return { kind: 'stopped', outcome: done.outcome };
      return { kind: 'advanced', lastItem: i === batch.length - 1 };
    }
    return { kind: 'advanced', lastItem: true };
  }

  // =========================================================================
  // Shared page-outcome handling
  // =========================================================================

  interface AdvancedPage {
    kind: 'advanced';
    /** True when the just-completed page had no continuation cursor. */
    lastPage: boolean;
  }
  interface StoppedStep {
    kind: 'stopped';
    outcome: PhaseStepOutcome;
  }
  type HandleResult = AdvancedPage | StoppedStep;

  /** Advance result for sub-sequences that iterate batches/items. */
  type AdvanceResult = { kind: 'advanced'; lastPage: boolean } | { kind: 'stopped'; outcome: PhaseStepOutcome };
  type RecheckResult = { kind: 'advanced'; lastItem: boolean } | { kind: 'stopped'; outcome: PhaseStepOutcome };

  /**
   * Turn a {@link FetchOutcome} into a ledger write + step decision. On `ok` the
   * page is completed atomically with its payload and the `extract` closure
   * records items into the cursor and returns the item count / next cursor /
   * payload. On `park` / `retry` / `auth` the pending row is left for retry and
   * the job is parked (rate wait) or re-attempted, and the step stops.
   */
  async function handlePageOutcome<T>(
    job: ExtractionJob,
    phase: SourcePhase,
    seq: string,
    pageIndex: number,
    outcome: FetchOutcome<T>,
    extract: (page: Page<T>) => { items: number; nextCursor: string | null; payload: unknown },
  ): Promise<HandleResult> {
    switch (outcome.kind) {
      case 'ok': {
        const { items, nextCursor, payload } = extract(outcome.page);
        await completePage({
          job,
          phase,
          sequenceKey: seq,
          pageIndex,
          status: 'completed',
          httpStatus: outcome.page.httpStatus,
          responseCursor: nextCursor,
          itemCount: items,
          failureCode: null,
          rawPayload: payload,
        });
        return { kind: 'advanced', lastPage: nextCursor === null };
      }
      case 'park': {
        const latest = await reload(job);
        return { kind: 'stopped', outcome: await park(latest, outcome.resumeAt, outcome.reason) };
      }
      case 'retry': {
        // Back off within the step: persist a resumeAt so the runner re-enters
        // after the delay, charging it as rate-wait so it is excluded from the
        // timeout (design response table: delay beyond budget → persist resumeAt).
        const resumeAt = new Date(nowMs() + outcome.delayMs);
        const latest = await reload(job);
        return { kind: 'stopped', outcome: await park(latest, resumeAt, 'RATE_GATE') };
      }
      case 'auth': {
        const latest = await reload(job);
        return { kind: 'stopped', outcome: await park(latest, new Date(nowMs()), 'AUTH') };
      }
      case 'item_forbidden': {
        // The caller (recheck / per-item fallback) handles exclusion; for a
        // non-item-scoped page this should not occur. Complete as empty.
        await completePage({
          job,
          phase,
          sequenceKey: seq,
          pageIndex,
          status: 'completed',
          httpStatus: 403,
          responseCursor: null,
          itemCount: 0,
          failureCode: 'EXCLUDED_PERMISSION',
          rawPayload: null,
        });
        return { kind: 'advanced', lastPage: true };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Ledger query helpers
  // -------------------------------------------------------------------------

  /** First pageIndex in a sequence that is not `completed` (resume point, R11.5). */
  async function firstPendingPageIndex(jobId: string, seq: string): Promise<number> {
    const rows = await prisma.pageLedgerEntry.findMany({
      where: { jobId, sequenceKey: seq },
      select: { pageIndex: true, status: true },
      orderBy: { pageIndex: 'asc' },
    });
    for (const r of rows) if (r.status !== 'completed') return r.pageIndex;
    return rows.length; // next fresh page
  }

  /** Has the sequence completed a page whose responseCursor was null (last page)? */
  async function sequenceReachedLastPage(jobId: string, seq: string): Promise<boolean> {
    const row = await prisma.pageLedgerEntry.findFirst({
      where: { jobId, sequenceKey: seq, status: 'completed', responseCursor: null },
      select: { id: true },
    });
    return row !== null;
  }

  /** The request cursor to send for a page: the prior completed page's responseCursor. */
  async function cursorForPage(
    jobId: string,
    seq: string,
    pageIndex: number,
  ): Promise<{ requestCursor: string | null }> {
    if (pageIndex === 0) return { requestCursor: null };
    const prev = await prisma.pageLedgerEntry.findUnique({
      where: { jobId_sequenceKey_pageIndex: { jobId, sequenceKey: seq, pageIndex: pageIndex - 1 } },
      select: { responseCursor: true },
    });
    return { requestCursor: prev?.responseCursor ?? null };
  }

  /** True when a bulk batch has a failed bulk page → per-item fallback is due. */
  async function batchFellBack(jobId: string, batch: string[]): Promise<boolean> {
    if (batch.length === 0) return false;
    const seqPrefix = `hist:item:${batch[0]}`;
    const row = await prisma.pageLedgerEntry.findFirst({
      where: { jobId, sequenceKey: seqPrefix },
      select: { id: true },
    });
    if (row) return true;
    // Or a failed bulk page exists for this batch's bulk sequence.
    const failed = await prisma.pageLedgerEntry.findFirst({
      where: { jobId, phase: 'HISTORY', status: 'failed', failureCode: { in: ['BATCH_FORBIDDEN', 'FORBIDDEN'] }, itemSet: { equals: batch as unknown as Prisma.InputJsonValue } },
      select: { id: true },
    });
    return failed !== null;
  }

  /** Mark a page `failed` with a reason, no payload (atomic, R10.10). */
  async function completePageFail(
    job: ExtractionJob,
    phase: SourcePhase,
    seq: string,
    pageIndex: number,
    httpStatus: number | null,
    failureCode: string,
  ): Promise<void> {
    await completePage({
      job,
      phase,
      sequenceKey: seq,
      pageIndex,
      status: 'failed',
      httpStatus,
      responseCursor: null,
      itemCount: 0,
      failureCode,
      rawPayload: null,
    });
  }

  /** Mark a page `failed` with `CURSOR_LOOP` (R10.9). */
  async function failCursorLoop(
    job: ExtractionJob,
    phase: SourcePhase,
    seq: string,
    pageIndex: number,
    _loopCursor: string,
  ): Promise<void> {
    await writePending({
      job,
      phase,
      sequenceKey: seq,
      pageIndex,
      endpoint: phase === 'HISTORY' ? 'changelog_bulk' : 'search_jql',
      requestCursor: _loopCursor,
    });
    await completePageFail(job, phase, seq, pageIndex, null, 'CURSOR_LOOP');
  }

  /** Re-read the job row (progress markers / state may have changed). */
  async function reload(job: ExtractionJob): Promise<ExtractionJob> {
    const row = await prisma.extractionJob.findUnique({ where: { id: job.id } });
    return row ?? job;
  }

  // =========================================================================
  // Staging phases (NORMALIZE / CALCULATE / PUBLISH) — tasks 15.5 / 15.6
  // =========================================================================

  /**
   * Drive the non-source staging phases through `snapshotService`, reading only
   * stored payloads (no source request):
   *
   *   NORMALIZE / CALCULATE → `buildAndStage` writes the staged EvidenceSnapshot
   *     from stored payloads (map → normalize → evaluateEvidence), then the job
   *     advances to PUBLISH and the loop `continue`s.
   *   PUBLISH → `publish` atomically publishes the staged snapshot and marks the
   *     job `completed` + finalises request counts in its own transaction, so we
   *     return `done`. A `PublishPreconditionError` fails the job carrying its
   *     `.code` as the reason (R27.11); the runner records the failure.
   *
   * `buildAndStage` is idempotent (it replaces a prior staged snapshot but never
   * a published one), so a crash-and-resume between staging and publish re-stages
   * safely (R11.5).
   */
  async function runStagingStep(job: ExtractionJob): Promise<PhaseStepOutcome> {
    if (job.phase === 'PUBLISH') {
      try {
        await snapshots.publish(job.id);
      } catch (error) {
        if (error instanceof PublishPreconditionError) {
          return { kind: 'failed', progressed: false, failureReason: error.code };
        }
        throw error;
      }
      // publish() set the job terminal (completed) and finalised counts.
      return { kind: 'done', progressed: true };
    }

    // NORMALIZE or CALCULATE: stage from stored payloads, then advance to PUBLISH.
    try {
      await snapshots.buildAndStage(job.id);
    } catch (error) {
      // A rule set holding a prohibited term fails the job; nothing is staged
      // and no Observation is rendered (R25.8, R25.9).
      if (error instanceof RulesetRejectedError) {
        return { kind: 'failed', progressed: false, failureReason: 'RULESET_REJECTED' };
      }
      throw error;
    }
    await advancePhase(job.id, 'PUBLISH');
    return { kind: 'continue', progressed: true };
  }

  // =========================================================================
  // The injected PhaseStepFn
  // =========================================================================

  return async function runPhaseStep(job: ExtractionJob): Promise<PhaseStepOutcome> {
    const env = readJobEnv();

    // Staging phases (NORMALIZE / CALCULATE / PUBLISH) do no source I/O. They
    // are driven here by calling snapshotService, so the runner's step loop
    // carries a job all the way to a terminal state without a separate driver.
    if (!SOURCE_PHASES.includes(job.phase as SourcePhase)) {
      return runStagingStep(job);
    }

    // Resolve the Connector context (decrypts credentials in memory only) and
    // the source Scope (board) ID + site ID from the Connection_Scope / Connection.
    const scopeRow = await prisma.connectionScope.findFirst({
      where: { id: job.connectionScopeId, tenantKey: job.tenantKey },
      select: { scopeId: true },
    });
    const connRow = await prisma.diagnosticsConnection.findFirst({
      where: { id: job.connectionId, tenantKey: job.tenantKey },
      select: { siteId: true },
    });
    if (!scopeRow || !connRow) {
      // Scope/connection gone (revoked/deleted): nothing to extract. Park so the
      // runner's timeout eventually fails the job rather than spinning.
      return { kind: 'waiting', progressed: false };
    }
    const scopeId = scopeRow.scopeId;
    const siteId = connRow.siteId;
    const gate = { tenantKey: job.tenantKey, siteId, connectionId: job.connectionId };

    // The adapter's onRequest hook increments the per-job request counter for
    // every request ACTUALLY sent, tagged with the logical endpoint (R12.13).
    const onRequest = async (ctxReq: RequestHookContext): Promise<void> => {
      await counter.increment(job.id, job.tenantKey, ctxReq.endpoint);
    };

    const ctx: ConnectorContext = await resolveContext(job);
    const adapter = makeAdapter(job.tenantKey, onRequest) as ConnectorPort<SourceItem, SourceHistory>;

    // Clear a prior rate-wait now that we are claimed and resuming.
    await clearWait(job);

    const cursor =
      (job.phaseCursor as unknown as PhaseCursor | null) ?? emptyCursor(scopeId, siteId);
    // Keep the scope/site current on the cursor (DISCOVER may refine scopeId).
    if (!cursor.scopeId) cursor.scopeId = scopeId;
    if (!cursor.siteId) cursor.siteId = siteId;

    // Overlay the Sprint/Flagged field IDs that DISCOVER resolved onto the
    // connector context. getContext() returns a context with null field IDs
    // (resolution needs a source request); SEARCH/SUPPLEMENTARY/HISTORY build
    // JQL and changelog requests from ctx.fields, so without this the Sprint
    // field is unresolved and fetch_work_items throws (R7.5, R8.1, R10.3).
    if (cursor.fields) {
      ctx.fields = {
        iterationFieldId: cursor.fields.iterationFieldId ?? ctx.fields.iterationFieldId,
        blockingFieldId: cursor.fields.blockingFieldId ?? ctx.fields.blockingFieldId,
        blockerCategoryFieldId:
          cursor.fields.blockerCategoryFieldId ?? ctx.fields.blockerCategoryFieldId ?? null,
      };
    }

    // Optional field requests come from the job's FROZEN configuration version
    // (not the current head), so a refresh behaves as configured at request time.
    const frozenConfig = await loadFrozenConfig(job);
    ctx.requestOptions = deriveRequestOptions(
      frozenConfig,
      cursor.fields?.blockerCategoryFieldId ?? null,
    );

    switch (job.phase as SourcePhase) {
      case 'DISCOVER':
        return runDiscover(job, ctx, adapter, gate, scopeId, frozenConfig);
      case 'SEARCH':
        return runSearch(job, ctx, adapter, gate, cursor);
      case 'SUPPLEMENTARY':
        return runSupplementary(job, ctx, adapter, gate, cursor, env);
      case 'HISTORY':
        return runHistory(job, ctx, adapter, gate, cursor);
    }
  };

  /** The Team_Configuration version frozen on the job; `{}` when the row is missing. */
  async function loadFrozenConfig(job: ExtractionJob): Promise<Partial<TeamConfiguration>> {
    const row = await prisma.teamConfigurationVersion.findFirst({
      where: {
        tenantKey: job.tenantKey,
        connectionScopeId: job.connectionScopeId,
        version: job.configVersion,
      },
      select: { config: true },
    });
    return (row?.config ?? {}) as unknown as Partial<TeamConfiguration>;
  }

  /** Build the Connector context (credentials decrypted in memory only). */
  async function resolveContext(job: ExtractionJob): Promise<ConnectorContext> {
    return connections.getContext(job.tenantKey, job.connectionId);
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (no I/O)
// ---------------------------------------------------------------------------

/** Lexicographic total order on ID strings (matches core batching). */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Merge two ID lists into a sorted, de-duplicated list (deterministic). */
function mergeSortedIds(a: readonly string[], b: readonly string[]): string[] {
  return Array.from(new Set([...a, ...b])).sort(compareIds);
}

/**
 * Default phase-step function, pre-wired with the real connection service,
 * rate limiter, request counter and Jira adapter. Inject into the runner:
 * `createExtractionJobRunner({ runPhaseStep: extractionPhases })`.
 */
export const extractionPhases: PhaseStepFn = createExtractionPhases();
