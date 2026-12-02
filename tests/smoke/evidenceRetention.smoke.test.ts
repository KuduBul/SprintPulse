import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/db/client';
import { createEvidenceRetentionService } from '@/lib/services/evidenceRetentionService';
import { RULE_SET_VERSION } from '@/lib/diagnostics/core/ruleSet';

/**
 * REAL-DATABASE smoke test for evidence retention (jira-evidence-engine task
 * 25.7; R30.7, R30.9, R27.5; flow-experiment-support task 24.3).
 *
 *  - Class isolation: a failure injected into one class rolls back only that
 *    class, the others complete, and the next run retries it.
 *  - Trigger bypass applies only inside the retention transaction: a direct
 *    delete of a published snapshot still raises SNAPSHOT_FROZEN afterwards.
 *  - Snapshots are unchanged after a raw payload purge.
 *  - Experiment, iteration and backfill rows past the window, or owned by a
 *    removed Connection_Scope, are deleted (iterations first).
 *
 * Synthetic data only. The run start is fixed in 2001, so the cutoffs sit in
 * 2000 and 2001 and no real row in the dev database can be eligible; every
 * synthetic row carries dates before those cutoffs, or after them for the rows
 * that must be kept. Never runs against production (the smoke config refuses
 * the production host). Everything created here is removed in afterAll.
 */

const tenantKey = randomUUID();
const SLOW = 180_000;
const RUN_1 = new Date('2001-06-15T02:00:00.000Z'); // failure injected into SNAPSHOTS
const RUN_2 = new Date('2001-06-16T02:00:00.000Z'); // clean retry
const RUN_3 = new Date('2001-06-17T02:00:00.000Z'); // flow experiments
const RUN_STARTS = [RUN_1, RUN_2, RUN_3].map((d) => d.toISOString());

const ids = {
  team: '',
  connection: '',
  liveScope: '',
  removedScope: '',
  recentScope: '',
  doneJob: '',
  openJob: '',
  oldSnapshot: '',
  midSnapshot: '',
  rawOldDone: '',
  rawOldOpen: '',
  rawFresh: '',
};

const snapshotData = (published: Date, connectionScopeId: string) => ({
  tenantKey,
  connectionScopeId,
  jobId: randomUUID(),
  iterationId: '9001',
  iteration: {},
  idempotencyHash: `smoke-${randomUUID()}`,
  revision: 1,
  status: 'published',
  frozen: true,
  asOf: published,
  asOfMode: 'completion',
  connectorVersion: '1',
  configVersion: 1,
  config: {},
  schemaVersion: '1',
  ruleSet: { version: RULE_SET_VERSION },
  thresholds: [],
  completeness: {},
  qualityState: 'ok',
  capabilityReport: {},
  continuityFlags: [],
  continuityDetail: {},
  measures: {},
  createdAt: published,
  publishedAt: published,
});

async function addChildren(snapshotId: string): Promise<void> {
  const base = { snapshotId, tenantKey };
  await prisma.snapshotWorkItem.create({ data: { ...base, sourceId: '1', data: {}, results: {} } });
  await prisma.snapshotFlowEvent.create({ data: { ...base, eventId: 'e1', workItemSourceId: '1', seq: 1, data: {} } });
  await prisma.snapshotMeasure.create({ data: { ...base, measureKey: 'completion_count', data: {} } });
  await prisma.snapshotObservation.create({ data: { ...base, ordinal: 1, data: {} } });
  await prisma.snapshotQualityIssue.create({ data: { ...base, code: 'SYNTHETIC', severity: 'warning', data: {} } });
  await prisma.configurationSnapshot.create({ data: { ...base, board: {}, statuses: [], configVersion: 1 } });
  await prisma.snapshotAnnotation.create({ data: { ...base, authorId: tenantKey, text: 'synthetic note' } });
}

async function addPayload(jobId: string, key: string, fetchedAt: Date): Promise<string> {
  const ledger = await prisma.pageLedgerEntry.create({
    data: {
      tenantKey,
      jobId,
      phase: 'SEARCH',
      sequenceKey: key,
      pageIndex: 0,
      endpoint: 'search_jql',
      status: 'completed',
      fetchedAt,
    },
  });
  const payload = await prisma.rawPayload.create({
    data: { tenantKey, ledgerId: ledger.id, body: { synthetic: true }, fetchedAt },
  });
  return payload.id;
}

async function seed(): Promise<void> {
  const team = await prisma.team.create({
    data: { name: 'SMOKE retention', pin: String(Math.floor(100000 + Math.random() * 899999)), userId: tenantKey },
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
  const live = await prisma.connectionScope.create({
    data: { tenantKey, connectionId: connection.id, scopeId: 'RET-LIVE', scopeName: 'Live', teamId: team.id },
  });
  ids.liveScope = live.id;
  const removed = await prisma.connectionScope.create({
    data: {
      tenantKey,
      connectionId: connection.id,
      scopeId: 'RET-REMOVED',
      scopeName: 'Removed',
      teamId: team.id,
      isDeleted: true,
    },
  });
  ids.removedScope = removed.id;
  // Unlinked well over 30 days before RUN_3 (2001-06-17): past the grace period.
  await prisma.$executeRaw`UPDATE "ConnectionScope" SET "updatedAt" = ${new Date('2001-04-01T00:00:00Z')} WHERE "id" = ${removed.id}`;
  const recent = await prisma.connectionScope.create({
    data: {
      tenantKey,
      connectionId: connection.id,
      scopeId: 'RET-RECENT',
      scopeName: 'Recently unlinked',
      teamId: team.id,
      isDeleted: true,
    },
  });
  ids.recentScope = recent.id;
  // Unlinked 7 days before RUN_3: still inside the grace period, so it can be undone.
  await prisma.$executeRaw`UPDATE "ConnectionScope" SET "updatedAt" = ${new Date('2001-06-10T00:00:00Z')} WHERE "id" = ${recent.id}`;

  const jobBase = {
    tenantKey,
    connectionId: connection.id,
    connectionScopeId: live.id,
    iterationId: '9001',
    asOf: new Date('2000-12-31T00:00:00Z'),
    asOfMode: 'completion',
    configVersion: 1,
    ruleSetVersion: RULE_SET_VERSION,
  };
  const done = await prisma.extractionJob.create({
    data: { ...jobBase, idempotencyHash: `smoke-${randomUUID()}`, state: 'completed' },
  });
  const open = await prisma.extractionJob.create({
    data: { ...jobBase, idempotencyHash: `smoke-${randomUUID()}`, state: 'running' },
  });
  ids.doneJob = done.id;
  ids.openJob = open.id;
  ids.rawOldDone = await addPayload(done.id, 'old', new Date('2001-03-01T00:00:00Z')); // 106 days old
  ids.rawFresh = await addPayload(done.id, 'fresh', new Date('2001-06-01T00:00:00Z')); // 14 days old
  ids.rawOldOpen = await addPayload(open.id, 'old-open', new Date('2001-03-01T00:00:00Z'));

  // Same order as publication: stage with children, then freeze (the triggers reject children afterwards).
  const stage = async (published: Date): Promise<string> => {
    const staged = await prisma.evidenceSnapshot.create({
      data: { ...snapshotData(published, live.id), status: 'staged', frozen: false, publishedAt: null },
    });
    await addChildren(staged.id);
    await prisma.evidenceSnapshot.update({
      where: { id: staged.id },
      data: { status: 'published', frozen: true, publishedAt: published },
    });
    return staged.id;
  };
  ids.oldSnapshot = await stage(new Date('2000-01-01T00:00:00Z'));
  ids.midSnapshot = await stage(new Date('2000-09-01T00:00:00Z'));

  // Operational logs and OAuth state: one eligible and one kept of each.
  await prisma.diagnosticsOpLog.createMany({
    data: [
      { tenantKey, level: 'info', event: 'SMOKE_OLD', createdAt: new Date('2001-01-01T00:00:00Z') },
      { tenantKey, level: 'info', event: 'SMOKE_FRESH', createdAt: new Date('2001-06-10T00:00:00Z') },
    ],
  });
  await prisma.oAuthState.createMany({
    data: [
      { tenantKey, userId: tenantKey, stateHash: `smoke-${randomUUID()}`, nonceHash: 'n', expiresAt: new Date('2001-06-01T00:00:00Z') },
      { tenantKey, userId: tenantKey, stateHash: `smoke-${randomUUID()}`, nonceHash: 'n', expiresAt: new Date('2001-06-30T00:00:00Z') },
    ],
  });
}

async function cleanup(): Promise<void> {
  const mine = { tenantKey };
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('sprintpulse.diag_purge', 'on', true)`;
      await tx.snapshotWorkItem.deleteMany({ where: mine });
      await tx.snapshotFlowEvent.deleteMany({ where: mine });
      await tx.snapshotMeasure.deleteMany({ where: mine });
      await tx.snapshotObservation.deleteMany({ where: mine });
      await tx.snapshotQualityIssue.deleteMany({ where: mine });
      await tx.configurationSnapshot.deleteMany({ where: mine });
      await tx.snapshotAnnotation.deleteMany({ where: mine });
      await tx.evidenceSnapshot.deleteMany({ where: mine });
      await tx.rawPayload.deleteMany({ where: mine });
      await tx.pageLedgerEntry.deleteMany({ where: mine });
      await tx.extractionJob.deleteMany({ where: mine });
      await tx.flowExperimentIteration.deleteMany({ where: mine });
      await tx.flowExperiment.deleteMany({ where: mine });
      await tx.backfillRun.deleteMany({ where: mine });
      await tx.diagnosticsOpLog.deleteMany({ where: mine });
      await tx.oAuthState.deleteMany({ where: mine });
      await tx.connectionScope.deleteMany({ where: mine });
      await tx.diagnosticsConnection.deleteMany({ where: mine });
      await tx.team.deleteMany({ where: { userId: tenantKey } });
      await tx.auditLog.deleteMany({
        where: { action: 'DIAG_RETENTION_RUN', OR: RUN_STARTS.map((s) => ({ metadata: { path: ['runStartedAt'], equals: s } })) },
      });
    },
    { timeout: 60_000, maxWait: 20_000 },
  );
}

async function snapshotFingerprint(snapshotId: string): Promise<string> {
  const [snap, workItems, events, measures, observations, issues, config, notes] = await Promise.all([
    prisma.evidenceSnapshot.findUnique({ where: { id: snapshotId } }),
    prisma.snapshotWorkItem.findMany({ where: { snapshotId }, orderBy: { sourceId: 'asc' } }),
    prisma.snapshotFlowEvent.findMany({ where: { snapshotId }, orderBy: { eventId: 'asc' } }),
    prisma.snapshotMeasure.findMany({ where: { snapshotId }, orderBy: { measureKey: 'asc' } }),
    prisma.snapshotObservation.findMany({ where: { snapshotId }, orderBy: { ordinal: 'asc' } }),
    prisma.snapshotQualityIssue.findMany({ where: { snapshotId } }),
    prisma.configurationSnapshot.findMany({ where: { snapshotId } }),
    prisma.snapshotAnnotation.findMany({ where: { snapshotId } }),
  ]);
  return JSON.stringify({ snap, workItems, events, measures, observations, issues, config, notes });
}

const childCount = async (snapshotId: string): Promise<number> =>
  (await prisma.snapshotWorkItem.count({ where: { snapshotId } })) +
  (await prisma.snapshotFlowEvent.count({ where: { snapshotId } })) +
  (await prisma.snapshotMeasure.count({ where: { snapshotId } })) +
  (await prisma.snapshotObservation.count({ where: { snapshotId } })) +
  (await prisma.snapshotQualityIssue.count({ where: { snapshotId } })) +
  (await prisma.configurationSnapshot.count({ where: { snapshotId } })) +
  (await prisma.snapshotAnnotation.count({ where: { snapshotId } }));

const service = (afterClassDeletes?: Parameters<typeof createEvidenceRetentionService>[0] extends infer D
  ? D extends { afterClassDeletes?: infer F }
    ? F
    : never
  : never) =>
  createEvidenceRetentionService({
    getRawRetentionConfig: () => '60',
    includeFlowExperiments: () => false,
    afterClassDeletes,
  });

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  await cleanup();
  await seed();
}, SLOW);
afterAll(async () => {
  await cleanup();
}, SLOW);

describe('evidence retention (real database)', () => {
  it('rejects a direct delete of a published snapshot (the guard the bypass must not weaken)', async () => {
    await expect(prisma.evidenceSnapshot.delete({ where: { id: ids.midSnapshot } })).rejects.toThrow(/SNAPSHOT_FROZEN/);
    await expect(prisma.snapshotWorkItem.deleteMany({ where: { snapshotId: ids.midSnapshot } })).rejects.toThrow(
      /SNAPSHOT_FROZEN/,
    );
  }, SLOW);

  it('isolates classes: an injected SNAPSHOTS failure rolls back only snapshots; the next run retries them', async () => {
    const midBefore = await snapshotFingerprint(ids.midSnapshot);

    const first = await service(async (cls) => {
      if (cls === 'SNAPSHOTS') throw new Error('injected failure');
    }).purge(RUN_1);

    expect(first.failedClasses).toEqual(['SNAPSHOTS']);
    expect(first.counts.SNAPSHOTS).toBe(0);
    expect(first.counts.SNAPSHOT_CHILDREN).toBe(0);
    // The failed class is whole: the eligible snapshot and every child are still there.
    expect(await prisma.evidenceSnapshot.count({ where: { id: ids.oldSnapshot } })).toBe(1);
    expect(await childCount(ids.oldSnapshot)).toBe(7);

    // The other classes completed: eligible raw payload and logs gone, kept rows kept.
    expect(first.counts.RAW_PAYLOADS).toBe(1);
    expect(await prisma.rawPayload.count({ where: { id: ids.rawOldDone } })).toBe(0);
    expect(await prisma.rawPayload.count({ where: { id: ids.rawFresh } })).toBe(1);
    // R11.10: a payload of a job that is still open is never purged.
    expect(await prisma.rawPayload.count({ where: { id: ids.rawOldOpen } })).toBe(1);
    expect(first.counts.OP_LOGS).toBe(1);
    expect(first.counts.OAUTH_STATES).toBe(1);
    expect(await prisma.diagnosticsOpLog.findMany({ where: { tenantKey }, select: { event: true } })).toEqual([
      { event: 'SMOKE_FRESH' },
    ]);
    expect(await prisma.oAuthState.count({ where: { tenantKey } })).toBe(1);

    // R30.7: the snapshot that is kept is byte-for-byte unchanged after the payload purge.
    expect(await snapshotFingerprint(ids.midSnapshot)).toBe(midBefore);

    // One audit row for the run: counts and the failed class, no free text.
    const audit = await prisma.auditLog.findMany({
      where: { action: 'DIAG_RETENTION_RUN', metadata: { path: ['runStartedAt'], equals: RUN_1.toISOString() } },
    });
    expect(audit).toHaveLength(1);
    const metadata = audit[0]?.metadata as Record<string, unknown>;
    expect(metadata.failedClasses).toEqual(['SNAPSHOTS']);
    expect(Object.keys(metadata).sort()).toEqual(['counts', 'failedClasses', 'runStartedAt']);

    // Retry on the next run: the snapshot and its seven child rows are purged together.
    const second = await service().purge(RUN_2);
    expect(second.failedClasses).toEqual([]);
    expect(second.counts.SNAPSHOTS).toBe(1);
    expect(second.counts.SNAPSHOT_CHILDREN).toBe(7);
    expect(await prisma.evidenceSnapshot.count({ where: { id: ids.oldSnapshot } })).toBe(0);
    expect(await childCount(ids.oldSnapshot)).toBe(0);

    // 13 calendar months: the snapshot published in September 2000 is still kept.
    expect(await snapshotFingerprint(ids.midSnapshot)).toBe(midBefore);
  }, SLOW);

  it('leaves the bypass off after the retention transaction ends', async () => {
    const [{ value }] = await prisma.$queryRaw<Array<{ value: string | null }>>`
      SELECT current_setting('sprintpulse.diag_purge', true) AS value`;
    expect(value ?? '').not.toBe('on');
    await expect(prisma.evidenceSnapshot.delete({ where: { id: ids.midSnapshot } })).rejects.toThrow(/SNAPSHOT_FROZEN/);
    expect(await prisma.evidenceSnapshot.count({ where: { id: ids.midSnapshot } })).toBe(1);
  }, SLOW);

  it('purges experiments, iterations and backfill runs past the window or on a removed scope, iterations first', async (ctx) => {
    // Rows of other removed scopes in the dev database would also be deleted by this run; do not touch them.
    const foreign = await prisma.connectionScope.findMany({
      where: { isDeleted: true, NOT: { tenantKey } },
      select: { id: true },
    });
    const foreignIds = foreign.map((s) => s.id);
    if (
      foreignIds.length > 0 &&
      ((await prisma.flowExperiment.count({ where: { connectionScopeId: { in: foreignIds } } })) > 0 ||
        (await prisma.backfillRun.count({ where: { connectionScopeId: { in: foreignIds } } })) > 0)
    ) {
      ctx.skip();
      return;
    }

    const exp = (name: string, connectionScopeId: string, createdAt: Date) =>
      prisma.flowExperiment.create({ data: { tenantKey, connectionScopeId, name, createdAt } });
    const old = await exp('SMOKE old', ids.liveScope, new Date('2000-01-01T00:00:00Z'));
    const onRemoved = await exp('SMOKE removed', ids.removedScope, new Date('2001-06-01T00:00:00Z'));
    const kept = await exp('SMOKE kept', ids.liveScope, new Date('2000-09-01T00:00:00Z'));
    const inGrace = await exp('SMOKE recently unlinked', ids.recentScope, new Date('2001-06-01T00:00:00Z'));
    for (const [experimentId, iterationId] of [
      [old.id, '1'],
      [old.id, '2'],
      [onRemoved.id, '3'],
      [kept.id, '4'],
      [inGrace.id, '5'],
    ] as const) {
      await prisma.flowExperimentIteration.create({
        data: { tenantKey, experimentId, iterationId, period: 'baseline', ordinal: 1 },
      });
    }
    const run = (connectionScopeId: string, createdAt: Date) =>
      prisma.backfillRun.create({
        data: { tenantKey, connectionScopeId, status: 'completed', iterationIds: ['1'], results: [], createdAt },
      });
    await run(ids.liveScope, new Date('2000-01-01T00:00:00Z'));
    await run(ids.removedScope, new Date('2001-06-01T00:00:00Z'));
    const keptRun = await run(ids.liveScope, new Date('2000-09-01T00:00:00Z'));

    const result = await createEvidenceRetentionService({
      getRawRetentionConfig: () => '60',
      includeFlowExperiments: () => true,
    }).purge(RUN_3);

    expect(result.failedClasses).toEqual([]);
    expect(result.counts.FLOW_ITERATIONS).toBe(3);
    expect(result.counts.FLOW_EXPERIMENTS).toBe(2);
    expect(result.counts.BACKFILL_RUNS).toBe(2);
    expect((await prisma.flowExperiment.findMany({ where: { tenantKey } })).map((e) => e.id).sort()).toEqual(
      [kept.id, inGrace.id].sort(),
    );
    expect(
      (await prisma.flowExperimentIteration.findMany({ where: { tenantKey } })).map((i) => i.experimentId).sort(),
    ).toEqual([kept.id, inGrace.id].sort());
    expect((await prisma.backfillRun.findMany({ where: { tenantKey } })).map((r) => r.id)).toEqual([keptRun.id]);
  }, SLOW);
});
