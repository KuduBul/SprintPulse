/**
 * Delivery Diagnostics steps for the daily cron (`GET /api/system/purge`).
 * Requirements: 1.4, 11.8, 11.9, 30.5.
 *
 * `runDiagnosticsCronSteps(now)` is called by the purge handler AFTER the
 * existing purge. While the flag is off it returns `{ skipped: true }` before
 * any import of a diagnostics service and before any database access, so a
 * deployment without the diagnostics tables is never touched. The service
 * modules are loaded lazily for the same reason.
 *
 * With the flag on, evidence retention and the job sweep run one after the
 * other, each wrapped in `settle()`, so a failure in one leaves the other and
 * the existing purge result unchanged.
 */
import { isDiagnosticsEnabled } from '@/lib/diagnostics/flag';

export type Settled<T> = { ok: true; value: T } | { ok: false; errorCode: string };

/**
 * Runs `fn` and never throws. A failure is reduced to the error class name:
 * messages can carry row values or secrets, so they are neither returned nor
 * logged.
 */
export async function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    const errorCode = error instanceof Error && error.name ? error.name : 'UnknownError';
    console.error(`diagnostics cron step failed: ${errorCode}`);
    return { ok: false, errorCode };
  }
}

export interface DiagnosticsCronDeps {
  isEnabled?: () => boolean;
  purgeEvidence?: (now: Date) => Promise<unknown>;
  sweepJobs?: (now: Date, opts: { budgetSeconds: number }) => Promise<unknown>;
  /** Monotonic millisecond clock, injectable for tests. */
  nowMs?: () => number;
}

export type DiagnosticsCronResult =
  | { skipped: true }
  | { skipped: false; evidence: Settled<unknown>; sweep: Settled<unknown> };

/** Function limit the sweep may use after retention; mirrors DIAGNOSTICS_FUNCTION_MAX_SECONDS. */
function sweepBudgetSeconds(elapsedMs: number): number {
  const raw = process.env.DIAGNOSTICS_FUNCTION_MAX_SECONDS;
  const max = raw !== undefined && /^\d+$/.test(raw) && Number(raw) >= 11 ? Number(raw) : 60;
  return Math.max(0, max - 10 - elapsedMs / 1_000);
}

export async function runDiagnosticsCronSteps(
  now: Date,
  deps: DiagnosticsCronDeps = {},
): Promise<DiagnosticsCronResult> {
  // First statement of substance: no DB access while the flag is off (R1.4, R30.5).
  if (!(deps.isEnabled ?? isDiagnosticsEnabled)()) return { skipped: true };

  const nowMs = deps.nowMs ?? (() => Date.now());
  const startMs = nowMs();

  const evidence = await settle(async () => {
    if (deps.purgeEvidence) return deps.purgeEvidence(now);
    const { evidenceRetentionService } = await import('@/lib/services/evidenceRetentionService');
    return evidenceRetentionService.purge(now);
  });

  const sweep = await settle(async () => {
    const opts = { budgetSeconds: sweepBudgetSeconds(nowMs() - startMs) };
    if (deps.sweepJobs) return deps.sweepJobs(now, opts);
    const { extractionJobRunner } = await import('@/lib/services/extractionJobRunner');
    return extractionJobRunner.sweep(now, opts);
  });

  return { skipped: false, evidence, sweep };
}
