/**
 * requestRefresh with `asOfMode: 'retro_point'` (flow-experiment-support R23).
 * Prisma and the configuration service are mocked; synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
const h = vi.hoisted(() => {
  const db = {
    connectionScope: { findFirst: vi.fn() },
    evidenceSnapshot: { findFirst: vi.fn() },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return { db };
});
vi.mock('@/lib/db/client', () => ({ prisma: h.db }));
import { createSnapshotService, AsOfOutOfRangeError } from '@/lib/services/snapshotService';
import type { IterationSummary } from '@/lib/diagnostics/core/types';

const USER = '8e3f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a44';
const SCOPE = '7c1f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a22';
const CONN = '1a1f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a33';
const JOB = '2b2f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a44';
const rule = { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' } as const;
const baseConfig = {
  schema: 1,
  scopeId: 'scope-1',
  iterationFieldId: 'f1',
  blockingFieldId: null,
  statuses: {},
  sets: { not_started: ['1'], active: ['2'], testing: [], blocked: [], terminal: ['3'], cancelled: [] },
  stageRanks: { not_started: 0, active: 10, testing: 20, blocked: 10, terminal: 30 },
  backwardOverrides: [],
  timezone: 'Africa/Johannesburg',
  holidays: [],
  workingWeekdays: [1, 2, 3, 4, 5],
  thresholds: {},
  blockingMergeToleranceMinutes: 60,
  minSampleSize: 5,
  minCompleteness: 0.9,
  percentileMinSampleSize: 20,
  asOfOffsetMinutes: 0,
  scopeOverloadEnabled: false,
};
const configuration = { current: vi.fn() };
const audit = { log: vi.fn() };
const service = createSnapshotService({ auditLogger: audit as never, configurationService: configuration as never });

// Planned end Fri 2030-01-18; the retro point is Thu 2030-01-17 11:00 SAST = 09:00Z.
const closed: IterationSummary = {
  id: '9001',
  name: 'Synthetic Sprint',
  state: 'closed',
  startTime: '2030-01-07T06:00:00Z',
  endTime: '2030-01-18T15:00:00Z',
  completionTime: '2030-01-19T12:00:00Z',
  scopeId: 'scope-1',
};
const active: IterationSummary = { ...closed, state: 'active', completionTime: undefined };

function useConfig(extra: Record<string, unknown> = {}) {
  configuration.current.mockResolvedValue({ version: 3, config: { ...baseConfig, ...extra } });
}
/** The values bound into the job insert, flattened. */
function insertedValues(): unknown[] {
  const call = h.db.$executeRaw.mock.calls[0];
  return call ? (call.slice(1) as unknown[]) : [];
}
function publishedHashes(): string[] {
  return h.db.evidenceSnapshot.findFirst.mock.calls.map((c) => (c[0] as { where: { idempotencyHash: string } }).where.idempotencyHash);
}

beforeEach(() => {
  vi.resetAllMocks();
  h.db.connectionScope.findFirst.mockResolvedValue({ id: SCOPE, connectionId: CONN });
  h.db.evidenceSnapshot.findFirst.mockResolvedValue(null);
  h.db.$queryRaw.mockResolvedValue([{ id: JOB }]);
  h.db.$transaction.mockImplementation(async (fn: (tx: typeof h.db) => unknown) => fn(h.db));
});

describe('requestRefresh with asOfMode retro_point', () => {
  it('uses the computed instant as the As_Of and stores the mode retro_point', async () => {
    useConfig({ retroPoint: rule });
    const result = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: closed,
      asOfMode: 'retro_point',
      receivedAt: new Date('2030-01-25T08:00:00Z'),
    });
    expect(result).toEqual({ jobId: JOB });
    const values = insertedValues();
    expect(values).toContain('retro_point');
    expect(values.find((v) => v instanceof Date)).toEqual(new Date('2030-01-17T09:00:00Z'));
  });

  it('works for an active Sprint whose retro point has been reached', async () => {
    useConfig({ retroPoint: rule });
    const result = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: active,
      asOfMode: 'retro_point',
      receivedAt: new Date('2030-01-17T10:00:00Z'),
    });
    expect(result).toEqual({ jobId: JOB });
    expect(insertedValues()).toContain('retro_point');
  });

  it('falls back to now and says why when the retro point is still in the future', async () => {
    useConfig({ retroPoint: rule });
    const receivedAt = new Date('2030-01-16T08:00:00Z');
    const result = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: active,
      asOfMode: 'retro_point',
      receivedAt,
    });
    expect(result).toMatchObject({
      jobId: JOB,
      retroPointFallback: { code: 'RETRO_POINT_NOT_REACHED', message: 'Retro point not reached yet; measured now' },
    });
    const values = insertedValues();
    expect(values).toContain('now');
    expect(values).not.toContain('retro_point');
    expect(values.find((v) => v instanceof Date)).toEqual(receivedAt);
  });

  it('falls back to completion for a closed Sprint when the retro point cannot be computed', async () => {
    useConfig({ retroPoint: { anchor: 'before_sprint_end', workingDay: 9, time: '08:00' } });
    const early = { ...closed, startTime: '2030-01-17T06:00:00Z' };
    const result = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: early,
      asOfMode: 'retro_point',
      receivedAt: new Date('2030-01-25T08:00:00Z'),
    });
    expect(result).toMatchObject({ retroPointFallback: { code: 'RETRO_POINT_BEFORE_ITERATION_START' } });
    expect(insertedValues()).toContain('completion');
  });

  it('falls back when the Sprint has no planned end', async () => {
    useConfig({ retroPoint: rule });
    const result = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: { ...closed, endTime: undefined },
      asOfMode: 'retro_point',
      receivedAt: new Date('2030-01-25T08:00:00Z'),
    });
    expect(result).toMatchObject({ retroPointFallback: { code: 'RETRO_POINT_NOT_COMPUTABLE' } });
  });

  it('is an ordinary request when the board has no retro point: same hash, no fallback field', async () => {
    useConfig();
    const receivedAt = new Date('2030-01-25T08:00:00Z');
    const plain = await service.requestRefresh(USER, { connectionScopeId: SCOPE, iteration: closed, receivedAt });
    const asked = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: closed,
      asOfMode: 'retro_point',
      receivedAt,
    });
    expect(plain).toEqual({ jobId: JOB });
    expect(asked).toEqual({ jobId: JOB });
    const [a, b] = publishedHashes();
    expect(a).toBe(b);
    expect(insertedValues()).toContain('completion');
  });

  it('without the mode, a board with a retro point keeps measuring at completion', async () => {
    useConfig({ retroPoint: rule });
    await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: closed,
      receivedAt: new Date('2030-01-25T08:00:00Z'),
    });
    expect(insertedValues()).toContain('completion');
  });

  it('creates a different identity than the completion request and returns an existing retro-point Snapshot', async () => {
    useConfig({ retroPoint: rule });
    const receivedAt = new Date('2030-01-25T08:00:00Z');
    await service.requestRefresh(USER, { connectionScopeId: SCOPE, iteration: closed, receivedAt });
    await service.requestRefresh(USER, { connectionScopeId: SCOPE, iteration: closed, asOfMode: 'retro_point', receivedAt });
    const [completionHash, retroHash] = publishedHashes();
    expect(completionHash).not.toBe(retroHash);

    h.db.evidenceSnapshot.findFirst.mockResolvedValue({ id: 'snap-existing' });
    h.db.$executeRaw.mockClear();
    const again = await service.requestRefresh(USER, { connectionScopeId: SCOPE, iteration: closed, asOfMode: 'retro_point', receivedAt });
    expect(again).toEqual({ snapshotId: 'snap-existing' });
    expect(h.db.$executeRaw).not.toHaveBeenCalled();
    expect(publishedHashes().at(-1)).toBe(retroHash);
  });

  it('repull still enqueues a new job', async () => {
    useConfig({ retroPoint: rule });
    h.db.evidenceSnapshot.findFirst.mockResolvedValue({ id: 'snap-existing' });
    const result = await service.requestRefresh(USER, {
      connectionScopeId: SCOPE,
      iteration: closed,
      asOfMode: 'retro_point',
      repull: true,
      receivedAt: new Date('2030-01-25T08:00:00Z'),
    });
    expect(result).toEqual({ jobId: JOB });
    expect(h.db.evidenceSnapshot.findFirst).not.toHaveBeenCalled();
  });

  it('an explicit asOf wins over the mode and keeps the existing validation', async () => {
    useConfig({ retroPoint: rule });
    await expect(
      service.requestRefresh(USER, {
        connectionScopeId: SCOPE,
        iteration: closed,
        asOfMode: 'retro_point',
        asOf: '2030-01-01T00:00:00Z',
        receivedAt: new Date('2030-01-25T08:00:00Z'),
      }),
    ).rejects.toBeInstanceOf(AsOfOutOfRangeError);
  });
});
