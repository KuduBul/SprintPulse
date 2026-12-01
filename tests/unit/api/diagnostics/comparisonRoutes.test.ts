/**
 * Route tests for the comparison, coverage and export routes
 * (flow-experiment-support tasks 19.1, 20.1, 21.1). Synthetic data only.
 *
 * The services are mocked, so these pin the HTTP contract: flag order (404
 * before auth, Zod or any service call), 401, Zod errors, the generic 404 for a
 * foreign ID, and the export headers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  diagnosticsOn: true,
  experimentsOn: true,
  user: { id: 'user-1' } as { id: string } | null,
  comparison: { get: vi.fn(), coverage: vi.fn(), inputs: vi.fn() },
  exporter: { export: vi.fn(), toCsv: vi.fn(), toJson: vi.fn() },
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
vi.mock('@/lib/services/comparisonService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/comparisonService')>();
  return { ...actual, comparisonService: h.comparison };
});
vi.mock('@/lib/services/exportService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/exportService')>();
  return { ...actual, exportService: h.exporter };
});

import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import * as comparisonRoute from '@/app/api/diagnostics/experiments/[id]/comparison/route';
import * as coverageRoute from '@/app/api/diagnostics/experiments/[id]/coverage/route';
import * as exportRoute from '@/app/api/diagnostics/experiments/[id]/export/route';

const ID = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const BASE = `https://app.example.com/api/diagnostics/experiments/${ID}`;
const ctx = { params: { id: ID } };

beforeEach(() => {
  h.diagnosticsOn = true;
  h.experimentsOn = true;
  h.user = { id: 'user-1' };
  for (const group of [h.comparison, h.exporter]) for (const fn of Object.values(group)) fn.mockReset();
});

const handlers: [string, () => Promise<Response>][] = [
  ['GET comparison', () => comparisonRoute.GET(new Request(`${BASE}/comparison`), ctx)],
  ['GET coverage', () => coverageRoute.GET(new Request(`${BASE}/coverage`), ctx)],
  ['GET export', () => exportRoute.GET(new Request(`${BASE}/export?format=csv`), ctx)],
];

function noServiceCalls(): void {
  for (const group of [h.comparison, h.exporter]) for (const fn of Object.values(group)) expect(fn).not.toHaveBeenCalled();
}

describe('flags and authentication', () => {
  it.each(handlers)('%s is 404 with no service call when either flag is off', async (_n, call) => {
    for (const flags of [
      { diagnosticsOn: false, experimentsOn: true },
      { diagnosticsOn: true, experimentsOn: false },
    ]) {
      Object.assign(h, flags);
      expect((await call()).status).toBe(404);
    }
    noServiceCalls();
  });

  it.each(handlers)('%s is 404 (not 401) for an unauthenticated caller when the flag is off', async (_n, call) => {
    h.experimentsOn = false;
    h.user = null;
    expect((await call()).status).toBe(404);
    noServiceCalls();
  });

  it.each(handlers)('%s is 401 for an unauthenticated caller when both flags are on', async (_n, call) => {
    h.user = null;
    expect((await call()).status).toBe(401);
    noServiceCalls();
  });

  it('rejects a malformed ID before any service call', async () => {
    const bad = { params: { id: 'nope' } };
    const responses = await Promise.all([
      comparisonRoute.GET(new Request(`${BASE}/comparison`), bad),
      coverageRoute.GET(new Request(`${BASE}/coverage`), bad),
      exportRoute.GET(new Request(`${BASE}/export?format=csv`), bad),
    ]);
    for (const res of responses) expect(res.status).toBe(400);
    noServiceCalls();
  });
});

describe('comparison', () => {
  it('passes the tenant, the ID and the in-progress choice to the service', async () => {
    h.comparison.get.mockResolvedValue({ experimentId: ID, groups: [] });
    const res = await comparisonRoute.GET(new Request(`${BASE}/comparison?includeInProgress=true`), ctx);
    expect(res.status).toBe(200);
    expect(h.comparison.get).toHaveBeenCalledWith('user-1', ID, { includeInProgress: true });
    await comparisonRoute.GET(new Request(`${BASE}/comparison`), ctx);
    expect(h.comparison.get).toHaveBeenLastCalledWith('user-1', ID, { includeInProgress: false });
  });

  it('rejects an unknown query value before the service', async () => {
    const res = await comparisonRoute.GET(new Request(`${BASE}/comparison?includeInProgress=yes`), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR');
    noServiceCalls();
  });

  it('is the generic 404 for a foreign or missing experiment', async () => {
    h.comparison.get.mockRejectedValue(new NotFoundError());
    h.comparison.coverage.mockRejectedValue(new NotFoundError());
    h.exporter.export.mockRejectedValue(new NotFoundError());
    const responses = await Promise.all(handlers.map(([, call]) => call()));
    const bodies = await Promise.all(responses.map((r) => r.json()));
    for (const res of responses) expect(res.status).toBe(404);
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });
});

describe('coverage', () => {
  it('returns the coverage for the caller', async () => {
    h.comparison.coverage.mockResolvedValue({ experimentId: ID, iterations: [], groups: [] });
    const res = await coverageRoute.GET(new Request(`${BASE}/coverage`), ctx);
    expect(res.status).toBe(200);
    expect(h.comparison.coverage).toHaveBeenCalledWith('user-1', ID);
  });
});

describe('export', () => {
  it('requires csv or json', async () => {
    for (const query of ['', '?format=xlsx', '?format=CSV']) {
      const res = await exportRoute.GET(new Request(`${BASE}/export${query}`), ctx);
      expect(res.status).toBe(400);
    }
    noServiceCalls();
  });

  it('returns the file as an attachment with safe headers', async () => {
    h.exporter.export.mockResolvedValue({
      format: 'csv',
      contentType: 'text/csv; charset=utf-8',
      filename: `experiment-${ID}.csv`,
      body: 'a,b\r\n',
    });
    const res = await exportRoute.GET(new Request(`${BASE}/export?format=csv`), ctx);
    expect(res.status).toBe(200);
    expect(h.exporter.export).toHaveBeenCalledWith('user-1', ID, 'csv');
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="experiment-${ID}.csv"`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('a,b\r\n');
  });
});
