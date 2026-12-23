/**
 * Job failure reasons (task 29.2; design Error Handling rows "Publish
 * preconditions unmet" and "Rule set contains prohibited term"). Synthetic data
 * only.
 *
 * A staging step that cannot publish must end the job as `failed` with its
 * reason code, not loop until the job times out.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', async () => ({
  prisma: (await import('../api/diagnostics/support/fakePrisma')).fakeDb.client,
}));

import { fakeDb } from '../api/diagnostics/support/fakePrisma';
import { createExtractionPhases } from '@/lib/services/extractionPhases';
import { createExtractionJobRunner, type PhaseStepOutcome } from '@/lib/services/extractionJobRunner';
import { PublishPreconditionError } from '@/lib/services/snapshotService';
import { RulesetRejectedError } from '@/lib/diagnostics/core/ruleSet';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TENANT = uuid(900);
const JOB_ID = uuid(1);
const job = {
  id: JOB_ID,
  tenantKey: TENANT,
  connectionId: uuid(2),
  connectionScopeId: uuid(3),
  iterationId: '5001',
  state: 'running',
  phase: 'NORMALIZE',
  stepAttempts: 1,
  cancelRequestedAt: null,
  pagesCompleted: 4,
  itemsRetrieved: 20,
  resumeAt: null,
  waitReason: null,
  failureReason: null,
  snapshotId: null,
};

beforeEach(() => {
  fakeDb.reset({ extractionJob: [job] });
});

describe('staging step outcomes', () => {
  function phases(snapshots: Record<string, unknown>) {
    return createExtractionPhases({ snapshotService: snapshots as never });
  }

  it('a rejected rule set fails the job with RULESET_REJECTED', async () => {
    const step = phases({
      buildAndStage: vi.fn().mockRejectedValue(new RulesetRejectedError('STALE_ITEM' as never, 'bad term', 'template')),
    });
    const outcome = await step(job as never);
    expect(outcome).toEqual({ kind: 'failed', progressed: false, failureReason: 'RULESET_REJECTED' });
  });

  it.each(['PUBLISH_PRECONDITION_LEDGER', 'PUBLISH_PRECONDITION_COMPLETENESS', 'PUBLISH_PRECONDITION_REFERENCES'] as const)(
    '%s fails the job with that code',
    async (code) => {
      const step = phases({ publish: vi.fn().mockRejectedValue(new PublishPreconditionError(code, 'unmet')) });
      const outcome = await step({ ...job, phase: 'PUBLISH' } as never);
      expect(outcome).toEqual({ kind: 'failed', progressed: false, failureReason: code });
    },
  );

  it('lets any other error through, so the runner retries the step', async () => {
    const step = phases({ buildAndStage: vi.fn().mockRejectedValue(new Error('transient')) });
    await expect(step(job as never)).rejects.toThrow('transient');
  });
});

describe('runner records the reason', () => {
  const counter = { liveCounts: vi.fn(async () => ({ total: 0, byEndpoint: {} })), finalizeToJob: vi.fn(async () => undefined) };

  function installRawHandler() {
    fakeDb.rawHandler = (sql, values) => {
      if (sql.includes("'JOB_TIMEOUT'")) return []; // not timed out
      if (sql.includes('RETURNING j.*')) return [job]; // lease claim
      if (sql.includes(`SET "state" = 'failed'`)) {
        return [{ ...job, state: 'failed', failureReason: values[0] }];
      }
      if (sql.includes('"leaseOwner" = NULL')) return [job];
      return [];
    };
  }

  it.each<PhaseStepOutcome['failureReason']>(['RULESET_REJECTED', 'PUBLISH_PRECONDITION_LEDGER'])(
    'marks the job failed with %s, finalises counts and audits it in one transaction',
    async (reason) => {
      installRawHandler();
      const runner = createExtractionJobRunner({
        requestCounter: counter as never,
        isApiTokenModeEnabled: () => true,
        runPhaseStep: async () => ({ kind: 'failed', progressed: false, ...(reason ? { failureReason: reason } : {}) }),
      });
      const progress = await runner.step(TENANT, JOB_ID);
      expect(progress.state).toBe('failed');
      expect(progress.failureReason).toBe(reason);
      expect(counter.finalizeToJob).toHaveBeenCalled();
      const audit = (fakeDb.tables.auditLog ?? []).map((r) => ({
        action: r.action,
        errorCode: (r.metadata as Record<string, unknown>).errorCode,
      }));
      expect(audit).toEqual([{ action: 'DIAG_JOB_CANCELLED', errorCode: reason }]);
    },
  );
});

describe('step budget: never start a piece of work that would not fit', () => {
  const counter = { liveCounts: vi.fn(async () => ({ total: 0, byEndpoint: {} })), finalizeToJob: vi.fn(async () => undefined) };

  function installRawHandler() {
    fakeDb.rawHandler = (sql) => {
      if (sql.includes("'JOB_TIMEOUT'")) return [];
      if (sql.includes('RETURNING j.*')) return [{ ...job, phase: 'SEARCH' }];
      if (sql.includes('"leaseOwner" = NULL')) return [{ ...job, phase: 'SEARCH' }];
      return [];
    };
  }

  /** A fake clock; each piece of work advances it by `pieceMs`. */
  function runnerWith(pieceMs: number) {
    let now = 0;
    const runPhaseStep = vi.fn(async () => {
      now += pieceMs;
      return { kind: 'continue', progressed: true } as PhaseStepOutcome;
    });
    const runner = createExtractionJobRunner({
      requestCounter: counter as never,
      isApiTokenModeEnabled: () => true,
      now: () => now,
      runPhaseStep,
    });
    return { runner, runPhaseStep, elapsed: () => now };
  }

  beforeEach(() => {
    vi.stubEnv('DIAGNOSTICS_STEP_BUDGET_SECONDS', '30');
    vi.stubEnv('DIAGNOSTICS_LEASE_SECONDS', '75');
    installRawHandler();
  });

  it('stops before a piece that would overrun the budget (12 s pieces: 2 run, not 3)', async () => {
    const { runner, runPhaseStep, elapsed } = runnerWith(12_000);
    await runner.step(TENANT, JOB_ID);
    // After 2 pieces 24 s have passed; a third 12 s piece would end at 36 s > 30 s.
    expect(runPhaseStep).toHaveBeenCalledTimes(2);
    expect(elapsed()).toBeLessThanOrEqual(30_000);
  });

  it('still runs many short pieces within the budget', async () => {
    const { runner, runPhaseStep, elapsed } = runnerWith(1_000);
    await runner.step(TENANT, JOB_ID);
    expect(runPhaseStep).toHaveBeenCalledTimes(29);
    expect(elapsed()).toBeLessThanOrEqual(30_000);
  });

  it('always runs at least one piece, even if that piece alone is long', async () => {
    const { runner, runPhaseStep } = runnerWith(40_000);
    await runner.step(TENANT, JOB_ID);
    expect(runPhaseStep).toHaveBeenCalledTimes(1);
  });
});
