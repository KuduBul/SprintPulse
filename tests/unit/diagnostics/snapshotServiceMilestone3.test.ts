/**
 * Service tests for list / itemDetail / annotate (tasks 21.3, 21.5, 21.6).
 * Synthetic data only; no database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';

const h = vi.hoisted(() => {
  const db = {
    connectionScope: { findFirst: vi.fn() },
    evidenceSnapshot: { findFirst: vi.fn(), findMany: vi.fn() },
    snapshotWorkItem: { findFirst: vi.fn() },
    snapshotFlowEvent: { findMany: vi.fn() },
    snapshotAnnotation: { create: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
  };
  return { db };
});
vi.mock('@/lib/db/client', () => ({ prisma: h.db }));

import { createSnapshotService, AnnotationsUnavailableError } from '@/lib/services/snapshotService';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';

const SNAP = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const USER = '8e3f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a44';
const SECRET_TEXT = 'Synthetic private note about the team';
const audit = { log: vi.fn() };
const service = createSnapshotService({ auditLogger: audit as never });

function snapshotRow(over: Record<string, unknown>) {
  return {
    id: 'snap',
    iterationId: 'it',
    iterationStart: new Date('2026-01-01T00:00:00Z'),
    iteration: { name: 'Iteration' },
    revision: 1,
    asOf: new Date('2026-01-10T00:00:00Z'),
    qualityState: 'complete',
    continuityFlags: [],
    publishedAt: new Date('2026-01-11T00:00:00Z'),
    ...over,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  h.db.$transaction.mockImplementation(async (fn: (tx: typeof h.db) => unknown) => fn(h.db));
});

describe('list with retro-point Snapshots', () => {
  it('prefers the retro-point Snapshot and reports mode, timezone and planned end', async () => {
    h.db.connectionScope.findFirst.mockResolvedValue({ id: 'scope' });
    h.db.evidenceSnapshot.findMany.mockResolvedValue([
      snapshotRow({ id: 'a-retro', iterationId: 'a', revision: 1, asOfMode: 'retro_point', config: { timezone: 'Africa/Johannesburg' }, iteration: { name: 'Iter a', endTime: '2030-01-18T15:00:00Z' } }),
      snapshotRow({ id: 'a-done', iterationId: 'a', revision: 3, asOfMode: 'completion' }),
    ]);
    const out = await service.list('user', 'scope');
    expect(out.snapshots).toHaveLength(1);
    expect(out.snapshots[0]).toMatchObject({
      id: 'a-retro',
      asOfMode: 'retro_point',
      timezone: 'Africa/Johannesburg',
      iterationEnd: '2030-01-18T15:00:00Z',
    });
  });
});

describe('list', () => {
  it('keeps the latest revision per iteration and derives gaps from closed iterations', async () => {
    h.db.connectionScope.findFirst.mockResolvedValue({ id: 'scope' });
    h.db.evidenceSnapshot.findMany.mockResolvedValue([
      snapshotRow({ id: 'a1', iterationId: 'a', iterationStart: new Date('2026-01-01Z'), revision: 1 }),
      snapshotRow({ id: 'a2', iterationId: 'a', iterationStart: new Date('2026-01-01Z'), revision: 2 }),
      snapshotRow({ id: 'c1', iterationId: 'c', iterationStart: new Date('2026-03-01Z'), revision: 1 }),
    ]);
    const closed = ['a', 'b', 'c'].map((id, i) => ({
      id,
      name: `Iter ${id}`,
      state: 'closed' as const,
      startTime: new Date(Date.UTC(2026, i * 1 + 0, 1)).toISOString(),
      scopeId: 's',
    }));
    const result = await service.list('user-1', 'scope', closed);
    expect(result.snapshots.map((s) => s.id)).toEqual(['a2', 'c1']);
    expect(result.gapsAvailable).toBe(true);
    expect(result.snapshots[0]!.gapBefore).toBeNull();
    expect(result.snapshots[1]!.gapBefore).toEqual([{ id: 'b', name: 'Iter b' }]);
    // Tenant filter and published-only are part of the query.
    expect(h.db.evidenceSnapshot.findMany.mock.calls[0]![0].where).toMatchObject({
      tenantKey: 'user-1',
      status: 'published',
    });
  });

  it('reports gaps as unavailable when closed iterations are not supplied', async () => {
    h.db.connectionScope.findFirst.mockResolvedValue({ id: 'scope' });
    h.db.evidenceSnapshot.findMany.mockResolvedValue([snapshotRow({})]);
    const result = await service.list('user-1', 'scope', null);
    expect(result.gapsAvailable).toBe(false);
  });

  it('is a not-found for a foreign scope and reads no snapshots', async () => {
    h.db.connectionScope.findFirst.mockResolvedValue(null);
    await expect(service.list('user-2', 'scope', null)).rejects.toBeInstanceOf(NotFoundError);
    expect(h.db.evidenceSnapshot.findMany).not.toHaveBeenCalled();
  });
});

describe('itemDetail', () => {
  function seed() {
    h.db.evidenceSnapshot.findFirst.mockResolvedValue({
      id: SNAP,
      connectionScope: { connection: { siteUrl: 'https://example.atlassian.net' } },
    });
    h.db.snapshotWorkItem.findFirst.mockImplementation(async (args: { select: Record<string, boolean> }) =>
      args.select.assignee
        ? { assignee: { ref: 'ref-secret', displayName: 'Alex Example' } }
        : { sourceId: 'w1', data: { key: 'DEMO-1' }, results: {} },
    );
    h.db.snapshotFlowEvent.findMany.mockImplementation(async (args: { select: Record<string, boolean> }) =>
      args.select.actor
        ? [{ eventId: 'e1', actor: { ref: 'ref-secret', displayName: 'Sam Sample' } }]
        : [{ eventId: 'e1', seq: 0, data: { type: 'status_change' } }],
    );
  }

  it('returns no people and never selects the people columns without prepare', async () => {
    seed();
    const dto = await service.itemDetail('owner', SNAP, 'w1');
    expect(dto.people).toBeUndefined();
    expect(JSON.stringify(dto)).not.toMatch(/Alex Example|Sam Sample|ref-secret/);
    for (const call of [...h.db.snapshotWorkItem.findFirst.mock.calls, ...h.db.snapshotFlowEvent.findMany.mock.calls]) {
      expect(call[0].select).not.toHaveProperty('assignee');
      expect(call[0].select).not.toHaveProperty('actor');
    }
    expect(dto.sourceLink).toBe('https://example.atlassian.net/browse/DEMO-1');
  });

  it('returns display names only (no reference) for the owner with prepare', async () => {
    seed();
    const dto = await service.itemDetail('owner', SNAP, 'w1', { prepare: true });
    expect(dto.people).toEqual({
      assignee: { displayName: 'Alex Example' },
      actors: [{ eventId: 'e1', displayName: 'Sam Sample' }],
    });
    expect(JSON.stringify(dto)).not.toContain('ref-secret');
    expect(h.db.evidenceSnapshot.findFirst.mock.calls[0]![0].where.tenantKey).toBe('owner');
  });

  it('is a not-found for a non-owner and never reads the people columns', async () => {
    h.db.evidenceSnapshot.findFirst.mockResolvedValue(null);
    await expect(service.itemDetail('other', SNAP, 'w1', { prepare: true })).rejects.toBeInstanceOf(NotFoundError);
    expect(h.db.snapshotWorkItem.findFirst).not.toHaveBeenCalled();
    expect(h.db.snapshotFlowEvent.findMany).not.toHaveBeenCalled();
  });
});

describe('annotate', () => {
  it('stores the text but keeps it out of audit metadata', async () => {
    h.db.evidenceSnapshot.findFirst.mockResolvedValue({
      id: SNAP,
      connectionScopeId: '6c1f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a22',
      iterationId: '123',
    });
    h.db.snapshotAnnotation.create.mockResolvedValue({
      id: '7d2f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a33',
      snapshotId: SNAP,
      text: SECRET_TEXT,
      createdAt: new Date('2026-02-01T00:00:00Z'),
    });
    const dto = await service.annotate(USER, SNAP, SECRET_TEXT);
    expect(dto.text).toBe(SECRET_TEXT);
    expect(audit.log).toHaveBeenCalledTimes(1);
    const [entry, tx] = audit.log.mock.calls[0]!;
    expect(entry.action).toBe('DIAG_ANNOTATION_CREATED');
    expect(JSON.stringify(entry)).not.toContain(SECRET_TEXT);
    expect(tx).toBe(h.db);
    // The Snapshot row itself is never updated.
    expect(h.db.evidenceSnapshot).not.toHaveProperty('update');
  });

  it('is a not-found for a foreign snapshot with no write and no audit', async () => {
    h.db.evidenceSnapshot.findFirst.mockResolvedValue(null);
    await expect(service.annotate('other', SNAP, 'x')).rejects.toBeInstanceOf(NotFoundError);
    expect(h.db.snapshotAnnotation.create).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('fails gracefully when the annotation table does not exist yet', async () => {
    h.db.evidenceSnapshot.findFirst.mockResolvedValue({ id: SNAP, connectionScopeId: 's', iterationId: '1' });
    h.db.snapshotAnnotation.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('missing', { code: 'P2021', clientVersion: 'test' }),
    );
    await expect(service.annotate('user-1', SNAP, 'x')).rejects.toBeInstanceOf(AnnotationsUnavailableError);
    expect(audit.log).not.toHaveBeenCalled();
  });
});
