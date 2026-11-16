// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { runCronSteps, additionalCronSteps, type CronStep } from '@/lib/system/cronSteps';
import type { PurgeResult } from '@/lib/services/retentionService';

/**
 * Unit tests for runCronSteps.
 * Validates: Requirements 2.6
 */

const purgeResult: PurgeResult = { responsesDeleted: 3, auditLogsDeleted: 2, pollsHardDeleted: 1 };
const SENTINEL = 'SENTINEL-secret-message-do-not-log';

describe('runCronSteps', () => {
  it('runs purge first and returns its result unchanged with steps [] when no extra steps', async () => {
    const purge = vi.fn().mockResolvedValue(purgeResult);
    const log = vi.fn();
    const result = await runCronSteps(purge, [], log);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ purge: purgeResult, steps: [] });
    expect(result.purge).toBe(purgeResult);
    expect(log).not.toHaveBeenCalled();
  });

  it('runs steps in order after purge and reports successes as ok: true', async () => {
    const order: string[] = [];
    const purge = vi.fn(async () => {
      order.push('purge');
      return purgeResult;
    });
    const steps: CronStep[] = ['step-a', 'step-b'].map((name) => ({
      name,
      run: async () => {
        order.push(name);
      },
    }));
    const result = await runCronSteps(purge, steps, vi.fn());
    expect(order).toEqual(['purge', 'step-a', 'step-b']);
    expect(result.steps).toEqual([
      { name: 'step-a', ok: true },
      { name: 'step-b', ok: true },
    ]);
  });

  it('reports a failing step as ok: false, still runs later steps, and leaves purge unchanged', async () => {
    const purge = vi.fn().mockResolvedValue(purgeResult);
    const later = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    const steps: CronStep[] = [
      { name: 'failing-step', run: async () => { throw new TypeError(SENTINEL); } },
      { name: 'later-step', run: later },
    ];
    const result = await runCronSteps(purge, steps, log);
    expect(later).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      purge: purgeResult,
      steps: [
        { name: 'failing-step', ok: false },
        { name: 'later-step', ok: true },
      ],
    });
    expect(result.purge).toBe(purgeResult);
    expect(JSON.stringify(result)).not.toContain(SENTINEL);

    expect(log).toHaveBeenCalledTimes(1);
    const message = log.mock.calls[0][0] as string;
    expect(message).toContain('failing-step');
    expect(message).toContain('TypeError');
    expect(message).not.toContain(SENTINEL);
  });

  it('rethrows when purge throws and runs no step', async () => {
    const error = new Error('purge failed');
    const purge = vi.fn().mockRejectedValue(error);
    const stepRun = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    await expect(runCronSteps(purge, [{ name: 'step-a', run: stepRun }], log)).rejects.toBe(error);
    expect(stepRun).not.toHaveBeenCalled();
  });

  it('has no additional cron steps registered', () => {
    expect(additionalCronSteps).toEqual([]);
  });
});
