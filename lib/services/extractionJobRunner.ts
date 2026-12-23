import 'server-only';

/**
 * Extraction_Job_Runner — lease and step control (task 15.2).
 *
 * This service claims, advances, retries, times out and cancels Extraction_Jobs
 * across short serverless invocations (R11). It owns the *machinery* around a
 * step: the conditional lease claim, the step-budget loop, `stepAttempts`
 * accounting with `JOB_ATTEMPTS_EXHAUSTED`, the wall-clock `JOB_TIMEOUT` that
 * EXCLUDES rate-limit waiting time, cancellation with terminal-state refusal,
 * the API-token-mode exclusion, and the `get` / `cancel` reads used by the
 * progress UI.
 *
 * The per-phase extraction body (DISCOVER / SEARCH / SUPPLEMENTARY / HISTORY /
 * NORMALIZE / CALCULATE / PUBLISH, with the Page_Ledger, source requests, rate
 * limiter and raw payloads) is task 15.3. It is injected here as a single
 * {@link PhaseStepFn} seam ({@link runPhaseStep}); 15.3 supplies the real
 * implementation and this file is not reshaped. The default seam is a
 * clearly-marked stub that performs no source I/O and no ledger write.
 *
 * Design references: "Extraction job model (R11)" (state machine, lease SQL,
 * step budget, timeout/attempts accounting, cancellation) and the
 * `ExtractionJobRunner` interface.
 *
 * Conventions (match `snapshotService.ts` / `requestCounter.ts`):
 *   - Factory `createExtractionJobRunner(deps)` + singleton
 *     `extractionJobRunner`, exported from `lib/services/index.ts`.
 *   - Tenant isolation: Tenant_Key equals the Facilitator's `userId`; every
 *     query filters by `tenantKey`, so a cross-tenant id is indistinguishable
 *     from a missing one (R11.7, R32.2, R32.3, R32.6).
 *   - All raw SQL uses Prisma tagged-template parameterisation (`${value}`
 *     placeholders); no value is concatenated into SQL. Identifiers are the
 *     Prisma model field names, double-quoted exactly as declared (no `@map`).
 *
 * Requirements: 11.2, 11.4, 11.5, 11.7, 11.11, 11.12, 4.4, 32.1.
 */
import { randomUUID } from 'node:crypto';
import { type ExtractionJob, type Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import {
  auditLogger as defaultAuditLogger,
  type AuditLogger,
  type PrismaTransactionClient,
} from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import {
  requestCounter as defaultRequestCounter,
  type RequestCounter,
  type RequestCountSummary,
} from '@/lib/services/requestCounter';
import { getJobEnv, isApiTokenModeEnabled } from '@/lib/diagnostics/env';
import { OPEN_JOB_STATES } from '@/lib/services/snapshotService';

// ---------------------------------------------------------------------------
// Job / phase constants
// ---------------------------------------------------------------------------

/** Terminal states; a job in any of these can never be claimed again (R11.12). */
export const TERMINAL_JOB_STATES = ['completed', 'failed', 'cancelled'] as const;
export type TerminalJobState = (typeof TERMINAL_JOB_STATES)[number];

/** All job states (open + terminal), mirroring the schema comment on `state`. */
export type JobState = (typeof OPEN_JOB_STATES)[number] | TerminalJobState;

/**
 * Ordered extraction phases (design "Phases, stored on the job"). `PUBLISH` is
 * the last phase; once it succeeds the job is `completed`. The runner reads the
 * persisted `phase` to resume (R11.5) but does not interpret a phase body here;
 * that is the 15.3 seam.
 */
export const PHASE_ORDER = [
  'DISCOVER',
  'SEARCH',
  'SUPPLEMENTARY',
  'HISTORY',
  'NORMALIZE',
  'CALCULATE',
  'PUBLISH',
] as const;
export type Phase = (typeof PHASE_ORDER)[number];

/** Terminal failure reason codes the runner itself sets (R11.11). */
export type RunnerFailureReason = 'JOB_TIMEOUT' | 'JOB_ATTEMPTS_EXHAUSTED';

/**
 * Failure codes a phase body may hand back with a `failed` outcome (R27.11,
 * R25.8). Stored as the job's `failureReason` and shown to the Facilitator.
 */
export type PhaseFailureReason =
  | 'PUBLISH_PRECONDITION_LEDGER'
  | 'PUBLISH_PRECONDITION_COMPLETENESS'
  | 'PUBLISH_PRECONDITION_REFERENCES'
  | 'RULESET_REJECTED';

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

/**
 * Progress snapshot returned by `step`, `get` and `cancel` (design: the step
 * response carries `{ state, phase, pagesCompleted, itemsRetrieved, resumeAt,
 * requestCounts }`). `requestCounts` are the LIVE per-endpoint counts from
 * {@link RequestCounter.liveCounts} while the job is open, and the frozen
 * aggregate once terminal.
 */
export interface JobProgressDTO {
  jobId: string;
  state: JobState;
  phase: Phase;
  pagesCompleted: number;
  itemsRetrieved: number;
  /** Earliest resume time while waiting on a rate-limit instruction (R11.6). */
  resumeAt: string | null;
  /** Reason the job is waiting (e.g. `AUTH`, `RATE`), when set. */
  waitReason: string | null;
  /** Terminal failure reason code, when the job failed (R11.11). */
  failureReason: string | null;
  /** Live per-endpoint request counts for the progress table (R12.13). */
  requestCounts: RequestCountSummary;
  /** Whether a cancel has been requested but not yet applied. */
  cancelRequested: boolean;
  /** Published Snapshot id once the job completed; null before then. */
  snapshotId: string | null;
  /** Board (Connection_Scope) the job belongs to; lets the UI link back and re-pull. */
  connectionScopeId: string;
  /** Sprint (iteration) the job extracts; lets the UI re-pull the same Sprint. */
  iterationId: string;
}

/** Result of a cron sweep (one step per eligible job). Counts only. */
export interface SweepResult {
  /** Eligible jobs a step was attempted for. */
  claimed: number;
  /** Jobs whose phase, page or item progress moved, or that reached a new state. */
  advanced: number;
  /** Jobs failed as `JOB_TIMEOUT` during this sweep. */
  failedTimeout: number;
  /** Jobs whose step threw; the sweep continued with the others. */
  errored: number;
}

// ---------------------------------------------------------------------------
// Phase-step seam (task 15.3 fills this in)
// ---------------------------------------------------------------------------

/** Outcome of advancing a job by exactly one phase step. */
export interface PhaseStepOutcome {
  /**
   * `continue`  — more work remains; the loop may run another step if budget
   *               and lease allow.
   * `waiting`   — the job parked on a rate-limit instruction (`resumeAt` set by
   *               the phase body); the loop ends this invocation.
   * `done`      — PUBLISH succeeded; the job is `completed`.
   * `failed`    — the phase body set a terminal failure (e.g. a precondition or
   *               config error); the loop ends.
   */
  kind: 'continue' | 'waiting' | 'done' | 'failed';
  /**
   * With `kind: 'failed'`: the code the runner records as the job's terminal
   * failure reason (finalising request counts and auditing in one transaction).
   */
  failureReason?: PhaseFailureReason;
  /** True when this step advanced the persisted position (resets stepAttempts semantics live in SQL). */
  progressed: boolean;
}

/**
 * The injected per-phase body. Receives the freshly-claimed, live job row and
 * advances it by at most one source page / staging unit, persisting the
 * Page_Ledger entry and raw payload in its own transaction (R10.6, R11.3). It
 * MUST be idempotent and resumable: on re-entry after a crash it reads the
 * persisted phase/ledger position and continues from the first non-completed
 * entry, never re-requesting a completed page (R11.5). Task 15.3 supplies the
 * real implementation; see {@link stubPhaseStep}.
 */
export type PhaseStepFn = (job: ExtractionJob) => Promise<PhaseStepOutcome>;

/**
 * Default seam: a no-op stub. It performs NO source request and NO ledger
 * write, and signals `waiting` with no state change so the loop exits cleanly.
 * This keeps 15.2 runnable and testable (lease/budget/timeout/cancel machinery)
 * while leaving the extraction body to 15.3. Replace via
 * `createExtractionJobRunner({ runPhaseStep })`.
 */
const stubPhaseStep: PhaseStepFn = async (_job) => {
  // Task 15.3: DISCOVER/SEARCH/SUPPLEMENTARY/HISTORY source pulls + ledger,
  // then NORMALIZE/CALCULATE/PUBLISH. Until then, advance nothing.
  return { kind: 'waiting', progressed: false };
};

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface ExtractionJobRunner {
  /**
   * Claim and advance one job by up to `stepBudget` of work in this invocation.
   * Returns the current progress. A failed claim (held lease, terminal state,
   * resume-not-due, tenant mismatch, API-token-off exclusion) returns the
   * current progress without processing (R11.4), except a genuinely absent /
   * cross-tenant job which is a {@link NotFoundError} (R11.7).
   */
  step(
    tenantKey: string,
    jobId: string,
    opts?: { invocationId?: string; /** Lowers (never raises) the configured step budget. */ stepBudgetSeconds?: number },
  ): Promise<JobProgressDTO>;
  /**
   * Cron (R11.8): advance up to `sweepMaxJobs` eligible jobs by one step each
   * within the function limit; abandoned jobs past the maximum duration fail as
   * `JOB_TIMEOUT` inside `step`. `budgetSeconds` caps the whole sweep.
   */
  sweep(now: Date, opts?: { budgetSeconds?: number }): Promise<SweepResult>;
  /** Request cancellation of an owned non-terminal job (R11.12). */
  cancel(userId: string, jobId: string): Promise<JobProgressDTO>;
  /** Tenant-filtered progress read incl. live request counts (R11.7, R12.13). */
  get(userId: string, jobId: string): Promise<JobProgressDTO>;
}

export interface ExtractionJobRunnerDeps {
  auditLogger?: AuditLogger;
  requestCounter?: RequestCounter;
  /** The per-phase extraction body (task 15.3). Defaults to a no-op stub. */
  runPhaseStep?: PhaseStepFn;
  /**
   * Monotonic wall clock in ms, injectable for deterministic tests. Used only
   * for the step-budget loop ceiling; the authoritative timeout check is SQL
   * `now()` against `createdAt` and `rateWaitMs` (see {@link failIfTimedOut}).
   */
  now?: () => number;
  /** Whether API-token mode is enabled; defaults to the env accessor (R4.4). */
  isApiTokenModeEnabled?: () => boolean;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createExtractionJobRunner(
  deps: ExtractionJobRunnerDeps = {},
): ExtractionJobRunner {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const counter = deps.requestCounter ?? defaultRequestCounter;
  const runPhaseStep = deps.runPhaseStep ?? stubPhaseStep;
  const monotonicNow = deps.now ?? (() => Date.now());
  const apiTokenModeEnabled = deps.isApiTokenModeEnabled ?? (() => isApiTokenModeEnabled());

  async function progressFor(job: ExtractionJob): Promise<JobProgressDTO> {
    return toProgressDTO(job, await counter.liveCounts(job.id));
  }

  const runner: ExtractionJobRunner = {
    async step(tenantKey, jobId, opts): Promise<JobProgressDTO> {
      const jobEnv = getJobEnv();
      const invocationId = opts?.invocationId ?? randomUUID();
      // API-token jobs are not claimed/run while the mode is OFF (R4.4). We pass
      // the flag into the claim SQL so the exclusion is atomic with the claim.
      const allowApiToken = apiTokenModeEnabled();

      // --- Conditional lease claim (R11.4, R11.7, R11.12, R4.4) -------------
      const claimed = await claimJob({
        tenantKey,
        jobId,
        invocationId,
        leaseSeconds: jobEnv.leaseSeconds,
        allowApiToken,
      });

      if (!claimed) {
        // The claim WHERE failed. Distinguish "no such job for this tenant"
        // (R11.7 → 404) from "exists but not claimable right now" (held lease,
        // terminal state, resume-not-due, API-token-off) which returns current
        // progress without processing (R11.4). A follow-up tenant-filtered read
        // keeps cross-tenant / missing indistinguishable.
        const existing = await readOwnedJob(tenantKey, jobId);
        if (!existing) throw new NotFoundError();
        return progressFor(existing);
      }

      // We won the lease. From here every exit path returns current progress.
      let job = claimed;

      // --- Wall-clock timeout at claim, EXCLUDING rate waits (R11.11) -------
      {
        const timedOut = await failIfTimedOut(job, counter, audit, jobEnv.maxMinutes);
        if (timedOut) return progressFor(timedOut);
      }

      // --- Step-attempt exhaustion (R11.11) ---------------------------------
      // The claim SQL already incremented `stepAttempts` when `progressMarker`
      // did not advance since the last claim. Exceeding the cap fails the job.
      if (job.stepAttempts > jobEnv.maxStepAttempts) {
        const failed = await failJob(job, 'JOB_ATTEMPTS_EXHAUSTED', counter, audit);
        return progressFor(failed);
      }

      // --- Cancellation requested before any step (R11.12) ------------------
      if (job.cancelRequestedAt !== null) {
        const cancelled = await applyCancellation(job, counter, audit);
        return progressFor(cancelled);
      }

      // --- Step-budget loop (R11.2) -----------------------------------------
      // Run phase steps until the step budget elapses, the phase parks/ends, or
      // a cancel/timeout is observed at a safe point. The budget ceiling uses
      // the injected monotonic clock; it caps wall time within this invocation
      // so the lease (> stepBudget) never expires mid-step.
      const budgetMs =
        Math.min(jobEnv.stepBudgetSeconds, opts?.stepBudgetSeconds ?? Number.POSITIVE_INFINITY) * 1_000;
      const startMs = monotonicNow();
      // Do not START another piece of work unless there is time for one about as
      // long as the slowest so far: a piece already started always runs to the
      // end (one source page plus its ledger and database writes), so checking
      // only the elapsed time let a late piece run the function past its limit.
      let slowestPieceMs = 0;

      while (monotonicNow() - startMs + slowestPieceMs < budgetMs) {
        const pieceStartMs = monotonicNow();
        // Safe-point cancel check: a cancel flipped the flag mid-loop → stop and
        // mark cancelled before the next page (R11.12).
        const cancelFlag = await readCancelFlag(job.id, tenantKey);
        if (cancelFlag) {
          const cancelled = await applyCancellation(job, counter, audit);
          return progressFor(cancelled);
        }

        // Safe-point timeout check before starting new work (R11.11). Rate-wait
        // time is already excluded because the predicate subtracts `rateWaitMs`.
        const timedOut = await failIfTimedOut(job, counter, audit, jobEnv.maxMinutes);
        if (timedOut) return progressFor(timedOut);

        // Advance by one phase step via the 15.3 seam.
        const outcome = await runPhaseStep(job);

        // Re-read the live row so progress markers, phase, resumeAt, rateWaitMs
        // and any terminal state the phase body set are reflected (R11.5).
        const refreshed = await readOwnedJob(tenantKey, job.id);
        if (!refreshed) throw new NotFoundError();
        job = refreshed;

        if (outcome.kind === 'failed' && outcome.failureReason !== undefined && !isTerminal(job.state)) {
          // The phase body reported a terminal failure but cannot set it itself
          // (publish precondition, rejected rule set). Fail the job here so it
          // never loops until the timeout (design Error Handling table).
          const failed = await failJob(job, outcome.failureReason, counter, audit);
          return progressFor(failed);
        }
        if (outcome.kind === 'done' || outcome.kind === 'failed') {
          // The phase body reached a terminal state in its own transaction and
          // finalized request counts there. Nothing more to do this invocation.
          break;
        }
        if (outcome.kind === 'waiting') {
          // Parked on a rate-limit instruction (resumeAt set) or nothing to do.
          // End this invocation; the next claim resumes after resumeAt.
          break;
        }
        // kind === 'continue': loop again while budget remains for another piece.
        slowestPieceMs = Math.max(slowestPieceMs, monotonicNow() - pieceStartMs);
      }

      // Release the lease and persist progress. We keep the state as-is (the
      // phase body owns state transitions); releasing lets the next invocation
      // claim immediately rather than waiting for lease expiry (R11.5).
      const released = await releaseLease(job.id, tenantKey, invocationId);
      return progressFor(released ?? job);
    },

    async sweep(now: Date, opts?: { budgetSeconds?: number }): Promise<SweepResult> {
      const jobEnv = getJobEnv();
      const result: SweepResult = { claimed: 0, advanced: 0, failedTimeout: 0, errored: 0 };
      if (jobEnv.sweepMaxJobs === 0) return result;

      // Total time for the sweep stays inside the function limit with a 10 s
      // margin (R11.2); each step gets what is left, capped at the step budget.
      const totalSeconds = Math.min(
        opts?.budgetSeconds ?? Number.POSITIVE_INFINITY,
        jobEnv.functionMaxSeconds - 10,
      );
      const startMs = monotonicNow();

      const candidates = await prisma.extractionJob.findMany({
        where: sweepEligibilityWhere(now, apiTokenModeEnabled()),
        orderBy: { createdAt: 'asc' },
        take: jobEnv.sweepMaxJobs,
      });

      for (const candidate of candidates) {
        const remainingSeconds = totalSeconds - (monotonicNow() - startMs) / 1_000;
        if (remainingSeconds < 1) break;
        result.claimed += 1;
        try {
          // `step` owns the lease claim, the JOB_TIMEOUT / attempts checks and
          // the step budget; a lost claim just returns the current progress.
          const progress = await runner.step(candidate.tenantKey, candidate.id, {
            stepBudgetSeconds: Math.max(1, Math.floor(remainingSeconds)),
          });
          if (progress.failureReason === 'JOB_TIMEOUT') result.failedTimeout += 1;
          else if (didAdvance(candidate, progress)) result.advanced += 1;
        } catch {
          // One job's failure must not stop the others. Counts only, no message.
          result.errored += 1;
        }
      }
      return result;
    },

    async cancel(userId, jobId): Promise<JobProgressDTO> {
      const tenantKey = userId;
      // Terminal-state claim/cancel refusal: a completed/failed/cancelled job is
      // not re-opened (R11.12). A cross-tenant / missing job is a 404 (R11.7).
      const job = await readOwnedJob(tenantKey, jobId);
      if (!job) throw new NotFoundError();

      if (isTerminal(job.state)) {
        // Already terminal; cancel is a no-op. Return current progress.
        return progressFor(job);
      }

      // Set `cancelRequestedAt`; if no unexpired lease is held, flip to
      // `cancelled` immediately (and finalize request counts). Otherwise the
      // running step stops at its next safe point and applies the cancellation.
      const result = await requestCancellation(job, counter, audit);
      return progressFor(result);
    },

    async get(userId, jobId): Promise<JobProgressDTO> {
      const tenantKey = userId;
      const job = await readOwnedJob(tenantKey, jobId);
      if (!job) throw new NotFoundError();
      return progressFor(job);
    },
  };
  return runner;
}

// ---------------------------------------------------------------------------
// Lease claim (conditional UPDATE … RETURNING)
// ---------------------------------------------------------------------------

/**
 * Atomically claim a `queued` / resumable job (R11.4). Exactly one concurrent
 * caller wins:
 *
 *   - The UPDATE guard requires the current lease to be expired or absent
 *     (`"leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now()`), so while a live
 *     lease is held every other UPDATE matches zero rows.
 *   - Postgres takes a row lock on the matched `ExtractionJob` row for the
 *     duration of the UPDATE, serialising two concurrent claims. The first to
 *     acquire the lock sets a fresh `leaseExpiresAt` in the future; the second
 *     then re-evaluates the WHERE against the just-written row, sees a live
 *     lease and matches zero rows. `RETURNING *` therefore yields the row to
 *     the single winner only.
 *   - The tenant filter is in the WHERE (R11.7): a cross-tenant / missing job
 *     matches nothing, indistinguishable from "not claimable".
 *   - Terminal states are excluded by `"state" IN (open states)` (R11.12).
 *   - `"resumeAt" IS NULL OR "resumeAt" <= now()` skips rate-limit-parked jobs
 *     until their resume time (R11.6).
 *   - When API-token mode is OFF, an `EXISTS` guard requires the owning
 *     Connection's `authType <> 'api_token'`, so such jobs are never claimed or
 *     run (R4.4). When ON, the guard is satisfied unconditionally.
 *   - `stepAttempts` increments only when `progressMarker = lastClaimMarker`
 *     (the previous claim made no progress), otherwise resets to 1; the runner
 *     then fails the job once it exceeds the cap (R11.11). `lastClaimMarker` is
 *     set to the current `progressMarker` so the next claim can compare.
 *   - `state` moves `queued → running` on first claim; `running` /
 *     `waiting_rate_limit` are left as-is (the step body owns later transitions).
 */
async function claimJob(args: {
  tenantKey: string;
  jobId: string;
  invocationId: string;
  leaseSeconds: number;
  allowApiToken: boolean;
}): Promise<ExtractionJob | null> {
  const { tenantKey, jobId, invocationId, leaseSeconds, allowApiToken } = args;
  const rows = await prisma.$queryRaw<ExtractionJob[]>`
    UPDATE "ExtractionJob" AS j
    SET "leaseOwner" = ${invocationId},
        "leaseExpiresAt" = now() + make_interval(secs => ${leaseSeconds}::double precision),
        "state" = CASE WHEN j."state" = 'queued' THEN 'running' ELSE j."state" END,
        "stepAttempts" = CASE WHEN j."progressMarker" = j."lastClaimMarker"
                              THEN j."stepAttempts" + 1 ELSE 1 END,
        "lastClaimMarker" = j."progressMarker",
        "updatedAt" = now()
    WHERE j."id" = ${jobId}
      AND j."tenantKey" = ${tenantKey}
      AND j."state" IN ('queued', 'running', 'waiting_rate_limit')
      AND (j."leaseExpiresAt" IS NULL OR j."leaseExpiresAt" < now())
      AND (j."resumeAt" IS NULL OR j."resumeAt" <= now())
      AND (
        ${allowApiToken}::boolean
        OR EXISTS (
          SELECT 1 FROM "DiagnosticsConnection" c
          WHERE c."id" = j."connectionId" AND c."authType" <> 'api_token'
        )
      )
    RETURNING j.*
  `;
  return rows[0] ?? null;
}

/**
 * Release the lease (clear owner and expiry) for the invocation that holds it,
 * tenant-filtered. A conditional guard on `leaseOwner` means a stale invocation
 * cannot clear a lease that was re-claimed by someone else. Returns the updated
 * row, or null when nothing matched (already re-claimed / terminal).
 */
async function releaseLease(
  jobId: string,
  tenantKey: string,
  invocationId: string,
): Promise<ExtractionJob | null> {
  const rows = await prisma.$queryRaw<ExtractionJob[]>`
    UPDATE "ExtractionJob"
    SET "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL,
        "updatedAt" = now()
    WHERE "id" = ${jobId}
      AND "tenantKey" = ${tenantKey}
      AND "leaseOwner" = ${invocationId}
    RETURNING *
  `;
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Tenant-filtered full-row read; cross-tenant / missing both return null (R11.7). */
async function readOwnedJob(tenantKey: string, jobId: string): Promise<ExtractionJob | null> {
  return prisma.extractionJob.findFirst({ where: { id: jobId, tenantKey } });
}

/** Reads only the cancel flag for a job, tenant-filtered. */
async function readCancelFlag(jobId: string, tenantKey: string): Promise<boolean> {
  const row = await prisma.extractionJob.findFirst({
    where: { id: jobId, tenantKey },
    select: { cancelRequestedAt: true, state: true },
  });
  if (!row) return false;
  return row.cancelRequestedAt !== null && !isTerminal(row.state);
}

// ---------------------------------------------------------------------------
// Terminal transitions (timeout, attempts, cancellation)
// ---------------------------------------------------------------------------

/**
 * Fails the job with `JOB_TIMEOUT` when the wall clock EXCLUDING rate-limit
 * waits exceeds the limit (R11.11). The predicate is evaluated in SQL so it
 * uses the DB clock consistently with the claim:
 *
 *   EXTRACT(EPOCH FROM now() - "createdAt") - "rateWaitMs"/1000 > maxMinutes*60
 *
 * i.e. accumulated `waiting_rate_limit` time does not count toward the timeout.
 * The transition, audit entry and request-count finalisation run in one
 * transaction so the terminal record is fixed with its request counts (R12.13).
 * Returns the failed row when it fired, else null.
 */
async function failIfTimedOut(
  job: ExtractionJob,
  counter: RequestCounter,
  audit: AuditLogger,
  maxMinutes: number,
): Promise<ExtractionJob | null> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<ExtractionJob[]>`
      UPDATE "ExtractionJob"
      SET "state" = 'failed',
          "failureReason" = 'JOB_TIMEOUT',
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = now(),
          "updatedAt" = now()
      WHERE "id" = ${job.id}
        AND "tenantKey" = ${job.tenantKey}
        AND "state" IN ('queued', 'running', 'waiting_rate_limit')
        AND (
          EXTRACT(EPOCH FROM (now() - "createdAt"))
            - (("rateWaitMs"::double precision) / 1000.0)
          > (${maxMinutes}::double precision * 60.0)
        )
      RETURNING *
    `;
    const failed = rows[0];
    if (!failed) return null;
    await counter.finalizeToJob(failed.id, tx);
    await auditTerminal(audit, tx, failed, 'JOB_TIMEOUT');
    return failed;
  });
}

/**
 * Fails the job with the given runner reason code (`JOB_ATTEMPTS_EXHAUSTED`),
 * finalising request counts and auditing in one transaction (R11.11, R12.13).
 */
async function failJob(
  job: ExtractionJob,
  reason: RunnerFailureReason | PhaseFailureReason,
  counter: RequestCounter,
  audit: AuditLogger,
): Promise<ExtractionJob> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<ExtractionJob[]>`
      UPDATE "ExtractionJob"
      SET "state" = 'failed',
          "failureReason" = ${reason},
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = now(),
          "updatedAt" = now()
      WHERE "id" = ${job.id}
        AND "tenantKey" = ${job.tenantKey}
        AND "state" IN ('queued', 'running', 'waiting_rate_limit')
      RETURNING *
    `;
    const failed = rows[0];
    if (!failed) {
      // Raced into a terminal state; return the current row without change.
      const current = await tx.extractionJob.findFirst({
        where: { id: job.id, tenantKey: job.tenantKey },
      });
      return current ?? job;
    }
    await counter.finalizeToJob(failed.id, tx);
    await auditTerminal(audit, tx, failed, reason);
    return failed;
  });
}

/**
 * Records a cancel request. If no unexpired lease is held, the job is flipped to
 * `cancelled` immediately and request counts are finalised; otherwise only
 * `cancelRequestedAt` is set and the running step applies the cancellation at
 * its next safe point (R11.12). One transaction either way.
 */
async function requestCancellation(
  job: ExtractionJob,
  counter: RequestCounter,
  audit: AuditLogger,
): Promise<ExtractionJob> {
  return prisma.$transaction(async (tx) => {
    // Flip to cancelled only when no live lease is held and still non-terminal.
    const immediate = await tx.$queryRaw<ExtractionJob[]>`
      UPDATE "ExtractionJob"
      SET "state" = 'cancelled',
          "cancelRequestedAt" = COALESCE("cancelRequestedAt", now()),
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = now(),
          "updatedAt" = now()
      WHERE "id" = ${job.id}
        AND "tenantKey" = ${job.tenantKey}
        AND "state" IN ('queued', 'running', 'waiting_rate_limit')
        AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now())
      RETURNING *
    `;
    const cancelled = immediate[0];
    if (cancelled) {
      await counter.finalizeToJob(cancelled.id, tx);
      await auditTerminal(audit, tx, cancelled, 'CANCELLED');
      return cancelled;
    }

    // A live lease is held: just set the request flag (non-terminal).
    const flagged = await tx.$queryRaw<ExtractionJob[]>`
      UPDATE "ExtractionJob"
      SET "cancelRequestedAt" = COALESCE("cancelRequestedAt", now()),
          "updatedAt" = now()
      WHERE "id" = ${job.id}
        AND "tenantKey" = ${job.tenantKey}
        AND "state" IN ('queued', 'running', 'waiting_rate_limit')
      RETURNING *
    `;
    const current = flagged[0];
    if (current) return current;

    // Raced into terminal; return the latest row.
    const latest = await tx.extractionJob.findFirst({
      where: { id: job.id, tenantKey: job.tenantKey },
    });
    return latest ?? job;
  });
}

/**
 * Applies a previously-requested cancellation from inside the running step: the
 * owner holds the lease, so flip `cancelled`, clear the lease and finalise
 * counts in one transaction (R11.12, R12.13).
 */
async function applyCancellation(
  job: ExtractionJob,
  counter: RequestCounter,
  audit: AuditLogger,
): Promise<ExtractionJob> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<ExtractionJob[]>`
      UPDATE "ExtractionJob"
      SET "state" = 'cancelled',
          "cancelRequestedAt" = COALESCE("cancelRequestedAt", now()),
          "leaseOwner" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = now(),
          "updatedAt" = now()
      WHERE "id" = ${job.id}
        AND "tenantKey" = ${job.tenantKey}
        AND "state" IN ('queued', 'running', 'waiting_rate_limit')
      RETURNING *
    `;
    const cancelled = rows[0];
    if (!cancelled) {
      const latest = await tx.extractionJob.findFirst({
        where: { id: job.id, tenantKey: job.tenantKey },
      });
      return latest ?? job;
    }
    await counter.finalizeToJob(cancelled.id, tx);
    await auditTerminal(audit, tx, cancelled, 'CANCELLED');
    return cancelled;
  });
}

// ---------------------------------------------------------------------------
// Audit + DTO helpers
// ---------------------------------------------------------------------------

/**
 * Audits a terminal transition with restricted metadata only (R32.1, R32.8).
 * Cancellation uses `DIAG_JOB_CANCELLED`; runner-initiated failures
 * (`JOB_TIMEOUT`, `JOB_ATTEMPTS_EXHAUSTED`) also audit as `DIAG_JOB_CANCELLED`
 * with the reason in `errorCode`, because the additive `AuditAction` set has no
 * distinct `DIAG_JOB_FAILED` action; the terminal `state` and `errorCode`
 * disambiguate. Metadata carries IDs, the terminal state enum and the reason
 * code only — never free text (R32.8).
 */
async function auditTerminal(
  audit: AuditLogger,
  tx: PrismaTransactionClient,
  job: ExtractionJob,
  reason: 'CANCELLED' | RunnerFailureReason | PhaseFailureReason,
): Promise<void> {
  await audit.log(
    {
      action: 'DIAG_JOB_CANCELLED',
      actor: job.tenantKey,
      metadata: buildAuditMetadata({
        tenantKey: job.tenantKey,
        connectionId: job.connectionId,
        connectionScopeId: job.connectionScopeId,
        extractionJobId: job.id,
        iterationId: job.iterationId,
        status: job.state,
        errorCode: reason,
      }),
    },
    tx,
  );
}

/** Build the progress DTO from a job row and its live request counts. */
function toProgressDTO(job: ExtractionJob, requestCounts: RequestCountSummary): JobProgressDTO {
  return {
    jobId: job.id,
    state: job.state as JobState,
    phase: job.phase as Phase,
    pagesCompleted: job.pagesCompleted,
    itemsRetrieved: job.itemsRetrieved,
    resumeAt: job.resumeAt ? job.resumeAt.toISOString() : null,
    waitReason: job.waitReason,
    failureReason: job.failureReason,
    requestCounts,
    cancelRequested: job.cancelRequestedAt !== null,
    snapshotId: job.snapshotId ?? null,
    connectionScopeId: job.connectionScopeId,
    iterationId: job.iterationId,
  };
}

/**
 * Sweep eligibility (R11.8, Property 27): a non-terminal job whose lease has
 * expired or was never claimed and whose resume time has been reached. Pure
 * mirror of {@link sweepEligibilityWhere} and of the claim SQL.
 */
export function isSweepEligible(
  job: Pick<ExtractionJob, 'state' | 'leaseExpiresAt' | 'resumeAt'>,
  now: Date,
): boolean {
  if (!(OPEN_JOB_STATES as readonly string[]).includes(job.state)) return false;
  if (job.leaseExpiresAt !== null && job.leaseExpiresAt.getTime() >= now.getTime()) return false;
  if (job.resumeAt !== null && job.resumeAt.getTime() > now.getTime()) return false;
  return true;
}

function sweepEligibilityWhere(now: Date, allowApiToken: boolean): Prisma.ExtractionJobWhereInput {
  return {
    state: { in: [...OPEN_JOB_STATES] },
    AND: [
      { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] },
      { OR: [{ resumeAt: null }, { resumeAt: { lte: now } }] },
    ],
    // API-token jobs are not run while the mode is off (R4.4); skip them here
    // so they do not use one of the limited sweep slots.
    ...(allowApiToken ? {} : { connection: { authType: { not: 'api_token' } } }),
  };
}

function didAdvance(before: ExtractionJob, after: JobProgressDTO): boolean {
  return (
    after.state !== before.state ||
    after.phase !== before.phase ||
    after.pagesCompleted !== before.pagesCompleted ||
    after.itemsRetrieved !== before.itemsRetrieved
  );
}

/** True when a state string is terminal (R11.12). */
function isTerminal(state: string): state is TerminalJobState {
  return (TERMINAL_JOB_STATES as readonly string[]).includes(state);
}

/**
 * Singleton instance for app-wide use, wired with the real per-phase extraction
 * body ({@link extractionPhases}, task 15.3) so DISCOVER → SEARCH → SUPPLEMENTARY
 * → HISTORY → NORMALIZE/CALCULATE → PUBLISH actually runs. The `runPhaseStep`
 * seam is resolved lazily on first use to avoid any module load-order coupling
 * between this file and `extractionPhases` (whose own imports reference this
 * file for the `PhaseStepFn` type only).
 */
export const extractionJobRunner = createExtractionJobRunner({
  runPhaseStep: async (job) => {
    const { extractionPhases } = await import('@/lib/services/extractionPhases');
    return extractionPhases(job);
  },
});
