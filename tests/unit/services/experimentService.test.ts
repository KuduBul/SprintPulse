/**
 * Unit tests for `experimentService` (flow-experiment-support tasks 14.1, 14.4).
 *
 * Prisma is replaced by a small in-memory store whose `$transaction` commits the
 * callback's writes only when the callback resolves. That lets the tests prove
 * the audit entry shares the mutation's transaction: a failing audit insert
 * leaves no experiment behind. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

interface Row extends Record<string, unknown> {
  id: string;
  tenantKey: string;
}

const h = vi.hoisted(() => {
  const state = {
    scopes: [] as Record<string, unknown>[],
    experiments: [] as Record<string, unknown>[],
    iterations: [] as Record<string, unknown>[],
    counter: 0,
  };
  return { state };
});

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value);
}

function makeStore(state: typeof h.state) {
  return {
    connectionScope: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        state.scopes.find((r) => matches(r, where)) ?? null,
    },
    flowExperiment: {
      // Copies, like a real database client: later writes must not alter a row already read.
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const row = state.experiments.find((r) => matches(r, where));
        return row ? { ...row } : null;
      },
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        state.experiments.filter((r) => matches(r, where)),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `00000000-0000-4000-8000-${String(++state.counter).padStart(12, '0')}`,
          status: 'draft',
          description: null,
          startedAt: null,
          isDeleted: false,
          plannedIterationCount: 3,
          createdAt: new Date('2030-01-01T00:00:00Z'),
          updatedAt: new Date('2030-01-01T00:00:00Z'),
          ...data,
        };
        state.experiments.push(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = state.experiments.find((r) => r.id === where.id);
        if (!row) throw new Error('no row');
        Object.assign(row, data);
        return { ...row };
      },
    },
    flowExperimentIteration: {
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        state.iterations.filter((r) => matches(r, where)),
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        state.iterations = state.iterations.filter((r) => !matches(r, where));
      },
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        state.iterations.push(...data.map((d) => ({ id: `it-${++state.counter}`, ...d })));
      },
    },
  };
}

vi.mock('@/lib/db/client', () => {
  const prisma = {
    ...makeStore(h.state),
    $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      // Commit only when the callback resolves: copy, run, restore on failure.
      const snapshot = {
        experiments: h.state.experiments.map((r) => ({ ...r })),
        iterations: h.state.iterations.map((r) => ({ ...r })),
      };
      try {
        return await cb(makeStore(h.state));
      } catch (error) {
        h.state.experiments = snapshot.experiments;
        h.state.iterations = snapshot.iterations;
        throw error;
      }
    },
  };
  return { prisma };
});

import { createExperimentService } from '@/lib/services/experimentService';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { ExperimentRuleError } from '@/lib/services/experimentErrors';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SCOPE = '33333333-3333-4333-8333-333333333333';

const audit = { log: vi.fn() };
const listIterations = vi.fn();
const service = createExperimentService({
  auditLogger: audit as never,
  discoveryService: { listIterations } as never,
});

const day = (n: number) => new Date(Date.UTC(2030, 0, 1 + n)).toISOString();

beforeEach(() => {
  h.state.scopes = [{ id: SCOPE, tenantKey: USER, isDeleted: false }];
  h.state.experiments = [];
  h.state.iterations = [];
  h.state.counter = 0;
  audit.log.mockReset().mockResolvedValue(undefined);
  listIterations.mockReset().mockResolvedValue([
    { id: '9001', name: 'Iteration 1', state: 'closed', startTime: day(0), scopeId: 'S' },
    { id: '9002', name: 'Iteration 2', state: 'closed', startTime: day(14), scopeId: 'S' },
    { id: '9003', name: 'Iteration 3', state: 'active', startTime: day(28), scopeId: 'S' },
  ]);
});

async function create(name = 'Synthetic trial') {
  return service.create(USER, { connectionScopeId: SCOPE, name });
}

describe('create', () => {
  it('stores the experiment for the caller and audits it in the same transaction', async () => {
    const dto = await create();
    expect(dto).toMatchObject({ name: 'Synthetic trial', status: 'draft', plannedIterationCount: 3 });
    expect(h.state.experiments).toHaveLength(1);
    expect(h.state.experiments[0]).toMatchObject({ tenantKey: USER, connectionScopeId: SCOPE });

    expect(audit.log).toHaveBeenCalledTimes(1);
    const [entry, tx] = audit.log.mock.calls[0] ?? [];
    expect(entry.action).toBe('DIAG_EXPERIMENT_CREATED');
    expect(entry.metadata).toMatchObject({ experimentId: dto.id, connectionScopeId: SCOPE, status: 'draft' });
    // The audit row is written with the transaction client, not the global one.
    expect(tx).toBeDefined();
    // Facilitator text never reaches the audit metadata (R15.4).
    expect(JSON.stringify(entry.metadata)).not.toContain('Synthetic trial');
  });

  it('rolls the experiment back when the audit insert fails', async () => {
    audit.log.mockRejectedValue(new Error('audit down'));
    await expect(create()).rejects.toThrow('audit down');
    expect(h.state.experiments).toHaveLength(0);
  });

  it('is not-found, with nothing written, for another tenant’s Connection_Scope', async () => {
    await expect(
      service.create(OTHER, { connectionScopeId: SCOPE, name: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(h.state.experiments).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });
});

describe('tenant isolation', () => {
  it('treats another tenant’s experiment exactly like a missing one', async () => {
    const dto = await create();
    const missing = '99999999-9999-4999-8999-999999999999';
    const errors = await Promise.all(
      [
        () => service.get(OTHER, dto.id),
        () => service.update(OTHER, dto.id, { name: 'x' }),
        () => service.setStatus(OTHER, dto.id, 'running'),
        () => service.remove(OTHER, dto.id),
        () => service.assignIterations(OTHER, dto.id, []),
        () => service.get(USER, missing),
      ].map((call) => call().then(() => null, (e: unknown) => e)),
    );
    for (const error of errors) {
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).toBe('Resource not found');
    }
    expect(h.state.experiments[0]).toMatchObject({ name: 'Synthetic trial', status: 'draft', isDeleted: false });
  });

  it('lists only the caller’s live experiments', async () => {
    await create('Mine');
    h.state.experiments.push({
      id: 'x', tenantKey: OTHER, connectionScopeId: SCOPE, name: 'Theirs', isDeleted: false, status: 'draft',
      description: null, startedAt: null, plannedIterationCount: 3,
      createdAt: new Date(), updatedAt: new Date(),
    } satisfies Row);
    const list = await service.list(USER);
    expect(list.map((e) => e.name)).toEqual(['Mine']);
  });
});

describe('status and soft delete', () => {
  it('records startedAt the first time the experiment runs, and audits the change', async () => {
    const dto = await create();
    const running = await service.setStatus(USER, dto.id, 'running');
    expect(running.status).toBe('running');
    expect(running.startedAt).not.toBeNull();
    const firstStart = running.startedAt;
    await service.setStatus(USER, dto.id, 'completed');
    const again = await service.setStatus(USER, dto.id, 'running');
    expect(again.startedAt).toBe(firstStart);

    const updates = audit.log.mock.calls.filter(([e]) => e.action === 'DIAG_EXPERIMENT_UPDATED');
    expect(updates).toHaveLength(3);
    expect(updates[0]?.[0].metadata).toMatchObject({ status: 'running', previousStatus: 'draft' });
  });

  it('soft-deletes: the row stays, flagged, and disappears from reads', async () => {
    const dto = await create();
    await service.remove(USER, dto.id);
    expect(h.state.experiments).toHaveLength(1);
    expect(h.state.experiments[0]).toMatchObject({ isDeleted: true });
    await expect(service.get(USER, dto.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(audit.log.mock.calls.at(-1)?.[0].action).toBe('DIAG_EXPERIMENT_DELETED');
  });

  it('rolls a status change back when the audit insert fails', async () => {
    const dto = await create();
    audit.log.mockRejectedValue(new Error('audit down'));
    await expect(service.setStatus(USER, dto.id, 'running')).rejects.toThrow('audit down');
    expect(h.state.experiments[0]).toMatchObject({ status: 'draft', startedAt: null });
  });
});

describe('assignIterations', () => {
  it('stores the rows in start order and audits the count', async () => {
    const dto = await create();
    const result = await service.assignIterations(USER, dto.id, [
      { iterationId: '9002', period: 'baseline' },
      { iterationId: '9001', period: 'baseline' },
      { iterationId: '9003', period: 'experiment' },
    ]);
    expect(result.iterations).toEqual([
      { iterationId: '9001', period: 'baseline', ordinal: 1 },
      { iterationId: '9002', period: 'baseline', ordinal: 2 },
      { iterationId: '9003', period: 'experiment', ordinal: 1 },
    ]);
    const entry = audit.log.mock.calls.at(-1)?.[0];
    expect(entry.action).toBe('DIAG_EXPERIMENT_ITERATIONS_ASSIGNED');
    expect(entry.metadata).toMatchObject({ experimentId: dto.id, iterationCount: 3 });
  });

  it('replaces the previous assignments', async () => {
    const dto = await create();
    await service.assignIterations(USER, dto.id, [{ iterationId: '9001', period: 'baseline' }]);
    const result = await service.assignIterations(USER, dto.id, [{ iterationId: '9003', period: 'experiment' }]);
    expect(result.iterations.map((i) => i.iterationId)).toEqual(['9003']);
  });

  it('rejects an Iteration that is not closed as baseline, naming the rule, and changes nothing', async () => {
    const dto = await create();
    await service.assignIterations(USER, dto.id, [{ iterationId: '9001', period: 'baseline' }]);
    audit.log.mockClear();
    const error = await service
      .assignIterations(USER, dto.id, [{ iterationId: '9003', period: 'baseline' }])
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExperimentRuleError);
    expect(error).toMatchObject({ rule: 'BASELINE_MUST_BE_CLOSED', iterationId: '9003' });
    expect(h.state.iterations.map((i) => i.iterationId)).toEqual(['9001']);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('rejects a baseline that starts after an experiment Iteration', async () => {
    const dto = await create();
    await expect(
      service.assignIterations(USER, dto.id, [
        { iterationId: '9002', period: 'baseline' },
        { iterationId: '9001', period: 'experiment' },
      ]),
    ).rejects.toMatchObject({ rule: 'BASELINE_BEFORE_EXPERIMENT' });
  });

  it('rejects an Iteration that is not on the board and a repeated Iteration', async () => {
    const dto = await create();
    await expect(
      service.assignIterations(USER, dto.id, [{ iterationId: '1234', period: 'experiment' }]),
    ).rejects.toMatchObject({ rule: 'UNKNOWN_ITERATION' });
    await expect(
      service.assignIterations(USER, dto.id, [
        { iterationId: '9001', period: 'baseline' },
        { iterationId: '9001', period: 'experiment' },
      ]),
    ).rejects.toMatchObject({ rule: 'DUPLICATE_ITERATION' });
  });

  it('rolls the assignments back when the audit insert fails', async () => {
    const dto = await create();
    await service.assignIterations(USER, dto.id, [{ iterationId: '9001', period: 'baseline' }]);
    audit.log.mockRejectedValue(new Error('audit down'));
    await expect(
      service.assignIterations(USER, dto.id, [{ iterationId: '9003', period: 'experiment' }]),
    ).rejects.toThrow('audit down');
    expect(h.state.iterations.map((i) => i.iterationId)).toEqual(['9001']);
  });
});
