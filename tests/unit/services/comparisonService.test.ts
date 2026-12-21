/**
 * Unit tests for `comparisonService` and `exportService`
 * (flow-experiment-support tasks 19.1, 20.1, 21.1). Synthetic data only.
 *
 * Prisma exposes ONLY `evidenceSnapshot` and `$transaction`, so any read of a
 * Work_Item, flow-event or assignee table would throw: the tests therefore also
 * prove the comparison reads no item rows.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  lastQuery: null as Record<string, unknown> | null,
  audits: [] as Record<string, unknown>[],
  auditFails: false,
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    evidenceSnapshot: {
      findMany: async (query: Record<string, unknown>) => {
        h.lastQuery = query;
        return h.rows;
      },
    },
    // Commits the audit only when the callback resolves, like a real transaction.
    $transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const before = h.audits.length;
      try {
        return await cb({});
      } catch (error) {
        h.audits.length = before;
        throw error;
      }
    },
  },
}));

import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { createComparisonService } from '@/lib/services/comparisonService';
import { createExportService } from '@/lib/services/exportService';
import type { Measure } from '@/lib/diagnostics/core/types';
import { makeMeasure } from '../../properties/diagnostics/comparisonFixtures';

const USER = '3d1f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a33';
const EXP = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const SCOPE = '7c1f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a22';

const experiment = {
  id: EXP,
  connectionScopeId: SCOPE,
  name: 'Synthetic trial',
  description: null,
  status: 'running',
  plannedIterationCount: 3,
  startedAt: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  iterations: [
    { iterationId: '9001', period: 'baseline' as const, ordinal: 1 },
    { iterationId: '9002', period: 'experiment' as const, ordinal: 1 },
    { iterationId: '9003', period: 'experiment' as const, ordinal: 2 },
  ],
};

const config = {
  schema: 1,
  scopeId: 'S',
  iterationFieldId: 'f1',
  blockingFieldId: 'f2',
  statuses: {},
  sets: { not_started: ['1'], active: ['2'], testing: [], blocked: [], terminal: ['3'], cancelled: [] },
  stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
  backwardOverrides: [],
  timezone: 'UTC',
  holidays: [],
  workingWeekdays: [1, 2, 3, 4, 5],
  thresholds: {},
  coverageTargets: { blockerCategory: 0.5 },
};

function row(id: string, iterationId: string, extra: Record<string, unknown> = {}, measures: Measure[] = []) {
  return {
    id,
    iterationId,
    iteration: { id: iterationId, name: `Iteration ${iterationId}`, state: 'closed', startTime: '2030-01-0' + iterationId.slice(-1) + 'T08:00:00.000Z', scopeId: 'S' },
    revision: 1,
    asOf: new Date('2030-01-15T10:00:00.000Z'),
    asOfMode: 'completion',
    measureSetVersion: 2,
    definitionHash: 'hash-1',
    blockingSignal: 'recorded',
    closeLagHours: 2,
    qualityState: 'complete',
    config,
    thresholds: [],
    measures,
    publishedAt: new Date('2030-01-16T10:00:00.000Z'),
    qualityIssues: [],
    ...extra,
  };
}

const experimentService = { get: vi.fn() };
const configurationService = { current: vi.fn() };

beforeEach(() => {
  h.rows = [];
  h.lastQuery = null;
  h.audits = [];
  h.auditFails = false;
  experimentService.get.mockReset().mockResolvedValue(experiment);
  configurationService.current.mockReset().mockRejectedValue(new Error('no config in this test'));
});

const service = () => createComparisonService({ experimentService, configurationService });

describe('comparisonService.get', () => {
  it('reads published default-mode Snapshots for the caller and the experiment Iterations only', async () => {
    h.rows = [row('s1', '9001', {}, [makeMeasure('done_count', 3)])];
    await service().get(USER, EXP);
    expect(experimentService.get).toHaveBeenCalledWith(USER, EXP);
    const where = (h.lastQuery as { where: Record<string, unknown> }).where;
    expect(where).toMatchObject({
      tenantKey: USER,
      connectionScopeId: SCOPE,
      status: 'published',
      iterationId: { in: ['9001', '9002', '9003'] },
      asOfMode: { in: ['completion', 'planned_end', 'now', 'retro_point'] },
    });
    // Only summary columns are selected: no Work_Item rows.
    const select = (h.lastQuery as { select: Record<string, unknown> }).select;
    expect(Object.keys(select)).not.toContain('workItems');
    expect(Object.keys(select)).not.toContain('flowEvents');
  });

  it('uses the latest published revision per Iteration and shows no snapshot for the rest', async () => {
    // Rows arrive newest first.
    h.rows = [
      row('s-new', '9001', { revision: 2 }, [makeMeasure('done_count', 5)]),
      row('s-old', '9001', { revision: 1 }, [makeMeasure('done_count', 1)]),
      row('s-e1', '9002', {}, [makeMeasure('done_count', 6)]),
    ];
    const result = await service().get(USER, EXP);
    expect(result.columns.map((c) => [c.iterationId, c.snapshotId, c.revision])).toEqual([
      ['9001', 's-new', 2],
      ['9002', 's-e1', 1],
      ['9003', null, null],
    ]);
    const done = result.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count');
    expect(done?.cells.map((c) => c.state)).toEqual(['value', 'value', 'no_snapshot']);
    expect(done?.baseline?.median).toBe(5);
    expect(result.experimentName).toBe('Synthetic trial');
  });

  it('labels a Snapshot built while the Iteration was active as in progress and leaves it out by default', async () => {
    h.rows = [
      row('s1', '9001', {}, [makeMeasure('done_count', 2)]),
      row('s2', '9002', { asOfMode: 'now', iteration: { id: '9002', name: 'Iteration 9002', state: 'active', startTime: '2030-01-02T08:00:00.000Z', scopeId: 'S' } }, [makeMeasure('done_count', 99)]),
    ];
    const without = await service().get(USER, EXP);
    expect(without.columns.find((c) => c.iterationId === '9002')?.inProgress).toBe(true);
    expect(without.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count')?.experiment).toBeNull();
    const included = await service().get(USER, EXP, { includeInProgress: true });
    expect(included.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count')?.experiment?.median).toBe(99);
  });

  it('never merges Snapshots with different Definition_Hash values', async () => {
    h.rows = [
      row('s1', '9001', { definitionHash: 'hash-OLD' }, [makeMeasure('done_count', 100)]),
      row('s2', '9002', {}, [makeMeasure('done_count', 4)]),
    ];
    const result = await service().get(USER, EXP);
    const done = result.groups.flatMap((g) => g.rows).find((r) => r.id === 'done_count');
    expect(done?.cells[0]?.state).toBe('not_comparable');
    expect(done?.baseline).toBeNull();
  });

  it('marks columns as built with the current definitions when the hash matches', async () => {
    configurationService.current.mockReset().mockResolvedValue({ version: 1, config });
    h.rows = [row('s1', '9001', {}, [])];
    const result = await service().get(USER, EXP);
    expect(result.currentDefinitionHash).toMatch(/^[0-9a-f]{64}$/);
    // 'hash-1' is not the real hash, so the stored Snapshot is not current.
    expect(result.columns[0]?.isCurrentDefinition).toBe(false);
  });

  it('is the same not-found for a foreign experiment and reads no Snapshot', async () => {
    experimentService.get.mockRejectedValue(new NotFoundError());
    await expect(service().get(USER, EXP)).rejects.toBeInstanceOf(NotFoundError);
    expect(h.lastQuery).toBeNull();
  });
});

describe('comparisonService.coverage', () => {
  it('reads the informational target from the Snapshot configuration and the Blocking_Signal', async () => {
    h.rows = [
      row('s2', '9002', { blockingSignal: 'absent' }, [
        makeMeasure('blocker_category_coverage', 0.6, { kind: 'proportion' }),
        makeMeasure('classification_coverage', 0.5, { kind: 'proportion' }),
      ]),
    ];
    const result = await service().coverage(USER, EXP);
    const it = result.iterations.find((i) => i.iterationId === '9002');
    expect(it?.blockingSignal).toBe('absent');
    expect(it?.values[0]).toMatchObject({ target: 0.5, targetWord: 'at or above target' });
    // Default 0.95 applies where the configuration has no target.
    expect(it?.values[1]).toMatchObject({ target: 0.95, targetWord: 'below target' });
  });
});

describe('exportService', () => {
  const exporter = (audit: { log: ReturnType<typeof vi.fn> }) =>
    createExportService({ auditLogger: audit as never, comparisonService: service() });

  beforeEach(() => {
    h.rows = [row('s1', '9001', {}, [makeMeasure('done_count', 3), makeMeasure('blocking_incidence_per_10', { unknown: 'BLOCKING_SIGNAL_ABSENT' })])];
  });

  it('exports CSV and JSON with the statement, and audits with IDs, enums and counts only', async () => {
    const log = vi.fn(async (entry: Record<string, unknown>) => {
      h.audits.push(entry);
    });
    const csv = await exporter({ log }).export(USER, EXP, 'csv');
    expect(csv.contentType).toMatch(/^text\/csv/);
    expect(csv.body).toContain('This comparison describes team flow');
    expect(csv.body).toContain('BLOCKING_SIGNAL_ABSENT');
    const json = await exporter({ log }).export(USER, EXP, 'json');
    const parsed = JSON.parse(json.body) as { statement: string; rows: unknown[] };
    expect(parsed.statement).toBe('This comparison describes team flow, not individual performance');
    expect(parsed.rows.length).toBeGreaterThan(0);
    expect(h.audits).toHaveLength(2);
    expect(h.audits[0]).toMatchObject({
      action: 'DIAG_EXPERIMENT_EXPORTED',
      actor: USER,
      metadata: { tenantKey: USER, experimentId: EXP, connectionScopeId: SCOPE, mode: 'csv' },
    });
    // Free text such as the experiment name never reaches the audit entry.
    expect(JSON.stringify(h.audits)).not.toContain('Synthetic trial');
  });

  it('hands out nothing when the audit entry cannot be written', async () => {
    const log = vi.fn(async () => {
      throw new Error('audit down');
    });
    await expect(exporter({ log }).export(USER, EXP, 'csv')).rejects.toThrow('audit down');
    expect(h.audits).toHaveLength(0);
  });

  it('is the same not-found for a foreign experiment and writes no audit entry', async () => {
    experimentService.get.mockRejectedValue(new NotFoundError());
    const log = vi.fn();
    await expect(exporter({ log }).export(USER, EXP, 'csv')).rejects.toBeInstanceOf(NotFoundError);
    expect(log).not.toHaveBeenCalled();
  });
});

describe('comparisonService with a retro point rule', () => {
  const rule = { anchor: 'before_sprint_end', workingDay: 1, time: '11:00' };
  const withRule = () =>
    configurationService.current.mockResolvedValue({ version: 2, config: { ...config, retroPoint: rule } });
  const retroRow = (id: string, iterationId: string, extra: Record<string, unknown> = {}) =>
    row(id, iterationId, { asOfMode: 'retro_point', config: { ...config, retroPoint: rule }, ...extra }, [makeMeasure('done_count', 3)]);

  it('prefers the latest retro-point Snapshot over a newer completion Snapshot', async () => {
    withRule();
    // Rows arrive newest first: the completion row is newer.
    h.rows = [
      row('s-completion', '9001', {}, [makeMeasure('done_count', 9)]),
      retroRow('s-retro', '9001'),
    ];
    const result = await service().get(USER, EXP);
    expect(result.columns.find((c) => c.iterationId === '9001')?.snapshotId).toBe('s-retro');
  });

  it('shows a completion-only Iteration but keeps it out of the summary', async () => {
    withRule();
    h.rows = [row('s-completion', '9001', {}, [makeMeasure('done_count', 9)])];
    const result = await service().get(USER, EXP);
    const column = result.columns.find((c) => c.iterationId === '9001')!;
    expect(column).toMatchObject({ snapshotId: 's-completion', notAtRetroPoint: true, inSummary: false });
  });

  it('a retro-point Snapshot of an active Sprint is not in progress and counts by default', async () => {
    withRule();
    h.rows = [
      retroRow('s-retro', '9001', {
        iteration: { id: '9001', name: 'Iteration 9001', state: 'active', startTime: '2030-01-01T08:00:00.000Z', scopeId: 'S' },
      }),
    ];
    const result = await service().get(USER, EXP);
    const column = result.columns.find((c) => c.iterationId === '9001')!;
    expect(column).toMatchObject({ inProgress: false, inSummary: true, asOfMode: 'retro_point', asOfTimezone: 'UTC' });
  });

  it('without a rule a completion Snapshot is a normal column', async () => {
    configurationService.current.mockResolvedValue({ version: 2, config });
    h.rows = [row('s-completion', '9001', {}, [makeMeasure('done_count', 9)])];
    const result = await service().get(USER, EXP);
    const column = result.columns.find((c) => c.iterationId === '9001')!;
    expect(column.notAtRetroPoint).toBeUndefined();
    expect(column.inSummary).toBe(true);
  });
});
