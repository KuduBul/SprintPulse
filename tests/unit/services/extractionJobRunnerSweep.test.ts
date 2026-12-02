/**
 * extractionJobRunner.sweep (task 25.3; R11.8, R11.11). Synthetic data only.
 * Jobs are read through a fake client; `step` is exercised through its
 * lost-claim path (claim SQL returns nothing), so no phase body runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  jobs: [] as Array<Record<string, unknown>>,
  findManyArgs: [] as unknown[],
  throwForId: null as string | null,
  timeoutIds: new Set<string>(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    $queryRaw: vi.fn(async () => []), // every claim is lost
    extractionJob: {
      findMany: vi.fn(async (args: { take: number }) => {
        h.findManyArgs.push(args);
        return h.jobs.slice(0, args.take);
      }),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (h.throwForId === where.id) throw new Error('db down SECRET-TITLE');
        const job = h.jobs.find((j) => j.id === where.id);
        if (!job) return null;
        return h.timeoutIds.has(where.id) ? { ...job, state: 'failed', failureReason: 'JOB_TIMEOUT' } : job;
      }),
    },
  },
}));

import { createExtractionJobRunner } from '@/lib/services/extractionJobRunner';

const NOW = new Date('2030-06-15T02:00:00.000Z');
const job = (id: string) => ({
  id,
  tenantKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  state: 'running',
  phase: 'SEARCH',
  pagesCompleted: 1,
  itemsRetrieved: 10,
  resumeAt: null,
  waitReason: null,
  failureReason: null,
  cancelRequestedAt: null,
  snapshotId: null,
});
const counter = { liveCounts: vi.fn(async () => ({ total: 0, byEndpoint: {} })) };
const runner = () =>
  createExtractionJobRunner({
    requestCounter: counter as never,
    isApiTokenModeEnabled: () => false,
  });

beforeEach(() => {
  h.jobs = [job('j1'), job('j2'), job('j3'), job('j4')];
  h.findManyArgs = [];
  h.throwForId = null;
  h.timeoutIds.clear();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('extractionJobRunner.sweep', () => {
  it('selects at most DIAGNOSTICS_SWEEP_MAX_JOBS (default 3), oldest first, and steps each once', async () => {
    const result = await runner().sweep(NOW);
    const args = h.findManyArgs[0] as { take: number; orderBy: unknown; where: Record<string, unknown> };
    expect(args.take).toBe(3);
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
    expect(result.claimed).toBe(3);
  });

  it('filters on open states, an expired lease and a reached resume time, and skips API-token jobs while the mode is off', async () => {
    await runner().sweep(NOW);
    const { where } = h.findManyArgs[0] as { where: Record<string, unknown> };
    expect(where.state).toEqual({ in: ['queued', 'running', 'waiting_rate_limit'] });
    expect(JSON.stringify(where.AND)).toContain('leaseExpiresAt');
    expect(JSON.stringify(where.AND)).toContain('resumeAt');
    expect(where.connection).toEqual({ authType: { not: 'api_token' } });
  });

  it('honours a configured limit and does no database work when it is 0', async () => {
    vi.stubEnv('DIAGNOSTICS_SWEEP_MAX_JOBS', '1');
    expect((await runner().sweep(NOW)).claimed).toBe(1);
    h.findManyArgs = [];
    vi.stubEnv('DIAGNOSTICS_SWEEP_MAX_JOBS', '0');
    expect(await runner().sweep(NOW)).toEqual({ claimed: 0, advanced: 0, failedTimeout: 0, errored: 0 });
    expect(h.findManyArgs).toHaveLength(0);
  });

  it('keeps going when one job throws, counting it without its message', async () => {
    h.throwForId = 'j2';
    const result = await runner().sweep(NOW);
    expect(result).toMatchObject({ claimed: 3, errored: 1 });
    expect(JSON.stringify(result)).not.toContain('SECRET-TITLE');
  });

  it('counts abandoned jobs failed as JOB_TIMEOUT', async () => {
    h.timeoutIds.add('j1');
    const result = await runner().sweep(NOW);
    expect(result.failedTimeout).toBe(1);
  });

  it('stops starting jobs once the function-limit budget is used', async () => {
    let ms = 0;
    const r = createExtractionJobRunner({
      requestCounter: counter as never,
      isApiTokenModeEnabled: () => false,
      now: () => (ms += 20_000), // each read advances the clock by 20 s
    });
    const result = await r.sweep(NOW, { budgetSeconds: 30 });
    expect(result.claimed).toBeLessThan(3);
  });
});
