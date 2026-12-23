import { describe, it, expect } from 'vitest';
import { getJobEnv } from '@/lib/diagnostics/env';
import { DiagnosticsConfigError } from '@/lib/diagnostics/env';

describe('getJobEnv defaults', () => {
  it('leaves headroom inside the 60 s function limit and a lease that outlasts it', () => {
    const env = getJobEnv({});
    expect(env.functionMaxSeconds).toBe(60);
    expect(env.stepBudgetSeconds).toBe(30);
    expect(env.leaseSeconds).toBe(75);
    // A step stops starting work at least 30 s before the platform would kill it.
    expect(env.functionMaxSeconds - env.stepBudgetSeconds).toBeGreaterThanOrEqual(30);
    // A killed function's lease outlives the function, so a retry cannot overlap it.
    expect(env.leaseSeconds).toBeGreaterThan(env.functionMaxSeconds);
    expect(env.maxMinutes).toBe(30);
  });

  it('still lets the owner override the settings, with the same validation', () => {
    expect(getJobEnv({ DIAGNOSTICS_STEP_BUDGET_SECONDS: '20', DIAGNOSTICS_LEASE_SECONDS: '60' }).stepBudgetSeconds).toBe(20);
    expect(getJobEnv({ DIAGNOSTICS_JOB_MAX_MINUTES: '60' }).maxMinutes).toBe(60);
    expect(() => getJobEnv({ DIAGNOSTICS_STEP_BUDGET_SECONDS: '55' })).toThrow(DiagnosticsConfigError);
    expect(() => getJobEnv({ DIAGNOSTICS_STEP_BUDGET_SECONDS: '30', DIAGNOSTICS_LEASE_SECONDS: '30' })).toThrow(
      DiagnosticsConfigError,
    );
  });
});
