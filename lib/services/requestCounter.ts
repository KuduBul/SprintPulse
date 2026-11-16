import 'server-only';

/**
 * Per-job request counters (R12.13).
 *
 * Every request the http client ACTUALLY sends — including retries — increments
 * one `ExtractionJobRequestCount` row keyed by (`jobId`, `endpoint`), where
 * `endpoint` is the logical name from the endpoint allow-list (`search_jql`,
 * `changelog_bulk`, …). Requests refused by the Rate_Limiter before being sent,
 * and requests rejected by the read-only allow-list, are never counted — the
 * caller only invokes {@link RequestCounter.increment} once a request is on the
 * wire. No URL, query, cursor or ID is ever stored; only the logical endpoint
 * name and the count.
 *
 * When an Extraction_Job reaches a terminal state (`completed` / `failed` /
 * `cancelled`), the runner calls {@link RequestCounter.finalizeToJob} INSIDE the
 * same transaction as the state change, so the aggregate `{ total, byEndpoint }`
 * is fixed with the terminal state on `ExtractionJob.requestCounts`.
 * {@link RequestCounter.liveCounts} exposes the current totals for
 * `JobProgressDTO` while the job is still running.
 *
 * SAFETY: all statements use Prisma tagged-template parameterisation
 * (`$executeRaw` / `$queryRaw` with `${value}` placeholders); no value is
 * concatenated into SQL. Identifiers are the Prisma model field names quoted
 * with double quotes exactly as declared (no `@map`).
 *
 * Requirements: 12.13
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import type { EndpointName } from '@/lib/diagnostics/connectors/jira/endpoints';

/** Prisma transaction client (same shape used across the service layer). */
type Tx = Prisma.TransactionClient;

/** Aggregate request-count shape stored on `ExtractionJob.requestCounts`. */
export interface RequestCountSummary {
  total: number;
  byEndpoint: Record<string, number>;
}

export interface RequestCounter {
  /**
   * Increment the counter for one request actually sent on a job (retries
   * included). Atomic upsert: `INSERT … ON CONFLICT ("jobId","endpoint") DO
   * UPDATE SET "count" = "count" + 1`. Safe to run inside a caller transaction
   * (pass `tx`) or standalone.
   */
  increment(jobId: string, tenantKey: string, endpoint: EndpointName, tx?: Tx): Promise<void>;
  /** Read the live `{ total, byEndpoint }` for a job (for JobProgressDTO). */
  liveCounts(jobId: string): Promise<RequestCountSummary>;
  /**
   * Read the per-endpoint rows and write the aggregate `{ total, byEndpoint }`
   * onto `ExtractionJob.requestCounts`. MUST be called inside the terminal-state
   * transaction so the record is fixed with the terminal state (R12.13).
   */
  finalizeToJob(jobId: string, tx: Tx): Promise<RequestCountSummary>;
}

interface CountRow {
  endpoint: string;
  count: number;
}

/** Fold per-endpoint rows into the aggregate summary. Deterministic order. */
function toSummary(rows: CountRow[]): RequestCountSummary {
  const byEndpoint: Record<string, number> = {};
  let total = 0;
  for (const row of [...rows].sort((a, b) => a.endpoint.localeCompare(b.endpoint))) {
    byEndpoint[row.endpoint] = row.count;
    total += row.count;
  }
  return { total, byEndpoint };
}

async function readRows(client: Tx | typeof prisma, jobId: string): Promise<CountRow[]> {
  return client.$queryRaw<CountRow[]>`
    SELECT "endpoint", "count"
    FROM "ExtractionJobRequestCount"
    WHERE "jobId" = ${jobId}
  `;
}

export function createRequestCounter(): RequestCounter {
  return {
    async increment(jobId, tenantKey, endpoint, tx): Promise<void> {
      const client = tx ?? prisma;
      await client.$executeRaw`
        INSERT INTO "ExtractionJobRequestCount" ("jobId", "tenantKey", "endpoint", "count", "updatedAt")
        VALUES (${jobId}, ${tenantKey}, ${endpoint}, 1, NOW())
        ON CONFLICT ("jobId", "endpoint") DO UPDATE
          SET "count" = "ExtractionJobRequestCount"."count" + 1,
              "updatedAt" = NOW()
      `;
    },

    async liveCounts(jobId): Promise<RequestCountSummary> {
      return toSummary(await readRows(prisma, jobId));
    },

    async finalizeToJob(jobId, tx): Promise<RequestCountSummary> {
      const summary = toSummary(await readRows(tx, jobId));
      // `requestCounts` is Json?. `$executeRaw` binds params as scalars, so the
      // aggregate is serialised to a JSON string and cast to jsonb. The string
      // is still a bound parameter (`${...}`), so this stays injection-safe.
      const json = JSON.stringify(summary);
      await tx.$executeRaw`
        UPDATE "ExtractionJob"
        SET "requestCounts" = ${json}::jsonb,
            "updatedAt" = NOW()
        WHERE "id" = ${jobId}
      `;
      return summary;
    },
  };
}

/** Singleton instance for app-wide use. */
export const requestCounter = createRequestCounter();
