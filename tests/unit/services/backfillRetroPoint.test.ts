/**
 * Backfill with a retro point rule (flow-experiment-support R23): each Iteration is requested
 * in retro_point mode and the entry records whether the rule or a fallback applied.
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
const h = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  saved: [] as unknown[],
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    backfillRun: {
      findFirst: async () => (h.run ? { ...h.run } : null),
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        h.saved.push(data.results);
        if (h.run) Object.assign(h.run, data);
        return { count: 1 };
      },
    },
    extractionJob: { updateMany: async () => ({ count: 1 }), findMany: async () => [] },
    connectionScope: { findFirst: async () => ({ id: SCOPE }) },
  },
}));
const SCOPE = '33333333-3333-4333-8333-333333333333';
import { createBackfillService } from '@/lib/services/backfillService';

const iteration = { id: '9001', name: 'Synthetic Sprint', state: 'closed', scopeId: 'S' };
const discovery = { listIterations: vi.fn() };
const snapshots = { requestRefresh: vi.fn() };
const configuration = { current: vi.fn() };
const runner = { step: vi.fn(), get: vi.fn(), cancel: vi.fn() };
const service = () =>
  createBackfillService({
    discoveryService: discovery as never,
    snapshotService: snapshots as never,
    configurationService: configuration as never,
    jobRunner: runner as never,
  });

function freshRun() {
  h.run = {
    id: 'run-1',
    tenantKey: 'user-1',
    connectionScopeId: SCOPE,
    status: 'queued',
    iterationIds: ['9001'],
    results: [{ iterationId: '9001', state: 'pending' }],
    currentIndex: 0,
    isDeleted: false,
    finishedAt: null,
    createdAt: new Date('2030-01-01T00:00:00Z'),
  };
}
const rule = { anchor: 'after_sprint_end', workingDay: 0, time: '09:15' };

beforeEach(() => {
  h.saved = [];
  freshRun();
  discovery.listIterations.mockReset().mockResolvedValue([iteration]);
  snapshots.requestRefresh.mockReset();
  configuration.current.mockReset();
  runner.step.mockReset();
});

describe('backfill step with a retro point rule', () => {
  it('requests the Iteration in retro_point mode and records that the retro point was used', async () => {
    configuration.current.mockResolvedValue({ version: 2, config: { retroPoint: rule } });
    snapshots.requestRefresh.mockResolvedValue({ jobId: 'job-1' });
    const dto = await service().step('user-1', 'run-1');
    expect(snapshots.requestRefresh).toHaveBeenCalledWith('user-1', expect.objectContaining({ asOfMode: 'retro_point' }));
    expect(dto.entries[0]).toMatchObject({ state: 'running', jobId: 'job-1', retroPoint: { used: true } });
  });

  it('records the fallback reason when the retro point was not used', async () => {
    configuration.current.mockResolvedValue({ version: 2, config: { retroPoint: rule } });
    snapshots.requestRefresh.mockResolvedValue({
      jobId: 'job-1',
      retroPointFallback: { code: 'RETRO_POINT_NOT_REACHED', message: 'Retro point not reached yet; measured now' },
    });
    const dto = await service().step('user-1', 'run-1');
    expect(dto.entries[0]).toMatchObject({ retroPoint: { used: false, fallbackReason: 'RETRO_POINT_NOT_REACHED' } });
  });

  it('completes an entry from an existing retro-point Snapshot without a job', async () => {
    configuration.current.mockResolvedValue({ version: 2, config: { retroPoint: rule } });
    snapshots.requestRefresh.mockResolvedValue({ snapshotId: 'snap-1' });
    const dto = await service().step('user-1', 'run-1');
    expect(dto.entries[0]).toMatchObject({ state: 'completed', snapshotId: 'snap-1', retroPoint: { used: true } });
  });

  it('is unchanged without a rule: no mode passed and no retro point recorded', async () => {
    configuration.current.mockResolvedValue({ version: 2, config: {} });
    snapshots.requestRefresh.mockResolvedValue({ jobId: 'job-1' });
    const dto = await service().step('user-1', 'run-1');
    const input = snapshots.requestRefresh.mock.calls[0]?.[1] as Record<string, unknown>;
    expect('asOfMode' in input).toBe(false);
    expect('retroPoint' in (dto.entries[0] ?? {})).toBe(false);
  });
});

describe('backfill estimate', () => {
  it('says whether the board has a retro point', async () => {
    configuration.current.mockResolvedValue({ version: 2, config: { retroPoint: rule } });
    expect((await service().estimate('user-1', SCOPE, ['9001'])).retroPoint).toBe(true);
    configuration.current.mockResolvedValue({ version: 2, config: {} });
    expect((await service().estimate('user-1', SCOPE, ['9001'])).retroPoint).toBe(false);
  });
});

describe('backfill repull (pull fresh from Jira)', () => {
  it('passes repull to the refresh request only for entries started with it', async () => {
    configuration.current.mockResolvedValue({ version: 2, config: {} });
    snapshots.requestRefresh.mockResolvedValue({ jobId: 'job-1' });
    h.run!.results = [{ iterationId: '9001', state: 'pending', repull: true }];
    await service().step('user-1', 'run-1');
    expect(snapshots.requestRefresh).toHaveBeenCalledWith('user-1', expect.objectContaining({ repull: true }));

    freshRun();
    snapshots.requestRefresh.mockClear();
    await service().step('user-1', 'run-1');
    const input = snapshots.requestRefresh.mock.calls[0]?.[1] as Record<string, unknown>;
    expect('repull' in input).toBe(false);
  });
});
