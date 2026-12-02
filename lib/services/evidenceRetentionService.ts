import 'server-only';

/**
 * Evidence retention (jira-evidence-engine task 25.1; flow-experiment-support
 * task 24.3). Requirements: 30.1-30.4, 30.7-30.9, 11.10, 27.5.
 *
 * `purge(runStart)` runs independent data classes. Each class runs in its own
 * interactive transaction that starts with
 * `set_config('sprintpulse.diag_purge','on',true)`: transaction-local, so the
 * snapshot immutability triggers (prisma/diagnostics_evidence_engine_raw.sql)
 * let this transaction, and no other, delete frozen rows. A failure rolls that
 * class back, is recorded in `failedClasses`, and does not stop the others; the
 * class is retried on the next run because its rows are still eligible.
 *
 *   RAW_PAYLOADS      RawPayload rows fetched before the raw window (30-90 days,
 *                     default 60), only for jobs in completed/failed/cancelled
 *                     (R11.10). Page ledger entries and snapshots stay as they
 *                     are (R30.7: nothing normalized references a payload).
 *   SNAPSHOTS         EvidenceSnapshot rows published more than 13 calendar
 *                     months before the run start, children first.
 *   OP_LOGS           DiagnosticsOpLog older than 30 days, plus expired OAuthState.
 *   FLOW_EXPERIMENTS  FlowExperimentIteration, then FlowExperiment, then
 *                     BackfillRun rows older than the snapshot window or owned
 *                     by a removed Connection_Scope (soft-deleted, `isDeleted`;
 *                     scope rows are never physically deleted). Iterations go
 *                     first because their foreign key is ON DELETE RESTRICT.
 *                     Skipped unless the experiments flag is on, because those
 *                     tables exist only where the flow SQL was applied.
 *
 * One DIAG_RETENTION_RUN audit row records counts only (R30.4, R32.8).
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { auditLogger as defaultAuditLogger, type AuditLogger } from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { computeRetentionCutoffs, type RetentionCutoffs } from '@/lib/diagnostics/retentionWindow';

export const RETENTION_CLASSES = ['RAW_PAYLOADS', 'SNAPSHOTS', 'OP_LOGS', 'FLOW_EXPERIMENTS'] as const;
export type RetentionClass = (typeof RETENTION_CLASSES)[number];

export const RETENTION_COUNT_KEYS = [
  'RAW_PAYLOADS',
  'SNAPSHOTS',
  'SNAPSHOT_CHILDREN',
  'OP_LOGS',
  'OAUTH_STATES',
  'FLOW_ITERATIONS',
  'FLOW_EXPERIMENTS',
  'BACKFILL_RUNS',
] as const;
export type RetentionCountKey = (typeof RETENTION_COUNT_KEYS)[number];

export interface EvidencePurgeResult {
  runStartedAt: string;
  rawRetentionDays: number;
  defaultApplied: boolean;
  /** Deleted rows per count key; zeros included (R30.4). */
  counts: Record<RetentionCountKey, number>;
  failedClasses: RetentionClass[];
  /** Classes not run (FLOW_EXPERIMENTS while the experiments flag is off). */
  skippedClasses: RetentionClass[];
}

export interface EvidenceRetentionService {
  purge(runStart: Date): Promise<EvidencePurgeResult>;
}

export interface EvidenceRetentionDeps {
  auditLogger?: AuditLogger;
  /** Raw-window setting; defaults to `DIAGNOSTICS_RAW_RETENTION_DAYS`. Read per run. */
  getRawRetentionConfig?: () => string | undefined;
  /** Whether to purge experiment and backfill rows; defaults to the experiments flag. */
  includeFlowExperiments?: () => boolean;
  /**
   * Test seam: awaited inside each class transaction after its deletes, so a
   * throw proves the whole class rolls back. Never set in production code.
   */
  afterClassDeletes?: (retentionClass: RetentionClass, tx: Prisma.TransactionClient) => Promise<void>;
}

/** Ids per delete statement (design: e.g. 5,000). */
const CHUNK = 5_000;
/** Snapshots per chunk: each snapshot carries many child rows. */
const SNAPSHOT_CHUNK = 200;
/** Upper bound of chunks per class and run; the rest is picked up on the next run. */
const MAX_CHUNKS = 200;
const TX_OPTIONS = { timeout: 55_000, maxWait: 10_000 } as const;
const TERMINAL_STATES = ['completed', 'failed', 'cancelled'];

type Counts = Record<RetentionCountKey, number>;

function emptyCounts(): Counts {
  return Object.fromEntries(RETENTION_COUNT_KEYS.map((k) => [k, 0])) as Counts;
}

/** Loops `step` until it reports nothing deleted, or the chunk cap is reached. */
async function repeat(step: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < MAX_CHUNKS; i += 1) {
    if (!(await step())) return;
  }
}

async function purgeRawPayloads(tx: Prisma.TransactionClient, c: RetentionCutoffs): Promise<Partial<Counts>> {
  let deleted = 0;
  await repeat(async () => {
    const rows = await tx.rawPayload.findMany({
      where: {
        fetchedAt: { lt: c.rawPayloadCutoff },
        ledger: { job: { state: { in: TERMINAL_STATES } } },
      },
      select: { id: true },
      take: CHUNK,
    });
    if (rows.length === 0) return false;
    const res = await tx.rawPayload.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
    deleted += res.count;
    return true;
  });
  return { RAW_PAYLOADS: deleted };
}

async function purgeSnapshots(tx: Prisma.TransactionClient, c: RetentionCutoffs): Promise<Partial<Counts>> {
  let snapshots = 0;
  let children = 0;
  await repeat(async () => {
    const rows = await tx.evidenceSnapshot.findMany({
      where: { publishedAt: { lt: c.snapshotCutoff } },
      select: { id: true },
      take: SNAPSHOT_CHUNK,
    });
    if (rows.length === 0) return false;
    const snapshotId = { in: rows.map((r) => r.id) };
    const where = { snapshotId };
    const deletes = [
      await tx.snapshotWorkItem.deleteMany({ where }),
      await tx.snapshotFlowEvent.deleteMany({ where }),
      await tx.snapshotMeasure.deleteMany({ where }),
      await tx.snapshotObservation.deleteMany({ where }),
      await tx.snapshotQualityIssue.deleteMany({ where }),
      await tx.configurationSnapshot.deleteMany({ where }),
      await tx.snapshotAnnotation.deleteMany({ where }),
    ];
    children += deletes.reduce((sum, d) => sum + d.count, 0);
    const res = await tx.evidenceSnapshot.deleteMany({ where: { id: snapshotId } });
    snapshots += res.count;
    return true;
  });
  return { SNAPSHOTS: snapshots, SNAPSHOT_CHILDREN: children };
}

async function purgeOpLogs(
  tx: Prisma.TransactionClient,
  c: RetentionCutoffs,
  runStart: Date,
): Promise<Partial<Counts>> {
  let logs = 0;
  let states = 0;
  await repeat(async () => {
    const rows = await tx.diagnosticsOpLog.findMany({
      where: { createdAt: { lt: c.opLogCutoff } },
      select: { id: true },
      take: CHUNK,
    });
    if (rows.length === 0) return false;
    logs += (await tx.diagnosticsOpLog.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
    return true;
  });
  await repeat(async () => {
    const rows = await tx.oAuthState.findMany({
      where: { expiresAt: { lt: runStart } },
      select: { id: true },
      take: CHUNK,
    });
    if (rows.length === 0) return false;
    states += (await tx.oAuthState.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
    return true;
  });
  return { OP_LOGS: logs, OAUTH_STATES: states };
}

async function purgeFlowExperiments(tx: Prisma.TransactionClient, c: RetentionCutoffs): Promise<Partial<Counts>> {
  // Only scopes unlinked more than UNLINK_GRACE_DAYS ago count as removed.
  // `updatedAt` is stamped by the unlink and an unlinked row is not edited
  // afterwards; re-linking restores the row, which clears `isDeleted`.
  const removedScopes = await tx.connectionScope.findMany({
    where: { isDeleted: true, updatedAt: { lt: c.unlinkGraceCutoff } },
    select: { id: true },
  });
  const removedScopeIds = removedScopes.map((s) => s.id);
  const expired = (): { OR: Array<Record<string, unknown>> } => ({
    OR: [
      { createdAt: { lt: c.snapshotCutoff } },
      ...(removedScopeIds.length > 0 ? [{ connectionScopeId: { in: removedScopeIds } }] : []),
    ],
  });

  let iterations = 0;
  let experiments = 0;
  let runs = 0;
  await repeat(async () => {
    const rows = await tx.flowExperiment.findMany({ where: expired(), select: { id: true }, take: CHUNK });
    if (rows.length === 0) return false;
    const ids = rows.map((r) => r.id);
    // Children first: the iteration foreign key is ON DELETE RESTRICT.
    iterations += (await tx.flowExperimentIteration.deleteMany({ where: { experimentId: { in: ids } } })).count;
    experiments += (await tx.flowExperiment.deleteMany({ where: { id: { in: ids } } })).count;
    return true;
  });
  await repeat(async () => {
    const rows = await tx.backfillRun.findMany({ where: expired(), select: { id: true }, take: CHUNK });
    if (rows.length === 0) return false;
    runs += (await tx.backfillRun.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
    return true;
  });
  return { FLOW_ITERATIONS: iterations, FLOW_EXPERIMENTS: experiments, BACKFILL_RUNS: runs };
}

export function createEvidenceRetentionService(deps: EvidenceRetentionDeps = {}): EvidenceRetentionService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const getRawConfig = deps.getRawRetentionConfig ?? (() => process.env.DIAGNOSTICS_RAW_RETENTION_DAYS);
  const includeFlow = deps.includeFlowExperiments ?? (() => isExperimentsEnabled());

  return {
    async purge(runStart: Date): Promise<EvidencePurgeResult> {
      const cutoffs = computeRetentionCutoffs(runStart, getRawConfig());
      const counts = emptyCounts();
      const failedClasses: RetentionClass[] = [];
      const skippedClasses: RetentionClass[] = [];

      const runners: Record<RetentionClass, (tx: Prisma.TransactionClient) => Promise<Partial<Counts>>> = {
        RAW_PAYLOADS: (tx) => purgeRawPayloads(tx, cutoffs),
        SNAPSHOTS: (tx) => purgeSnapshots(tx, cutoffs),
        OP_LOGS: (tx) => purgeOpLogs(tx, cutoffs, runStart),
        FLOW_EXPERIMENTS: (tx) => purgeFlowExperiments(tx, cutoffs),
      };

      for (const retentionClass of RETENTION_CLASSES) {
        if (retentionClass === 'FLOW_EXPERIMENTS' && !includeFlow()) {
          skippedClasses.push(retentionClass);
          continue;
        }
        try {
          const classCounts = await prisma.$transaction(async (tx) => {
            // Transaction-local bypass of the snapshot delete guards (R27.5).
            await tx.$queryRaw`SELECT set_config('sprintpulse.diag_purge', 'on', true)`;
            const result = await runners[retentionClass](tx);
            if (deps.afterClassDeletes) await deps.afterClassDeletes(retentionClass, tx);
            return result;
          }, TX_OPTIONS);
          for (const [key, value] of Object.entries(classCounts)) {
            counts[key as RetentionCountKey] += value ?? 0;
          }
        } catch (error) {
          // Names only: error messages may carry row values. Counts of the failed
          // class stay 0 because its transaction rolled back (R30.9).
          failedClasses.push(retentionClass);
          console.error(
            `evidence retention: class ${retentionClass} failed: ${error instanceof Error ? error.name : typeof error}`,
          );
        }
      }

      await audit.log({
        action: 'DIAG_RETENTION_RUN',
        actor: 'system',
        metadata: buildAuditMetadata({
          runStartedAt: runStart,
          counts,
          failedClasses,
          ...(cutoffs.defaultApplied ? { reasonCode: 'RAW_WINDOW_DEFAULT_APPLIED' } : {}),
        }),
      });

      return {
        runStartedAt: runStart.toISOString(),
        rawRetentionDays: cutoffs.rawRetentionDays,
        defaultApplied: cutoffs.defaultApplied,
        counts,
        failedClasses,
        skippedClasses,
      };
    },
  };
}

export const evidenceRetentionService = createEvidenceRetentionService();
