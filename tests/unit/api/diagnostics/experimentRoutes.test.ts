/**
 * Route tests for the experiment, backfill and restage routes
 * (flow-experiment-support tasks 14.4, 15.3, 16.1). Synthetic data only.
 *
 * The services are replaced by mocks, so these tests pin the HTTP contract:
 * flag order (404 before auth, Zod or any service call), 401, Zod errors, the
 * generic 404 for a foreign ID, and the typed rule errors. Audit and tenant
 * behaviour of the services is covered in `experimentService.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  diagnosticsOn: true,
  experimentsOn: true,
  user: { id: 'user-1' } as { id: string } | null,
  experiments: {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    assignIterations: vi.fn(),
  },
  backfills: { estimate: vi.fn(), start: vi.fn(), get: vi.fn(), step: vi.fn(), cancel: vi.fn() },
  snapshots: { restage: vi.fn(), requestRefresh: vi.fn() },
}));

vi.mock('@/lib/diagnostics/flag', () => ({
  isDiagnosticsEnabled: () => h.diagnosticsOn,
  isExperimentsEnabled: () => h.experimentsOn,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
vi.mock('@/lib/services/experimentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/experimentService')>();
  return { ...actual, experimentService: h.experiments };
});
vi.mock('@/lib/services/backfillService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/backfillService')>();
  return { ...actual, backfillService: h.backfills };
});
vi.mock('@/lib/services/snapshotService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/snapshotService')>();
  return { ...actual, snapshotService: { ...actual.snapshotService, ...h.snapshots } };
});

import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { BackfillRuleError, ExperimentRuleError } from '@/lib/services/experimentErrors';
import { RestageUnavailableError } from '@/lib/services/snapshotService';
import { ConnectionNotReadyError } from '@/lib/services/discoveryService';
import * as experimentsRoute from '@/app/api/diagnostics/experiments/route';
import * as experimentRoute from '@/app/api/diagnostics/experiments/[id]/route';
import * as iterationsRoute from '@/app/api/diagnostics/experiments/[id]/iterations/route';
import * as backfillsRoute from '@/app/api/diagnostics/backfills/route';
import * as estimateRoute from '@/app/api/diagnostics/backfills/estimate/route';
import * as backfillRoute from '@/app/api/diagnostics/backfills/[id]/route';
import * as stepRoute from '@/app/api/diagnostics/backfills/[id]/step/route';
import * as cancelRoute from '@/app/api/diagnostics/backfills/[id]/cancel/route';
import * as restageRoute from '@/app/api/diagnostics/snapshots/[snapshotId]/restage/route';

const ID = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const SCOPE = '7c1f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a22';
const BASE = 'https://app.example.com/api/diagnostics';
const ctx = { params: { id: ID } };

function json(url: string, method: string, body?: unknown, contentType = 'application/json') {
  return new Request(url, {
    method,
    headers: { 'content-type': contentType },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

const experiment = {
  id: ID,
  connectionScopeId: SCOPE,
  name: 'Synthetic trial',
  description: null,
  status: 'draft',
  plannedIterationCount: 3,
  startedAt: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
};

beforeEach(() => {
  h.diagnosticsOn = true;
  h.experimentsOn = true;
  h.user = { id: 'user-1' };
  for (const group of [h.experiments, h.backfills, h.snapshots]) {
    for (const fn of Object.values(group)) fn.mockReset();
  }
});

/** Every handler, with a request that would be valid when the flags are on. */
const handlers: [string, () => Promise<Response>][] = [
  ['GET /experiments', () => experimentsRoute.GET(new Request(`${BASE}/experiments`), {})],
  ['POST /experiments', () => experimentsRoute.POST(json(`${BASE}/experiments`, 'POST', { connectionScopeId: SCOPE, name: 'x' }), {})],
  ['GET /experiments/[id]', () => experimentRoute.GET(new Request(`${BASE}/experiments/${ID}`), ctx)],
  ['PATCH /experiments/[id]', () => experimentRoute.PATCH(json(`${BASE}/experiments/${ID}`, 'PATCH', { name: 'x' }), ctx)],
  ['DELETE /experiments/[id]', () => experimentRoute.DELETE(new Request(`${BASE}/experiments/${ID}`, { method: 'DELETE' }), ctx)],
  ['PUT /experiments/[id]/iterations', () => iterationsRoute.PUT(json(`${BASE}/experiments/${ID}/iterations`, 'PUT', { assignments: [] }), ctx)],
  ['POST /backfills', () => backfillsRoute.POST(json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'] }), {})],
  ['POST /backfills/estimate', () => estimateRoute.POST(json(`${BASE}/backfills/estimate`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'] }), {})],
  ['GET /backfills/[id]', () => backfillRoute.GET(new Request(`${BASE}/backfills/${ID}`), ctx)],
  ['POST /backfills/[id]/step', () => stepRoute.POST(json(`${BASE}/backfills/${ID}/step`, 'POST'), ctx)],
  ['POST /backfills/[id]/cancel', () => cancelRoute.POST(json(`${BASE}/backfills/${ID}/cancel`, 'POST'), ctx)],
  ['POST /snapshots/[id]/restage', () => restageRoute.POST(json(`${BASE}/snapshots/${ID}/restage`, 'POST'), { params: { snapshotId: ID } })],
];

function noServiceCalls(): void {
  for (const group of [h.experiments, h.backfills, h.snapshots]) {
    for (const fn of Object.values(group)) expect(fn).not.toHaveBeenCalled();
  }
}

describe('flags and authentication', () => {
  it.each(handlers)('%s is 404 with no service call when either flag is off', async (_name, call) => {
    for (const flags of [
      { diagnosticsOn: false, experimentsOn: true },
      { diagnosticsOn: true, experimentsOn: false },
    ]) {
      Object.assign(h, flags);
      expect((await call()).status).toBe(404);
    }
    noServiceCalls();
  });

  it.each(handlers)('%s is 404 (not 401) for an unauthenticated caller when the flag is off', async (_name, call) => {
    h.experimentsOn = false;
    h.user = null;
    expect((await call()).status).toBe(404);
    noServiceCalls();
  });

  it.each(handlers)('%s is 401 for an unauthenticated caller when both flags are on', async (_name, call) => {
    h.user = null;
    expect((await call()).status).toBe(401);
    noServiceCalls();
  });
});

describe('experiments', () => {
  it('lists with the caller as tenant', async () => {
    h.experiments.list.mockResolvedValue([experiment]);
    const res = await experimentsRoute.GET(new Request(`${BASE}/experiments`), {});
    expect(res.status).toBe(200);
    expect(h.experiments.list).toHaveBeenCalledWith('user-1');
  });

  it('creates with 201 and passes only validated fields', async () => {
    h.experiments.create.mockResolvedValue(experiment);
    const res = await experimentsRoute.POST(
      json(`${BASE}/experiments`, 'POST', { connectionScopeId: SCOPE, name: '  Synthetic trial ', plannedIterationCount: 4 }),
      {},
    );
    expect(res.status).toBe(201);
    expect(h.experiments.create).toHaveBeenCalledWith('user-1', {
      connectionScopeId: SCOPE,
      name: 'Synthetic trial',
      plannedIterationCount: 4,
    });
  });

  it('rejects invalid bodies before the service, naming the field', async () => {
    const cases: unknown[] = [
      { connectionScopeId: 'not-a-uuid', name: 'x' },
      { connectionScopeId: SCOPE, name: '   ' },
      { connectionScopeId: SCOPE, name: 'x'.repeat(121) },
      { connectionScopeId: SCOPE, name: 'x', description: 'd'.repeat(2001) },
      { connectionScopeId: SCOPE, name: 'x', plannedIterationCount: 13 },
      { connectionScopeId: SCOPE, name: 'x', plannedIterationCount: 0 },
      { connectionScopeId: SCOPE, name: 'x', tenantKey: 'someone-else' },
    ];
    for (const body of cases) {
      const res = await experimentsRoute.POST(json(`${BASE}/experiments`, 'POST', body), {});
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR');
    }
    const wrongType = await experimentsRoute.POST(json(`${BASE}/experiments`, 'POST', 'x', 'text/plain'), {});
    expect(wrongType.status).toBe(415);
    const notJson = await experimentsRoute.POST(json(`${BASE}/experiments`, 'POST', '{nope'), {});
    expect(notJson.status).toBe(400);
    noServiceCalls();
  });

  it('is the same generic 404 for a missing and a foreign experiment', async () => {
    h.experiments.get.mockRejectedValue(new NotFoundError());
    h.experiments.update.mockRejectedValue(new NotFoundError());
    h.experiments.remove.mockRejectedValue(new NotFoundError());
    h.experiments.create.mockRejectedValue(new NotFoundError());
    h.experiments.assignIterations.mockRejectedValue(new NotFoundError());
    const responses = await Promise.all([
      experimentRoute.GET(new Request(`${BASE}/experiments/${ID}`), ctx),
      experimentRoute.PATCH(json(`${BASE}/experiments/${ID}`, 'PATCH', { status: 'running' }), ctx),
      experimentRoute.DELETE(new Request(`${BASE}/experiments/${ID}`, { method: 'DELETE' }), ctx),
      iterationsRoute.PUT(json(`${BASE}/experiments/${ID}/iterations`, 'PUT', { assignments: [] }), ctx),
      experimentsRoute.POST(json(`${BASE}/experiments`, 'POST', { connectionScopeId: SCOPE, name: 'x' }), {}),
    ]);
    const bodies = await Promise.all(responses.map((r) => r.json()));
    expect(responses.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    for (const body of bodies) expect(body).toEqual(bodies[0]);
  });

  it('rejects a non-uuid id and an empty or unknown PATCH before the service', async () => {
    const badId = await experimentRoute.GET(new Request(`${BASE}/experiments/x`), { params: { id: 'x' } });
    expect(badId.status).toBe(400);
    for (const body of [{}, { status: 'finished' }, { winner: 'a' }]) {
      const res = await experimentRoute.PATCH(json(`${BASE}/experiments/${ID}`, 'PATCH', body), ctx);
      expect(res.status).toBe(400);
    }
    noServiceCalls();
  });

  it('patches the status and soft-deletes with 204', async () => {
    h.experiments.update.mockResolvedValue({ ...experiment, status: 'running' });
    const patched = await experimentRoute.PATCH(json(`${BASE}/experiments/${ID}`, 'PATCH', { status: 'running' }), ctx);
    expect(patched.status).toBe(200);
    expect(h.experiments.update).toHaveBeenCalledWith('user-1', ID, { status: 'running' });
    h.experiments.remove.mockResolvedValue(undefined);
    const deleted = await experimentRoute.DELETE(new Request(`${BASE}/experiments/${ID}`, { method: 'DELETE' }), ctx);
    expect(deleted.status).toBe(204);
  });

  it('maps a broken assignment rule to a 400 that names the rule and the Iteration', async () => {
    h.experiments.assignIterations.mockRejectedValue(
      new ExperimentRuleError('BASELINE_MUST_BE_CLOSED', 'Iteration 9001 is not closed.', '9001'),
    );
    const res = await iterationsRoute.PUT(
      json(`${BASE}/experiments/${ID}/iterations`, 'PUT', { assignments: [{ iterationId: '9001', period: 'baseline' }] }),
      ctx,
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('EXPERIMENT_RULE_VIOLATED');
    expect(body.error.details).toEqual({ rule: 'BASELINE_MUST_BE_CLOSED', iterationId: '9001' });
  });

  it('validates assignments before the service', async () => {
    for (const body of [
      { assignments: [{ iterationId: '9001', period: 'control' }] },
      { assignments: [{ iterationId: '', period: 'baseline' }] },
      { assignments: 'x' },
      {},
    ]) {
      const res = await iterationsRoute.PUT(json(`${BASE}/experiments/${ID}/iterations`, 'PUT', body), ctx);
      expect(res.status).toBe(400);
    }
    expect(h.experiments.assignIterations).not.toHaveBeenCalled();
  });
});

describe('backfills', () => {
  const run = { id: ID, status: 'queued', entries: [], total: 1, currentIndex: 0 };

  it('starts a run with 201 and the validated list', async () => {
    h.backfills.start.mockResolvedValue(run);
    const res = await backfillsRoute.POST(
      json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001', '9002'] }),
      {},
    );
    expect(res.status).toBe(201);
    expect(h.backfills.start).toHaveBeenCalledWith('user-1', SCOPE, ['9001', '9002'], { repull: false });
  });

  it('passes repull through when asked to pull fresh from Jira', async () => {
    h.backfills.start.mockResolvedValue(run);
    const res = await backfillsRoute.POST(
      json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'], repull: true }),
      {},
    );
    expect(res.status).toBe(201);
    expect(h.backfills.start).toHaveBeenCalledWith('user-1', SCOPE, ['9001'], { repull: true });
  });

  it('accepts 12 Iterations and rejects 0 and 13', async () => {
    h.backfills.start.mockResolvedValue(run);
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `${9000 + i}`);
    const send = (n: number) =>
      backfillsRoute.POST(json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ids(n) }), {});
    expect((await send(12)).status).toBe(201);
    expect((await send(0)).status).toBe(400);
    expect((await send(13)).status).toBe(400);
    expect(h.backfills.start).toHaveBeenCalledTimes(1);
  });

  it('names the Iteration that is not closed', async () => {
    h.backfills.start.mockRejectedValue(
      new BackfillRuleError('ITERATION_NOT_CLOSED', 'Iteration 9001 is not closed.', { iterationId: '9001' }),
    );
    const res = await backfillsRoute.POST(
      json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'] }),
      {},
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.details).toEqual({ rule: 'ITERATION_NOT_CLOSED', iterationId: '9001' });
  });

  it('is a 409 naming the existing run when one is already active for the board', async () => {
    h.backfills.start.mockRejectedValue(
      new BackfillRuleError('ACTIVE_RUN_EXISTS', 'A backfill is already running for this board.', { activeRunId: ID }),
    );
    const res = await backfillsRoute.POST(
      json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'] }),
      {},
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error.details).toEqual({ rule: 'ACTIVE_RUN_EXISTS', backfillRunId: ID });
  });

  it('refuses to start while the Connection is not healthy', async () => {
    h.backfills.start.mockRejectedValue(new ConnectionNotReadyError('unreachable', 'Run a health check.'));
    const res = await backfillsRoute.POST(
      json(`${BASE}/backfills`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'] }),
      {},
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('CONNECTION_NOT_READY');
  });

  it('returns the estimate, including "unknown"', async () => {
    h.backfills.estimate.mockResolvedValue({ requests: 'unknown', basedOnJobs: 0 });
    const res = await estimateRoute.POST(
      json(`${BASE}/backfills/estimate`, 'POST', { connectionScopeId: SCOPE, iterationIds: ['9001'] }),
      {},
    );
    expect(await res.json()).toEqual({ requests: 'unknown', basedOnJobs: 0 });
  });

  it('steps, reads and cancels with the caller as tenant, and 404s a foreign run identically', async () => {
    h.backfills.step.mockResolvedValue(run);
    h.backfills.get.mockResolvedValue(run);
    h.backfills.cancel.mockResolvedValue({ ...run, status: 'cancelled' });
    expect((await stepRoute.POST(json(`${BASE}/backfills/${ID}/step`, 'POST'), ctx)).status).toBe(200);
    expect((await backfillRoute.GET(new Request(`${BASE}/backfills/${ID}`), ctx)).status).toBe(200);
    expect((await cancelRoute.POST(json(`${BASE}/backfills/${ID}/cancel`, 'POST'), ctx)).status).toBe(200);
    expect(h.backfills.step).toHaveBeenCalledWith('user-1', ID);
    expect(h.backfills.cancel).toHaveBeenCalledWith('user-1', ID);

    for (const fn of [h.backfills.step, h.backfills.get, h.backfills.cancel]) {
      fn.mockRejectedValue(new NotFoundError());
    }
    const missing = await Promise.all([
      stepRoute.POST(json(`${BASE}/backfills/${ID}/step`, 'POST'), ctx),
      backfillRoute.GET(new Request(`${BASE}/backfills/${ID}`), ctx),
      cancelRoute.POST(json(`${BASE}/backfills/${ID}/cancel`, 'POST'), ctx),
    ]);
    expect(missing.map((r) => r.status)).toEqual([404, 404, 404]);
  });

  it('keeps the step route inside the function limit', () => {
    expect(stepRoute.maxDuration).toBe(60);
  });
});

describe('restage', () => {
  const params = { params: { snapshotId: ID } };

  it('enqueues a restage and returns the job with 202', async () => {
    h.snapshots.restage.mockResolvedValue({ jobId: 'job-1' });
    const res = await restageRoute.POST(json(`${BASE}/snapshots/${ID}/restage`, 'POST'), params);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId: 'job-1' });
    expect(h.snapshots.restage).toHaveBeenCalledWith('user-1', ID);
  });

  it('says a re-pull is required, with the reason, when the stored data cannot rebuild it', async () => {
    h.snapshots.restage.mockRejectedValue(new RestageUnavailableError('PAYLOADS_PURGED'));
    const res = await restageRoute.POST(json(`${BASE}/snapshots/${ID}/restage`, 'POST'), params);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe('RESTAGE_UNAVAILABLE');
    expect(body.error.message).toContain('re-pull is required');
    expect(body.error.details).toEqual({ reason: 'PAYLOADS_PURGED' });
  });

  it('is the generic 404 for a missing or foreign Snapshot', async () => {
    h.snapshots.restage.mockRejectedValue(new NotFoundError());
    const res = await restageRoute.POST(json(`${BASE}/snapshots/${ID}/restage`, 'POST'), params);
    expect(res.status).toBe(404);
  });

  it('rejects a non-uuid id before the service', async () => {
    const res = await restageRoute.POST(json(`${BASE}/snapshots/x/restage`, 'POST'), { params: { snapshotId: 'x' } });
    expect(res.status).toBe(400);
    expect(h.snapshots.restage).not.toHaveBeenCalled();
  });
});
