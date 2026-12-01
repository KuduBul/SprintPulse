import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/db/client';
import { createSnapshotService } from '@/lib/services/snapshotService';
import { RULE_SET_VERSION } from '@/lib/diagnostics/core/ruleSet';
import { withDefaults } from '@/lib/validators/diagnostics';

/**
 * REAL-DATABASE smoke test for restage (flow-experiment-support task 7.6, R13.5).
 *
 * Seeds one synthetic extraction (stored Raw_Payloads only, no connector), then:
 *   - stages and publishes it under Measure_Set_Version 2;
 *   - restages it: a new job reads the ORIGINAL job's payloads, a new revision
 *     is published, the first published row is untouched, and no source request
 *     is made (global fetch is never called, no ledger rows are created);
 *   - restages twice while the first job is open: one open job (idempotent);
 *   - restages under a changed definition: the Definition_Hash differs.
 *
 * Synthetic data only. Never runs against production (the smoke config refuses
 * the production host). Every row is removed in afterAll, using the retention
 * purge switch the immutability triggers honour inside one transaction.
 */

// Audit metadata only accepts UUID-shaped tenant keys.
const tenantKey = randomUUID();
/** Rows left by an interrupted earlier run used this prefix; removed too. */
const LEGACY_PREFIX = 'smoke-restage-';
const svc = createSnapshotService();
const fetchSpy = vi.spyOn(globalThis, 'fetch');

const ids = { team: '', connection: '', scope: '', job: '', restageHash: '' };
/** The dev database is remote; each restage makes many round trips. */
const SLOW = 180_000;
const SECRET_STRINGS = ['secret-label', 'secret-component', 'secret-priority', 'synthetic-account-1'];

const statuses = {
  's-todo': { name: 'To Do' },
  's-active': { name: 'In Progress' },
  's-done': { name: 'Done' },
};
const baseConfig = {
  schema: 1 as const,
  scopeId: 'SCOPE-1',
  iterationFieldId: 'customfield_10020',
  statuses,
  sets: { not_started: ['s-todo'], active: ['s-active'], terminal: ['s-done'] },
  timezone: 'UTC',
};

const iteration = {
  // Numeric, like source Iteration IDs; audit metadata accepts only safe IDs.
  id: '9001',
  name: 'Iteration 1',
  state: 'closed' as const,
  startTime: '2024-03-04T08:00:00.000Z',
  endTime: '2024-03-08T16:00:00.000Z',
  completionTime: '2024-03-08T16:00:00.000Z',
  scopeId: 'SCOPE-1',
};

async function seed(): Promise<void> {
  const team = await prisma.team.create({
    data: { name: 'SMOKE restage', pin: String(Math.floor(100000 + Math.random() * 899999)), userId: tenantKey },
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
  const scope = await prisma.connectionScope.create({
    data: { tenantKey, connectionId: connection.id, scopeId: 'SCOPE-1', scopeName: 'Scope', teamId: team.id },
  });
  ids.scope = scope.id;
  await prisma.teamConfigurationVersion.create({
    data: { tenantKey, connectionScopeId: scope.id, version: 1, config: withDefaults(baseConfig) as never, createdBy: tenantKey },
  });

  const job = await prisma.extractionJob.create({
    data: {
      tenantKey,
      connectionId: connection.id,
      connectionScopeId: scope.id,
      iterationId: iteration.id,
      asOf: new Date(iteration.completionTime),
      asOfMode: 'completion',
      configVersion: 1,
      ruleSetVersion: RULE_SET_VERSION,
      idempotencyHash: `smoke-${randomUUID()}`,
      state: 'running',
      phase: 'NORMALIZE',
      requestedFields: [],
      phaseCursor: {
        scopeId: 'SCOPE-1',
        fields: { iterationFieldId: 'customfield_10020', blockingFieldId: null, blockerCategoryFieldId: null },
        boardConfig: null,
        capabilityReport: { entries: [] },
        iteration,
        earlierIterationIds: [],
      } as never,
    },
  });
  ids.job = job.id;

  const issues = {
    issues: [
      {
        id: '10001',
        key: 'TST-1',
        fields: {
          issuetype: { name: 'Task' },
          summary: 'Synthetic item',
          status: { id: 's-done' },
          created: '2024-03-04T09:00:00.000Z',
          updated: '2024-03-06T10:00:00.000Z',
          resolutiondate: '2024-03-06T10:00:00.000Z',
          assignee: { accountId: 'synthetic-account-1' },
          project: { id: 'SCOPE-1' },
          customfield_10020: [{ id: 9001 }],
          labels: ['secret-label'],
          components: [{ name: 'secret-component' }],
          priority: { name: 'secret-priority' },
          issuelinks: [],
        },
      },
    ],
  };
  const changelog = {
    issueChangeLogs: [
      {
        issueId: '10001',
        changeHistories: [
          {
            id: '9001',
            created: '2024-03-05T10:00:00.000Z',
            author: { accountId: 'synthetic-account-1' },
            items: [{ fieldId: 'status', field: 'status', from: 's-todo', to: 's-active' }],
          },
          {
            id: '9002',
            created: '2024-03-06T10:00:00.000Z',
            author: { accountId: 'synthetic-account-1' },
            items: [{ fieldId: 'status', field: 'status', from: 's-active', to: 's-done' }],
          },
        ],
      },
    ],
  };
  await prisma.pageLedgerEntry.create({
    data: {
      tenantKey,
      jobId: job.id,
      phase: 'SEARCH',
      sequenceKey: 'search',
      pageIndex: 0,
      endpoint: 'search_jql',
      status: 'completed',
      itemCount: 1,
      payload: { create: { tenantKey, body: issues as never, fetchedAt: new Date() } },
    },
  });
  await prisma.pageLedgerEntry.create({
    data: {
      tenantKey,
      jobId: job.id,
      phase: 'HISTORY',
      sequenceKey: 'history:0',
      pageIndex: 0,
      endpoint: 'changelog_bulk',
      status: 'completed',
      itemSet: ['10001'],
      payload: { create: { tenantKey, body: changelog as never, fetchedAt: new Date() } },
    },
  });
}

async function cleanup(): Promise<void> {
  const tenant = { OR: [{ tenantKey }, { tenantKey: { startsWith: LEGACY_PREFIX } }] };
  const jobs = await prisma.extractionJob.findMany({ where: tenant, select: { id: true } });
  const jobIds = jobs.map((j) => j.id);
  const snapshots = await prisma.evidenceSnapshot.findMany({ where: tenant, select: { id: true } });
  const snapshotIds = snapshots.map((s) => s.id);
  await prisma.$transaction(
    async (tx) => {
      // The immutability triggers honour this switch (retention purge path).
      await tx.$executeRaw`SELECT set_config('sprintpulse.diag_purge', 'on', true)`;
      const bySnapshot = { where: { snapshotId: { in: snapshotIds } } };
      await tx.snapshotAnnotation.deleteMany(bySnapshot);
      await tx.snapshotWorkItem.deleteMany(bySnapshot);
      await tx.snapshotFlowEvent.deleteMany(bySnapshot);
      await tx.snapshotMeasure.deleteMany(bySnapshot);
      await tx.snapshotObservation.deleteMany(bySnapshot);
      await tx.snapshotQualityIssue.deleteMany(bySnapshot);
      await tx.configurationSnapshot.deleteMany(bySnapshot);
      await tx.evidenceSnapshot.deleteMany({ where: { id: { in: snapshotIds } } });
      await tx.rawPayload.deleteMany({ where: tenant });
      await tx.pageLedgerEntry.deleteMany({ where: tenant });
      await tx.extractionJobRequestCount.deleteMany({ where: { jobId: { in: jobIds } } });
      await tx.extractionJob.deleteMany({ where: tenant });
      await tx.teamConfigurationVersion.deleteMany({ where: tenant });
      await tx.connectionScope.deleteMany({ where: tenant });
      await tx.diagnosticsConnection.deleteMany({ where: tenant });
      await tx.team.deleteMany({ where: { OR: [{ userId: tenantKey }, { userId: { startsWith: LEGACY_PREFIX } }] } });
      await tx.auditLog.deleteMany({ where: { OR: [{ actor: tenantKey }, { actor: { startsWith: LEGACY_PREFIX } }] } });
    },
    { timeout: 60_000, maxWait: 20_000 },
  );
}

async function stageAndPublish(jobId: string): Promise<string> {
  await svc.buildAndStage(jobId);
  return svc.publish(jobId);
}

async function snapshotRow(id: string) {
  return prisma.evidenceSnapshot.findUniqueOrThrow({ where: { id } });
}

describe('restage (real database)', () => {
  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
    await cleanup();
    await seed();
  }, SLOW);
  afterAll(async () => {
    fetchSpy.mockRestore();
    await cleanup();
  }, SLOW);

  it('publishes Version 2 fields and never persists raw labels, components, priority or people', async () => {
    const snapshotId = await stageAndPublish(ids.job);
    const row = await snapshotRow(snapshotId);
    expect(row.measureSetVersion).toBe(2);
    expect(row.definitionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.blockingSignal).toBe('absent');
    expect(row.closeLagHours).toBe(0);
    expect(row.populationInfo).toMatchObject({ size: 1, excludedByType: 0, excludedAsClone: 0 });

    const children = await prisma.snapshotWorkItem.findMany({ where: { snapshotId } });
    const flowEvents = await prisma.snapshotFlowEvent.findMany({ where: { snapshotId } });
    const persisted = JSON.stringify({ children, flowEvents, measures: row.measures });
    for (const secret of SECRET_STRINGS) expect(persisted).not.toContain(secret);
  }, SLOW);

  it('creates a new revision, leaves the published row untouched and makes no source request', async () => {
    const first = (await prisma.evidenceSnapshot.findFirstOrThrow({ where: { tenantKey, status: 'published' } }));
    const firstMeasures = JSON.stringify(first.measures);
    const ledgerBefore = await prisma.pageLedgerEntry.count({ where: { tenantKey } });
    fetchSpy.mockClear();

    const { jobId } = await svc.restage(tenantKey, first.id);
    const job = await prisma.extractionJob.findUniqueOrThrow({ where: { id: jobId } });
    expect(job).toMatchObject({ kind: 'restage', sourceJobId: ids.job, phase: 'NORMALIZE', state: 'queued' });

    // Idempotent while the first restage job is open: one open job.
    const again = await svc.restage(tenantKey, first.id);
    expect(again.jobId).toBe(jobId);

    const secondId = await stageAndPublish(jobId);
    const second = await snapshotRow(secondId);
    expect(second.id).not.toBe(first.id);
    expect(second.idempotencyHash).toBe(job.idempotencyHash);
    ids.restageHash = job.idempotencyHash;

    // The published row is byte-identical after the restage.
    const firstAfter = await snapshotRow(first.id);
    expect(firstAfter.status).toBe('published');
    expect(firstAfter.revision).toBe(first.revision);
    expect(firstAfter.publishedAt?.getTime()).toBe(first.publishedAt?.getTime());
    expect(JSON.stringify(firstAfter.measures)).toBe(firstMeasures);

    // Same definitions: the values reproduce exactly.
    expect(JSON.stringify(second.measures)).toBe(firstMeasures);
    expect(second.definitionHash).toBe(first.definitionHash);

    // No source request: no fetch, and no ledger rows were created for the restage job.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await prisma.pageLedgerEntry.count({ where: { tenantKey } })).toBe(ledgerBefore);
    expect(await prisma.pageLedgerEntry.count({ where: { jobId } })).toBe(0);
  }, SLOW);

  it('assigns the next revision on a second restage with unchanged definitions', async () => {
    const latest = await prisma.evidenceSnapshot.findFirstOrThrow({
      where: { tenantKey, status: 'published', idempotencyHash: ids.restageHash },
      orderBy: { revision: 'desc' },
    });
    const { jobId } = await svc.restage(tenantKey, latest.id);
    const id = await stageAndPublish(jobId);
    const next = await snapshotRow(id);
    expect(next.revision).toBe((latest.revision ?? 0) + 1);
    expect(next.idempotencyHash).toBe(latest.idempotencyHash);
  }, SLOW);

  it('gives a different Definition_Hash after a definition change', async () => {
    const before = await prisma.evidenceSnapshot.findFirstOrThrow({
      where: { tenantKey, status: 'published' },
      orderBy: { revision: 'desc' },
    });
    await prisma.teamConfigurationVersion.create({
      data: {
        tenantKey,
        connectionScopeId: ids.scope,
        version: 2,
        config: withDefaults({ ...baseConfig, backlogStatusIds: ['s-todo'] }) as never,
        createdBy: tenantKey,
      },
    });
    const { jobId } = await svc.restage(tenantKey, before.id);
    const id = await stageAndPublish(jobId);
    const after = await snapshotRow(id);
    expect(after.definitionHash).not.toBe(before.definitionHash);
    expect(after.configVersion).toBe(2);
    expect(after.idempotencyHash).not.toBe(before.idempotencyHash);
  }, SLOW);

  it('refuses with a re-pull message when the stored payloads were purged', async () => {
    const latest = await prisma.evidenceSnapshot.findFirstOrThrow({ where: { tenantKey, status: 'published' } });
    await prisma.rawPayload.deleteMany({ where: { tenantKey } });
    await expect(svc.restage(tenantKey, latest.id)).rejects.toMatchObject({
      code: 'RESTAGE_UNAVAILABLE',
      reason: 'PAYLOADS_PURGED',
    });
  }, SLOW);

  it('treats another tenant as not found', async () => {
    const latest = await prisma.evidenceSnapshot.findFirstOrThrow({ where: { tenantKey, status: 'published' } });
    await expect(svc.restage(`other-${randomUUID()}`, latest.id)).rejects.toThrow();
  }, SLOW);
});
