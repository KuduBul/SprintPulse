/**
 * Audit coverage for `backfillService` mutations (flow-experiment-support task
 * 24.3; R21.2, R16): starting and cancelling a Backfill_Run each write their
 * audit row through the SAME transaction client, and a failing audit insert
 * leaves the run unchanged. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: { runs: [] as Record<string, unknown>[], counter: 0 },
  txClients: [] as unknown[],
}));

function makeStore() {
  const store = {
    backfillRun: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const row = h.state.runs.find((r) =>
          Object.entries(where).every(([k, v]) =>
            k === 'status' ? (v as { in: string[] }).in.includes(r.status as string) : r[k] === v,
          ),
        );
        return row ? { ...row } : null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `00000000-0000-4000-8000-${String(++h.state.counter).padStart(12, '0')}`,
          isDeleted: false,
          currentIndex: 0,
          finishedAt: null,
          createdAt: new Date('2030-01-01T00:00:00Z'),
          updatedAt: new Date('2030-01-01T00:00:00Z'),
          ...data,
        };
        h.state.runs.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = h.state.runs.find((r) => r.id === where.id);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    connectionScope: {
      findFirst: async () => ({ id: '33333333-3333-4333-8333-333333333333' }),
    },
  };
  return store;
}

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    ...makeStore(),
    $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const snapshot = h.state.runs.map((r) => ({ ...r }));
      const tx = makeStore();
      h.txClients.push(tx);
      try {
        return await cb(tx);
      } catch (error) {
        h.state.runs = snapshot;
        throw error;
      }
    },
  },
}));

import { createBackfillService } from '@/lib/services/backfillService';

const USER = '11111111-1111-4111-8111-111111111111';
const RUN = '00000000-0000-4000-8000-000000000001';
const SCOPE = '33333333-3333-4333-8333-333333333333';
const audit = { log: vi.fn() };
const service = createBackfillService({
  auditLogger: audit as never,
  discoveryService: {
    listIterations: async () => [{ id: '9001', name: 'Iteration 1', state: 'closed' }],
  } as never,
  snapshotService: { requestRefresh: vi.fn() } as never,
  jobRunner: { step: vi.fn(), get: vi.fn(), cancel: vi.fn() } as never,
});

beforeEach(() => {
  h.state.runs = [];
  h.state.counter = 0;
  h.txClients.length = 0;
  audit.log.mockReset().mockResolvedValue(undefined);
});

describe('backfillService audit coverage', () => {
  it('writes DIAG_BACKFILL_REQUESTED through the transaction client', async () => {
    await service.start(USER, SCOPE, ['9001']);
    expect(audit.log).toHaveBeenCalledTimes(1);
    const [entry, client] = audit.log.mock.calls[0] as [{ action: string }, unknown];
    expect(entry.action).toBe('DIAG_BACKFILL_REQUESTED');
    expect(client).toBe(h.txClients[0]);
  });

  it('leaves no run behind when the audit insert fails on start', async () => {
    audit.log.mockRejectedValueOnce(new Error('audit down'));
    await expect(service.start(USER, SCOPE, ['9001'])).rejects.toThrow('audit down');
    expect(h.state.runs).toHaveLength(0);
  });

  it('writes DIAG_BACKFILL_CANCELLED through the transaction client and rolls back with it', async () => {
    await service.start(USER, SCOPE, ['9001']);
    audit.log.mockClear();
    h.txClients.length = 0;

    audit.log.mockRejectedValueOnce(new Error('audit down'));
    await expect(service.cancel(USER, RUN)).rejects.toThrow('audit down');
    expect(h.state.runs[0]?.status).toBe('queued');

    audit.log.mockClear();
    h.txClients.length = 0;
    await service.cancel(USER, RUN);
    const [entry, client] = audit.log.mock.calls[0] as [{ action: string }, unknown];
    expect(entry.action).toBe('DIAG_BACKFILL_CANCELLED');
    expect(client).toBe(h.txClients[0]);
    expect(h.state.runs[0]?.status).toBe('cancelled');
  });

  it('writes no audit entry when cancelling a finished run', async () => {
    await service.start(USER, SCOPE, ['9001']);
    await service.cancel(USER, RUN);
    audit.log.mockClear();
    await service.cancel(USER, RUN);
    expect(audit.log).not.toHaveBeenCalled();
  });
});
