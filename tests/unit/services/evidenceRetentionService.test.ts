/**
 * evidenceRetentionService with a recording fake client (task 25.1, 24.3 of
 * flow-experiment-support). Synthetic data only. The real-database behaviour
 * (triggers, rollback) is covered by tests/smoke/evidenceRetention.smoke.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  queues: {} as Record<string, string[][]>,
  failOn: null as string | null,
  txCount: 0,
}));

function modelFake(name: string) {
  return {
    findMany: vi.fn(async () => {
      h.calls.push(`${name}.findMany`);
      const queue = h.queues[name] ?? [];
      return (queue.shift() ?? []).map((id) => ({ id }));
    }),
    deleteMany: vi.fn(async (args: { where: { id?: { in: string[] } } }) => {
      h.calls.push(`${name}.deleteMany`);
      if (h.failOn === name) throw new Error('boom with row value SECRET-TITLE');
      return { count: args.where.id?.in.length ?? 2 };
    }),
  };
}

const MODELS = [
  'rawPayload',
  'evidenceSnapshot',
  'snapshotWorkItem',
  'snapshotFlowEvent',
  'snapshotMeasure',
  'snapshotObservation',
  'snapshotQualityIssue',
  'configurationSnapshot',
  'snapshotAnnotation',
  'diagnosticsOpLog',
  'oAuthState',
  'connectionScope',
  'flowExperiment',
  'flowExperimentIteration',
  'backfillRun',
] as const;

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', () => {
  const makeTx = () => {
    const tx: Record<string, unknown> = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        h.calls.push(`sql:${strings.join('?').includes('set_config') ? 'set_config' : 'other'}`);
        return [];
      }),
    };
    for (const m of MODELS) tx[m] = modelFake(m);
    (tx.connectionScope as { findMany: unknown }).findMany = vi.fn(async () => [{ id: 'scope-removed' }]);
    return tx;
  };
  return {
    prisma: {
      $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        h.calls.push('tx:begin');
        h.txCount += 1;
        const result = await cb(makeTx());
        h.calls.push('tx:commit');
        return result;
      },
    },
  };
});

import { createEvidenceRetentionService } from '@/lib/services/evidenceRetentionService';

const RUN = new Date('2030-06-15T02:00:00.000Z');
const log = vi.fn(async () => {});

function service(extra: Parameters<typeof createEvidenceRetentionService>[0] = {}) {
  return createEvidenceRetentionService({
    auditLogger: { log },
    getRawRetentionConfig: () => undefined,
    includeFlowExperiments: () => true,
    ...extra,
  });
}

beforeEach(() => {
  h.calls.length = 0;
  h.queues = {};
  h.failOn = null;
  h.txCount = 0;
  log.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('evidenceRetentionService.purge', () => {
  it('runs one transaction per class, each starting with the transaction-local purge setting', async () => {
    await service().purge(RUN);
    expect(h.txCount).toBe(4);
    const beginIdx = h.calls.flatMap((c, i) => (c === 'tx:begin' ? [i] : []));
    for (const i of beginIdx) expect(h.calls[i + 1]).toBe('sql:set_config');
  });

  it('records zero counts and the default-applied marker when nothing is purgeable', async () => {
    const result = await service().purge(RUN);
    expect(result.failedClasses).toEqual([]);
    expect(Object.values(result.counts).every((n) => n === 0)).toBe(true);
    expect(result.rawRetentionDays).toBe(60);
    expect(result.defaultApplied).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    const entry = (log.mock.calls[0] as unknown[])[0] as { action: string; metadata: Record<string, unknown> };
    expect(entry.action).toBe('DIAG_RETENTION_RUN');
    expect(entry.metadata.reasonCode).toBe('RAW_WINDOW_DEFAULT_APPLIED');
    expect(entry.metadata.runStartedAt).toBe(RUN.toISOString());
    expect(entry.metadata.failedClasses).toEqual([]);
  });

  it('applies a valid window without the default marker', async () => {
    const result = await service({ getRawRetentionConfig: () => '45' }).purge(RUN);
    expect(result.rawRetentionDays).toBe(45);
    expect(result.defaultApplied).toBe(false);
    const entry = (log.mock.calls[0] as unknown[])[0] as { metadata: Record<string, unknown> };
    expect(entry.metadata.reasonCode).toBeUndefined();
  });

  it('deletes snapshot children before the snapshot and counts them separately', async () => {
    h.queues.evidenceSnapshot = [['s1', 's2']];
    const result = await service().purge(RUN);
    const del = h.calls.filter((c) => c.endsWith('.deleteMany'));
    const snapAt = del.indexOf('evidenceSnapshot.deleteMany');
    for (const child of [
      'snapshotWorkItem',
      'snapshotFlowEvent',
      'snapshotMeasure',
      'snapshotObservation',
      'snapshotQualityIssue',
      'configurationSnapshot',
      'snapshotAnnotation',
    ]) {
      const at = del.indexOf(`${child}.deleteMany`);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(snapAt);
    }
    expect(result.counts.SNAPSHOTS).toBe(2);
    expect(result.counts.SNAPSHOT_CHILDREN).toBe(14);
  });

  it('rolls back only the failing class, completes the others and records the failed class', async () => {
    h.queues.rawPayload = [['r1']];
    h.queues.evidenceSnapshot = [['s1']];
    h.failOn = 'rawPayload';
    const result = await service().purge(RUN);
    expect(result.failedClasses).toEqual(['RAW_PAYLOADS']);
    expect(result.counts.RAW_PAYLOADS).toBe(0);
    expect(result.counts.SNAPSHOTS).toBe(1);
    expect(h.calls.filter((c) => c === 'tx:commit')).toHaveLength(3);
    const entry = (log.mock.calls[0] as unknown[])[0] as { metadata: Record<string, unknown> };
    expect(entry.metadata.failedClasses).toEqual(['RAW_PAYLOADS']);
    // Error messages (which can hold row values) never reach the audit row or the log.
    expect(JSON.stringify(entry)).not.toContain('SECRET-TITLE');
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain(
      'SECRET-TITLE',
    );
  });

  it('fails a class when the in-transaction hook throws (rollback seam)', async () => {
    const result = await service({
      afterClassDeletes: async (cls) => {
        if (cls === 'OP_LOGS') throw new Error('injected');
      },
    }).purge(RUN);
    expect(result.failedClasses).toEqual(['OP_LOGS']);
  });

  it('deletes experiment iterations before experiments, then backfill runs', async () => {
    h.queues.flowExperiment = [['e1']];
    h.queues.backfillRun = [['b1', 'b2']];
    const result = await service().purge(RUN);
    const del = h.calls.filter((c) => c.endsWith('.deleteMany'));
    expect(del.indexOf('flowExperimentIteration.deleteMany')).toBeLessThan(del.indexOf('flowExperiment.deleteMany'));
    expect(result.counts.FLOW_EXPERIMENTS).toBe(1);
    expect(result.counts.BACKFILL_RUNS).toBe(2);
  });

  it('skips the experiment class entirely while the experiments flag is off', async () => {
    const result = await service({ includeFlowExperiments: () => false }).purge(RUN);
    expect(result.skippedClasses).toEqual(['FLOW_EXPERIMENTS']);
    expect(h.txCount).toBe(3);
    expect(h.calls.some((c) => c.startsWith('flowExperiment') || c.startsWith('backfillRun'))).toBe(false);
  });
});
