import type { PurgeResult } from '@/lib/services/retentionService';

/**
 * Ordered cron step runner used by the daily cron `GET /api/system/purge`.
 *
 * Contract for later features (e.g. jira-evidence-engine):
 * - Register work by appending a `CronStep` to `additionalCronSteps` below
 *   (a one-line import of the step in this module).
 * - The retention purge always runs first and is not registrable, so no
 *   registration can reorder or remove it. Its result is returned unchanged.
 * - Steps run sequentially in array order, each isolated in its own try/catch.
 *   A failing step is reported as `{ name, ok: false }` and never affects the
 *   purge result or other steps.
 * - Steps must be idempotent (safe to re-run daily), must not depend on each
 *   other's success, must finish well inside the function's max duration, and
 *   must not include secrets or tokens in thrown errors or results.
 */
export interface CronStep {
  /** Stable, unique, kebab-case name, e.g. 'jira-evidence-sync'. Appears in the response. */
  name: string;
  /** Must be idempotent and safe to re-run daily. Must not throw secrets in error messages. */
  run: () => Promise<unknown>;
}

export type CronStepOutcome = { name: string; ok: true } | { name: string; ok: false };

export interface CronRunResult {
  purge: PurgeResult;
  steps: CronStepOutcome[];
}

/** Additional steps run after the purge, in array order. Empty in this bugfix. */
export const additionalCronSteps: CronStep[] = [];

/**
 * Runs the purge first, then each additional step in isolation.
 * Rethrows if `purge()` throws; in that case no later step runs.
 */
export async function runCronSteps(
  purge: () => Promise<PurgeResult>,
  steps: CronStep[] = additionalCronSteps,
  log: (msg: string) => void = console.error
): Promise<CronRunResult> {
  const purgeResult = await purge();

  const outcomes: CronStepOutcome[] = [];
  for (const step of steps) {
    try {
      await step.run();
      outcomes.push({ name: step.name, ok: true });
    } catch (error) {
      // Log the error name only: messages may carry secrets or values.
      const errorName = error instanceof Error ? error.name : typeof error;
      log(`cron step "${step.name}" failed: ${errorName}`);
      outcomes.push({ name: step.name, ok: false });
    }
  }

  return { purge: purgeResult, steps: outcomes };
}
