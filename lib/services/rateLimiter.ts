import 'server-only';

/**
 * Rate_Limiter (R12). Enforces per-Tenant_Key request budgets, honours the
 * source's `Retry-After` / rate headers, and keeps an app-wide reserve so one
 * refresh cannot exhaust the whole app's hourly quota.
 *
 * All budget/gate/quota state lives in Postgres (`RateBudget`, `RateGate`,
 * `AppQuota`) so every serverless invocation reads and updates the same state
 * and two concurrent invocations for the same Tenant_Key cannot together exceed
 * a budget (R12.11). Postgres row locks on the conflicting `RateBudget` row
 * serialise concurrent increments, so two callers cannot both pass the last
 * unit (Property 30: the budget model is never exceeded).
 *
 * SAFETY: every statement below uses Prisma tagged-template parameterisation
 * (`$queryRaw`/`$executeRaw` with `${value}` placeholders). No value is ever
 * concatenated into the SQL string, so the queries are injection-safe. Postgres
 * identifiers (table/column names) are the Prisma model field names, quoted
 * with double quotes exactly as the models declare them (no `@map`).
 *
 * Requirements: 12.1, 12.2, 12.4, 12.5, 12.7, 12.8, 12.9, 12.10, 12.11, 12.12
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { getRateEnv, type RateEnv } from '@/lib/diagnostics/env';
import { backoffDelay, parseRetryAfter } from '@/lib/diagnostics/core/backoff';
import type { RateHeaders } from '@/lib/diagnostics/connectors/port';

/** Prisma transaction client, mirroring the type used by other services. */
type Tx = Prisma.TransactionClient;

const HOUR_MS = 60 * 60 * 1000;
const SECOND_MS = 1000;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Why an Extraction_Job is being asked to wait (persisted as the gate reason). */
export type WaitReason =
  | 'HOURLY_BUDGET' // per-tenant hourly budget exhausted (R12.5)
  | 'SECOND_BUDGET' // per-tenant per-second budget exhausted (R12.5)
  | 'RATE_GATE' // a Retry-After / 429 gate is still open (R12.1)
  | 'APP_RESERVE' // app-wide reserve threshold tripped (R12.12)
  | 'AUTH'; // 401 / non-item 403 pause (R12.7)

/** Outcome of {@link RateLimiter.acquire}. */
export type AcquireResult =
  | { ok: true }
  | { ok: false; resumeAt: Date; reason: WaitReason };

/**
 * Outcome of {@link RateLimiter.recordResponse}: what the caller should do with
 * the request that produced this response (the response-handling table in
 * design.md). The runner translates this into Page_Ledger / job-state changes.
 */
export type RetryDecision =
  | { kind: 'ok' } // 2xx (or any non-error status): nothing to do
  | { kind: 'wait'; resumeAt: Date; reason: WaitReason } // gate persisted; pause the job (R12.1)
  | { kind: 'retry'; delayMs: number } // 429/5xx without usable Retry-After: back off and retry (R12.2)
  | { kind: 'auth'; reason: 'AUTH' } // 401 / non-item 403: stop, pause, run health check (R12.7)
  | { kind: 'item_forbidden' }; // 403 on an item-scoped request: exclude the item (R12.8)

export interface AcquireKey {
  tenantKey: string;
  siteId: string;
}

export interface RecordResponseKey {
  tenantKey: string;
  siteId: string;
  connectionId: string;
}

export interface RecordResponseOptions {
  /**
   * True when the failing request targeted a single Work_Item (e.g. the
   * per-item changelog or single-issue probe). A 403 on such a request excludes
   * the item (R12.8); a 403 on anything else is an AUTH pause (R12.7).
   */
  itemScoped?: boolean;
  /** Retry attempt index (0-based) for backoff computation. */
  attempt?: number;
  /** Injected RNG in [0, 1) for full-jitter backoff. Defaults to Math.random. */
  rand?: () => number;
}

export interface RateLimiter {
  /**
   * Atomically reserve one request slot for the Tenant_Key against the hourly
   * AND per-second budgets inside one transaction, after checking the site's
   * RateGate and the app-wide reserve. Returns `{ ok: true }` when the slot is
   * reserved, or `{ ok: false, resumeAt, reason }` with the earliest resume
   * time otherwise. A refused acquire consumes no budget.
   */
  acquire(key: AcquireKey, now?: Date): Promise<AcquireResult>;
  /**
   * Record a source response: update the RateGate (429/503 with Retry-After),
   * persist allow-listed rate headers into AppQuota, and return the retry
   * decision per the design's response-handling table.
   */
  recordResponse(
    key: RecordResponseKey,
    response: { status: number; rateHeaders?: RateHeaders; headers?: Headers },
    now?: Date,
    opts?: RecordResponseOptions,
  ): Promise<RetryDecision>;
}

export interface RateLimiterDeps {
  /** Override the env accessor (tests). Defaults to the typed diagnostics env. */
  readRateEnv?: () => RateEnv;
}

// ---------------------------------------------------------------------------
// Window helpers (pure)
// ---------------------------------------------------------------------------

/** Start of the UTC hour containing `now`, in epoch ms. */
function hourWindowStart(now: Date): number {
  return Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
}

/** Start of the epoch second containing `now`, in epoch ms. */
function secondWindowStart(now: Date): number {
  return Math.floor(now.getTime() / SECOND_MS) * SECOND_MS;
}

/** The hourly RateBudget key for a tenant: `tenant:{tenantKey}:h`. */
function hourKey(tenantKey: string): string {
  return `tenant:${tenantKey}:h`;
}

/** The per-second RateBudget key for a tenant: `tenant:{tenantKey}:s`. */
function secondKey(tenantKey: string): string {
  return `tenant:${tenantKey}:s`;
}

// ---------------------------------------------------------------------------
// Header normalisation (allow-list only — R12.9)
// ---------------------------------------------------------------------------

/**
 * Reduce a response to the allow-listed rate headers only. Accepts either the
 * http client's already-filtered {@link RateHeaders} or a raw `Headers`; a raw
 * `Headers` is read for the four allow-listed names ONLY, so auth headers are
 * never persisted (R12.9).
 */
function toRateHeaders(input: { rateHeaders?: RateHeaders; headers?: Headers }): RateHeaders {
  if (input.rateHeaders) return input.rateHeaders;
  const out: RateHeaders = {};
  const h = input.headers;
  if (!h) return out;
  const remaining = h.get('x-ratelimit-remaining') ?? undefined;
  const reset = h.get('x-ratelimit-reset') ?? undefined;
  const retryAfter = h.get('retry-after') ?? undefined;
  const reason = h.get('ratelimit-reason') ?? undefined;
  if (remaining !== undefined) out.remaining = remaining;
  if (reset !== undefined) out.reset = reset;
  if (retryAfter !== undefined) out.retryAfter = retryAfter;
  if (reason !== undefined) out.reason = reason;
  return out;
}

/** Parse `X-RateLimit-Reset` which may be epoch seconds or an ISO/HTTP date. */
function parseResetAt(reset: string | undefined): Date | null {
  if (reset === undefined) return null;
  const trimmed = reset.trim();
  if (trimmed === '') return null;
  if (/^\d+$/.test(trimmed)) {
    // Epoch seconds. (Values below ~10 digits are seconds; Jira reports seconds.)
    const seconds = Number.parseInt(trimmed, 10);
    return new Date(seconds * 1000);
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/** Parse `X-RateLimit-Remaining` into a non-negative integer, or null. */
function parseRemaining(remaining: string | undefined): number | null {
  if (remaining === undefined) return null;
  const trimmed = remaining.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Raw SQL: atomic, window-aware budget upsert with limit guard
// ---------------------------------------------------------------------------

/**
 * One atomic upsert for a single budget window.
 *
 * Semantics (design.md "Atomic budget acquisition"):
 *   - If no row exists, INSERT with used = 1.
 *   - On conflict (same key), the DO UPDATE fires ONLY when the window rolled
 *     over (`windowStart <> EXCLUDED.windowStart`) OR there is still headroom
 *     (`used < EXCLUDED.limit`). When it fires, `used` resets to 1 on a new
 *     window or increments by 1 within the same window; `windowStart`/`limit`
 *     are refreshed from the incoming values.
 *   - When neither condition holds (same window, already at the limit), the
 *     DO UPDATE is skipped and `ON CONFLICT` suppresses the insert, so
 *     `RETURNING "used"` yields NO row. An empty result therefore means the
 *     budget is exhausted for this window.
 *
 * Postgres takes a row lock on the conflicting row for the duration of the
 * statement, so concurrent increments are serialised and the limit guard is
 * authoritative under concurrency (R12.11, Property 30).
 */
async function tryConsumeWindow(
  tx: Tx,
  key: string,
  tenantKey: string,
  windowStart: number,
  limit: number,
): Promise<boolean> {
  // BigInt for the `windowStart BigInt` column; Prisma binds a JS bigint.
  const ws = BigInt(windowStart);
  const rows = await tx.$queryRaw<Array<{ used: number }>>`
    INSERT INTO "RateBudget" ("key", "tenantKey", "windowStart", "used", "limit", "updatedAt")
    VALUES (${key}, ${tenantKey}, ${ws}, 1, ${limit}, NOW())
    ON CONFLICT ("key") DO UPDATE
      SET "used" = CASE WHEN "RateBudget"."windowStart" = EXCLUDED."windowStart"
                        THEN "RateBudget"."used" + 1 ELSE 1 END,
          "tenantKey" = EXCLUDED."tenantKey",
          "windowStart" = EXCLUDED."windowStart",
          "limit" = EXCLUDED."limit",
          "updatedAt" = NOW()
      WHERE "RateBudget"."windowStart" <> EXCLUDED."windowStart"
         OR "RateBudget"."used" < EXCLUDED."limit"
    RETURNING "used"
  `;
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Gate + quota checks (read side of acquire)
// ---------------------------------------------------------------------------

interface GateRow {
  resumeAt: Date;
  reason: string;
}

async function readOpenGate(tx: Tx, tenantKey: string, siteId: string, now: Date): Promise<Date | null> {
  const rows = await tx.$queryRaw<GateRow[]>`
    SELECT "resumeAt", "reason"
    FROM "RateGate"
    WHERE "tenantKey" = ${tenantKey} AND "siteId" = ${siteId}
    LIMIT 1
  `;
  const gate = rows[0];
  if (!gate) return null;
  return gate.resumeAt.getTime() > now.getTime() ? gate.resumeAt : null;
}

interface AppQuotaRow {
  limit: number | null;
  remaining: number | null;
  resetAt: Date | null;
}

/**
 * App-wide reserve check (R12.12): if the most recently reported remaining
 * hourly quota is below `reserveFraction × limit` and the reset time is still
 * in the future, pause every tenant until the reset, or the start of the next
 * hour when no reset was reported. The app row id is the fixed `'jira'`.
 */
async function readReservePause(tx: Tx, reserveFraction: number, now: Date): Promise<Date | null> {
  const rows = await tx.$queryRaw<AppQuotaRow[]>`
    SELECT "limit", "remaining", "resetAt"
    FROM "AppQuota"
    WHERE "id" = ${'jira'}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row || row.limit === null || row.remaining === null) return null;
  const threshold = reserveFraction * row.limit;
  if (row.remaining >= threshold) return null;
  // Below reserve: wait until reset, or the start of the next hour.
  if (row.resetAt && row.resetAt.getTime() > now.getTime()) return row.resetAt;
  const nextHour = hourWindowStart(now) + HOUR_MS;
  return new Date(nextHour);
}

// ---------------------------------------------------------------------------
// Gate write (recordResponse) — GREATEST so the gate only moves forward
// ---------------------------------------------------------------------------

/**
 * Upsert the site's RateGate so `resumeAt` becomes
 * `GREATEST(existing.resumeAt, newResumeAt)` — the latest/longest wait wins and
 * the gate never moves backward (R12.1). `@@unique([tenantKey, siteId])` backs
 * the ON CONFLICT target.
 */
async function raiseGate(
  tx: Tx,
  tenantKey: string,
  siteId: string,
  resumeAt: Date,
  reason: WaitReason,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "RateGate" ("id", "tenantKey", "siteId", "resumeAt", "reason")
    VALUES (gen_random_uuid(), ${tenantKey}, ${siteId}, ${resumeAt}, ${reason})
    ON CONFLICT ("tenantKey", "siteId") DO UPDATE
      SET "resumeAt" = GREATEST("RateGate"."resumeAt", EXCLUDED."resumeAt"),
          "reason" = CASE WHEN EXCLUDED."resumeAt" >= "RateGate"."resumeAt"
                          THEN EXCLUDED."reason" ELSE "RateGate"."reason" END
  `;
}

/**
 * Persist the allow-listed rate headers into the AppQuota singleton (R12.9,
 * R12.12). COALESCE keeps the last known value when a particular header is
 * absent from this response. `receivedAt` records when the values were seen.
 */
async function updateAppQuota(tx: Tx, headers: RateHeaders, receivedAt: Date): Promise<void> {
  const remaining = parseRemaining(headers.remaining);
  const resetAt = parseResetAt(headers.reset);
  // Nothing quota-related to persist.
  if (remaining === null && resetAt === null) return;
  await tx.$executeRaw`
    INSERT INTO "AppQuota" ("id", "tenantKey", "limit", "remaining", "resetAt", "receivedAt")
    VALUES (${'jira'}, ${'app'}, NULL, ${remaining}, ${resetAt}, ${receivedAt})
    ON CONFLICT ("id") DO UPDATE
      SET "remaining" = COALESCE(EXCLUDED."remaining", "AppQuota"."remaining"),
          "resetAt" = COALESCE(EXCLUDED."resetAt", "AppQuota"."resetAt"),
          "receivedAt" = EXCLUDED."receivedAt"
  `;
}

/** Internal signal used to roll back the hourly increment on a per-second refusal. */
class BudgetRefusal extends Error {
  readonly resumeAt: Date;
  readonly reason: WaitReason;
  constructor(resumeAt: Date, reason: WaitReason) {
    super('budget refused');
    this.name = 'BudgetRefusal';
    this.resumeAt = resumeAt;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createRateLimiter(deps: RateLimiterDeps = {}): RateLimiter {
  const readRateEnv = deps.readRateEnv ?? getRateEnv;

  return {
    async acquire(key: AcquireKey, now: Date = new Date()): Promise<AcquireResult> {
      const env = readRateEnv();
      const { tenantKey, siteId } = key;

      try {
        return await prisma.$transaction(async (tx): Promise<AcquireResult> => {
          // 1) RateGate: if a gate is open for this site, refuse until resumeAt (R12.1).
          const gateResume = await readOpenGate(tx, tenantKey, siteId, now);
          if (gateResume) return { ok: false, resumeAt: gateResume, reason: 'RATE_GATE' };

          // 2) AppQuota reserve: if remaining < reserveFraction × limit, pause all (R12.12).
          const reservePause = await readReservePause(tx, env.appReserveFraction, now);
          if (reservePause) return { ok: false, resumeAt: reservePause, reason: 'APP_RESERVE' };

          // 3) Hourly budget. On failure, resume at the start of the next hour (R12.5).
          const hWindow = hourWindowStart(now);
          const hOk = await tryConsumeWindow(tx, hourKey(tenantKey), tenantKey, hWindow, env.tenantPerHour);
          if (!hOk) {
            return { ok: false, resumeAt: new Date(hWindow + HOUR_MS), reason: 'HOURLY_BUDGET' };
          }

          // 4) Per-second budget. On failure, resume at the start of the next second
          //    (R12.5). The hourly increment above stays committed only if the whole
          //    transaction commits; throwing a refusal here rolls it back, so a
          //    refused acquire consumes no budget.
          const sWindow = secondWindowStart(now);
          const sOk = await tryConsumeWindow(tx, secondKey(tenantKey), tenantKey, sWindow, env.tenantPerSecond);
          if (!sOk) {
            throw new BudgetRefusal(new Date(sWindow + SECOND_MS), 'SECOND_BUDGET');
          }

          return { ok: true };
        });
      } catch (err: unknown) {
        if (err instanceof BudgetRefusal) {
          return { ok: false, resumeAt: err.resumeAt, reason: err.reason };
        }
        throw err;
      }
    },

    async recordResponse(
      key: RecordResponseKey,
      response: { status: number; rateHeaders?: RateHeaders; headers?: Headers },
      now: Date = new Date(),
      opts: RecordResponseOptions = {},
    ): Promise<RetryDecision> {
      const env = readRateEnv();
      const { tenantKey, siteId } = key;
      const { status } = response;
      const headers = toRateHeaders(response);

      // 403 on an item-scoped request → no retry, no health check, exclude item
      // (R12.8). Still persist the allow-listed headers (R12.9).
      if (status === 403 && opts.itemScoped) {
        await prisma.$transaction((tx) => updateAppQuota(tx, headers, now));
        return { kind: 'item_forbidden' };
      }

      // 401, or 403 on a non-item request → stop, pause (AUTH), health check
      // (R12.7). A gate blocks further requests to the site until the job is
      // re-authorised; backoffMaxMs is a conservative bound so the runner does
      // not spin while the health check runs.
      if (status === 401 || status === 403) {
        const resumeAt = new Date(now.getTime() + env.backoffMaxMs);
        await prisma.$transaction(async (tx) => {
          await updateAppQuota(tx, headers, now);
          await raiseGate(tx, tenantKey, siteId, resumeAt, 'AUTH');
        });
        return { kind: 'auth', reason: 'AUTH' };
      }

      // 429 / 503 / other 5xx → gate on a usable Retry-After, else backoff retry.
      const isRateOr5xx = status === 429 || status === 503 || (status >= 500 && status <= 599);
      if (isRateOr5xx) {
        const waitMs = parseRetryAfter(headers.retryAfter, now);
        if (waitMs !== null && (status === 429 || status === 503)) {
          // Valid Retry-After on 429/503: persist headers + the gate in one
          // transaction (R12.1, R12.9). GREATEST keeps the longest wait; the job
          // pauses until resumeAt.
          const resumeAt = new Date(now.getTime() + waitMs);
          await prisma.$transaction(async (tx) => {
            await updateAppQuota(tx, headers, now);
            await raiseGate(tx, tenantKey, siteId, resumeAt, 'RATE_GATE');
          });
          return { kind: 'wait', resumeAt, reason: 'RATE_GATE' };
        }
        // No/invalid Retry-After (or a plain 5xx): exponential backoff with jitter
        // (R12.2). Persist any headers seen on the error response (R12.9).
        await prisma.$transaction((tx) => updateAppQuota(tx, headers, now));
        const attempt = opts.attempt ?? 0;
        const rand = opts.rand ?? Math.random;
        const delayMs = backoffDelay(attempt, env.backoffBaseMs, env.backoffMaxMs, rand);
        return { kind: 'retry', delayMs };
      }

      // 2xx (or any other status): persist allow-listed headers (R12.9) so the
      // app-wide reserve stays current, then report nothing to do.
      await prisma.$transaction((tx) => updateAppQuota(tx, headers, now));

      return { kind: 'ok' };
    },
  };
}

/** Singleton instance for app-wide use. */
export const rateLimiter = createRateLimiter();
