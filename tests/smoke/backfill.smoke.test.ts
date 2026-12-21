import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/db/client';
import { createBackfillService } from '@/lib/services/backfillService';
import { createExperimentService } from '@/lib/services/experimentService';
import { BackfillRuleError, ExperimentRuleError } from '@/lib/services/experimentErrors';
import { RULE_SET_VERSION } from '@/lib/diagnostics/core/ruleSet';

/**
 * REAL-DATABASE smoke test for experiments and backfill
 * (flow-experiment-support task 15.4; R15, R16.3).
 *
 *  - The partial unique index permits one active Backfill_Run per
 *    Connection_Scope and ignores finished, cancelled and soft-deleted runs.
 *  - `backfillService` start, step and cancel run against the real tables: one
 *    active run per board (typed error naming the existing run), the Iteration's
 *    job is tagged with the run, a terminal job completes its entry, and a
 *    cancelled run frees the board.
 *  - `experimentService` stores, audits (same transaction) and isolates by tenant.
 *
 * The source side is faked (no connector, no network): Discovery, the refresh
 * operation and the job runner are replaced. Synthetic data only. Never runs
 * against production (the smoke config refuses the production host). Every row
 * is removed in afterAll.
 */

// Audit metadata only accepts UUID-shaped tenant keys.
const tenantKey = randomUUID();
const otherTenant = randomUUID();
const SLOW = 180_000;

const ids = { team: '', connection: '', scopeA: '', scopeB: '', job: '' };

const iterations = [
  { id: '9001', name: 'Iteration 1', state: 'closed' as const, startTime: '2030-01-01T08:00:00.000Z', scopeId: 'S' },
  { id: '9002', name: 'Iteration 2', state: 'closed' as const, startTime: '2030-01-15T08:00:00.000Z', scopeId: 'S' },
  { id: '9003', name: 'Iteration 3', state: 'active' as const, startTime: '2030-01-29T08:00:00.000Z', scopeId: 'S' },
];
const discovery = { listIterations: vi.fn(async () => iterations) };

async function seed(): Promise<void> {
  const team = await prisma.team.create({
    data: { name: 'SMOKE backfill', pin: String(Math.floor(100000 + Math.random() * 899999)), userId: tenantKey },
  });
  ids.team = team.id;
  const connection = await prisma.diagnosticsConnection.create({
    data: {
      tenantKey,
      userId: tenantKey,
      authType: 'api_token',
      siteId: 'example.atlassian.net',
      siteUrl: 'https://example.atlassian.net',
      siteName: 'Example',
      status: 'active',
      grantedScopes: [],
    },
  });
  ids.connection = connection.id;
  const a = await prisma.connectionScope.create({
    data: { tenantKey, connectionId: connection.id, scopeId: 'SCOPE-A', scopeName: 'Scope A', teamId: team.id },
  });
  ids.scopeA = a.id;
  const team2 = await prisma.team.create({
    data: { name: 'SMOKE backfill 2', pin: String(Math.floor(100000 + Math.random() * 899999)), userId: tenantKey },
  });
  const b = await prisma.connectionScope.create({
    data: { tenantKey, connectionId: connection.id, scopeId: 'SCOPE-B', scopeName: 'Scope B', teamId: team2.id },
  });
  ids.scopeB = b.id;
  const job = await prisma.extractionJob.create({
    data: {
      tenantKey,
      connectionId: connection.id,
      connectionScopeId: a.id,
      iterationId: '9001',
      asOf: new Date('2030-01-14T00:00:00Z'),
      asOfMode: 'completion',
      configVersion: 1,
      ruleSetVersion: RULE_SET_VERSION,
      idempotencyHash: `smoke-${randomUUID()}`,
      state: 'queued',
    },
  });
  ids.job = job.id;
}

async function cleanup(): Promise<void> {
  const tenants = { tenantKey: { in: [tenantKey, otherTenant] } };
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('sprintpulse.diag_purge', 'on', true)`;
      await tx.flowExperimentIteration.deleteMany({ where: tenants });
      await tx.flowExperiment.deleteMany({ where: tenants });
      await tx.backfillRun.deleteMany({ where: tenants });
      await tx.extractionJob.deleteMany({ where: tenants });
      await tx.connectionScope.deleteMany({ where: tenants });
      await tx.diagnosticsConnection.deleteMany({ where: tenants });
      await tx.team.deleteMany({ where: { userId: { in: [tenantKey, otherTenant] } } });
      await tx.auditLog.deleteMany({ where: { actor: { in: [tenantKey, otherTenant] } } });
    },
    { timeout: 60_000, maxWait: 20_000 },
  );
}

const newRun = (connectionScopeId: string, status: string, isDeleted = false) =>
  prisma.backfillRun.create({
    data: { tenantKey, connectionScopeId, status, iterationIds: ['9001'], results: [], isDeleted },
  });

// File-level hooks: both describes share one seeded tenant, removed after the last test.
beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  await cleanup();
  await seed();
}, SLOW);
afterAll(async () => {
  await cleanup();
}, SLOW);

describe('Backfill_Run single-active-run index (real database)', () => {
  it('rejects a second active run for the same Connection_Scope', async () => {
    const first = await newRun(ids.scopeA, 'queued');
    await expect(newRun(ids.scopeA, 'queued')).rejects.toMatchObject({ code: 'P2002' });
    await expect(newRun(ids.scopeA, 'running')).rejects.toMatchObject({ code: 'P2002' });
    // A different board is not blocked.
    const other = await newRun(ids.scopeB, 'running');
    expect(other.id).not.toBe(first.id);

    // Moving the first run to running is allowed; a finished run frees the board.
    await prisma.backfillRun.update({ where: { id: first.id }, data: { status: 'running' } });
    await expect(newRun(ids.scopeA, 'queued')).rejects.toMatchObject({ code: 'P2002' });
    await prisma.backfillRun.update({ where: { id: first.id }, data: { status: 'completed' } });
    const next = await newRun(ids.scopeA, 'queued');
    expect(next.status).toBe('queued');

    // Finished, cancelled and soft-deleted runs never block, however many exist.
    await prisma.backfillRun.update({ where: { id: next.id }, data: { status: 'cancelled' } });
    await newRun(ids.scopeA, 'completed');
    await newRun(ids.scopeA, 'failed');
    await newRun(ids.scopeA, 'queued', true);
    const live = await newRun(ids.scopeA, 'queued');
    expect(live.isDeleted).toBe(false);

    await prisma.backfillRun.updateMany({ where: { tenantKey }, data: { status: 'cancelled' } });
  }, SLOW);

  it('starts, steps and cancels through the service, with audit and the job tagged to the run', async () => {
    await prisma.backfillRun.deleteMany({ where: { tenantKey } });
    const requestRefresh = vi.fn(async (_u: string, input: { iteration: { id: string } | null }) =>
      input.iteration?.id === '9001' ? { jobId: ids.job } : { snapshotId: 'published-snapshot-1' },
    );
    const jobStep = vi.fn(async () => ({
      jobId: ids.job,
      state: 'completed' as const,
      phase: 'PUBLISH' as const,
      pagesCompleted: 3,
      itemsRetrieved: 10,
      resumeAt: null,
      waitReason: null,
      failureReason: null,
      requestCounts: { total: 7, byEndpoint: { search_jql: 7 } },
      cancelRequested: false,
      snapshotId: 'snapshot-from-job',
    }));
    const jobCancel = vi.fn();
    const service = createBackfillService({
      discoveryService: discovery as never,
      snapshotService: { requestRefresh } as never,
      jobRunner: { step: jobStep, get: jobStep, cancel: jobCancel } as never,
    });

    // R16.1: an Iteration that is not closed is named; nothing is created.
    await expect(service.start(tenantKey, ids.scopeA, ['9001', '9003'])).rejects.toMatchObject({
      rule: 'ITERATION_NOT_CLOSED',
      iterationId: '9003',
    });
    await expect(service.start(tenantKey, ids.scopeA, ['9001', '9001'])).rejects.toBeInstanceOf(BackfillRuleError);
    expect(await prisma.backfillRun.count({ where: { tenantKey } })).toBe(0);

    // Another tenant's board is the same not-found, with nothing written.
    await expect(service.start(otherTenant, ids.scopeA, ['9001'])).rejects.toThrow('Resource not found');

    const started = await service.start(tenantKey, ids.scopeA, ['9001', '9002']);
    expect(started).toMatchObject({ status: 'queued', total: 2 });
    expect(started.entries.map((e) => e.state)).toEqual(['pending', 'pending']);

    // R16.3: a second active run for the board is refused, naming the first.
    await expect(service.start(tenantKey, ids.scopeA, ['9002'])).rejects.toMatchObject({
      rule: 'ACTIVE_RUN_EXISTS',
      activeRunId: started.id,
    });

    // Step 1 starts Iteration 1's refresh and records its job; the job is tagged with the run.
    const afterStart = await service.step(tenantKey, started.id);
    expect(afterStart.status).toBe('running');
    expect(afterStart.entries[0]).toMatchObject({ state: 'running', jobId: ids.job });
    expect((await prisma.extractionJob.findUniqueOrThrow({ where: { id: ids.job } })).backfillRunId).toBe(started.id);

    // Step 2 drives that job (no second refresh); a terminal job completes the entry.
    const afterDrive = await service.step(tenantKey, started.id);
    expect(requestRefresh).toHaveBeenCalledTimes(1);
    expect(afterDrive.entries[0]).toMatchObject({ state: 'completed', snapshotId: 'snapshot-from-job', requests: 7 });
    expect(afterDrive.currentIndex).toBe(1);

    // Step 3: Iteration 2 already has a published Snapshot, so it completes without a job.
    const afterSecond = await service.step(tenantKey, started.id);
    expect(afterSecond.entries[1]).toMatchObject({ state: 'completed', snapshotId: 'published-snapshot-1', requests: 0 });
    expect(afterSecond.status).toBe('completed');
    expect(afterSecond.finishedAt).not.toBeNull();

    // A finished run frees the board, and stepping or cancelling it changes nothing.
    expect((await service.step(tenantKey, started.id)).status).toBe('completed');
    expect((await service.cancel(tenantKey, started.id)).status).toBe('completed');

    const second = await service.start(tenantKey, ids.scopeA, ['9002']);
    const cancelled = await service.cancel(tenantKey, second.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.entries[0]).toMatchObject({ state: 'cancelled', reasonCode: 'RUN_CANCELLED' });
    expect(jobCancel).not.toHaveBeenCalled();

    // Audit: requested twice, cancelled once (the finished run wrote nothing on cancel).
    const audits = await prisma.auditLog.findMany({
      where: { actor: tenantKey, action: { in: ['DIAG_BACKFILL_REQUESTED', 'DIAG_BACKFILL_CANCELLED'] } },
    });
    expect(audits.filter((a) => a.action === 'DIAG_BACKFILL_REQUESTED')).toHaveLength(2);
    const cancelAudit = audits.filter((a) => a.action === 'DIAG_BACKFILL_CANCELLED');
    expect(cancelAudit).toHaveLength(1);
    expect(cancelAudit[0]?.metadata).toMatchObject({ backfillRunId: second.id, iterationCount: 1 });

    // Another tenant cannot read, step or cancel the run.
    for (const call of [
      () => service.get(otherTenant, second.id),
      () => service.step(otherTenant, second.id),
      () => service.cancel(otherTenant, second.id),
    ]) {
      await expect(call()).rejects.toThrow('Resource not found');
    }
  }, SLOW);

  it('estimates from recorded request counts, and says unknown without any', async () => {
    const service = createBackfillService({ discoveryService: discovery as never });
    expect(await service.estimate(tenantKey, ids.scopeB, ['9001', '9002'])).toEqual({ requests: 'unknown', basedOnJobs: 0, retroPoint: false });
    await prisma.extractionJob.update({
      where: { id: ids.job },
      data: { state: 'completed', requestCounts: { total: 10, byEndpoint: { search_jql: 10 } }, finishedAt: new Date() },
    });
    expect(await service.estimate(tenantKey, ids.scopeA, ['9001', '9002', '9003'])).toEqual({
      requests: 30,
      basedOnJobs: 1,
      retroPoint: false,
    });
    await expect(service.estimate(otherTenant, ids.scopeA, ['9001'])).rejects.toThrow('Resource not found');
  }, SLOW);
});

describe('Flow_Experiment records (real database)', () => {
  const audit = (action: string) =>
    prisma.auditLog.findMany({ where: { actor: tenantKey, action } });

  it('stores, assigns, audits and soft-deletes; another tenant sees nothing', async () => {
    const service = createExperimentService({ discoveryService: discovery as never });
    const created = await service.create(tenantKey, { connectionScopeId: ids.scopeA, name: 'Synthetic trial' });
    expect(created).toMatchObject({ status: 'draft', plannedIterationCount: 3, startedAt: null });

    await expect(
      service.create(otherTenant, { connectionScopeId: ids.scopeA, name: 'x' }),
    ).rejects.toThrow('Resource not found');

    const detail = await service.assignIterations(tenantKey, created.id, [
      { iterationId: '9002', period: 'baseline' },
      { iterationId: '9001', period: 'baseline' },
      { iterationId: '9003', period: 'experiment' },
    ]);
    expect(detail.iterations).toEqual([
      { iterationId: '9001', period: 'baseline', ordinal: 1 },
      { iterationId: '9002', period: 'baseline', ordinal: 2 },
      { iterationId: '9003', period: 'experiment', ordinal: 1 },
    ]);

    // A broken rule changes nothing.
    await expect(
      service.assignIterations(tenantKey, created.id, [{ iterationId: '9003', period: 'baseline' }]),
    ).rejects.toBeInstanceOf(ExperimentRuleError);
    expect((await service.get(tenantKey, created.id)).iterations).toHaveLength(3);

    const running = await service.setStatus(tenantKey, created.id, 'running');
    expect(running.startedAt).not.toBeNull();

    await expect(service.get(otherTenant, created.id)).rejects.toThrow('Resource not found');
    await expect(service.remove(otherTenant, created.id)).rejects.toThrow('Resource not found');
    expect(await service.list(otherTenant)).toEqual([]);

    await service.remove(tenantKey, created.id);
    const row = await prisma.flowExperiment.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.isDeleted).toBe(true);
    await expect(service.get(tenantKey, created.id)).rejects.toThrow('Resource not found');

    expect(await audit('DIAG_EXPERIMENT_CREATED')).toHaveLength(1);
    expect(await audit('DIAG_EXPERIMENT_ITERATIONS_ASSIGNED')).toHaveLength(1);
    expect(await audit('DIAG_EXPERIMENT_UPDATED')).toHaveLength(1);
    expect(await audit('DIAG_EXPERIMENT_DELETED')).toHaveLength(1);
    // Facilitator text never reaches the audit log.
    const all = await prisma.auditLog.findMany({ where: { actor: tenantKey } });
    expect(JSON.stringify(all)).not.toContain('Synthetic trial');
  }, SLOW);
});
