/**
 * Route tests for the Milestone 3 snapshot routes (tasks 21.3, 21.5, 21.6).
 * Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  diagnosticsOn: true,
  user: { id: 'user-1' } as { id: string } | null,
  snapshots: { list: vi.fn(), itemDetail: vi.fn(), annotate: vi.fn(), listAnnotations: vi.fn() },
  discovery: { listIterations: vi.fn() },
}));

vi.mock('@/lib/diagnostics/flag', () => ({
  isDiagnosticsEnabled: () => h.diagnosticsOn,
  isExperimentsEnabled: () => true,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
vi.mock('@/lib/services', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services')>();
  return { ...actual, snapshotService: h.snapshots, discoveryService: h.discovery };
});

import { GET as listGET } from '@/app/api/diagnostics/connection-scopes/[id]/snapshots/route';
import { GET as itemGET } from '@/app/api/diagnostics/snapshots/[snapshotId]/items/[sourceId]/route';
import { POST as annotatePOST, GET as annotationsGET } from '@/app/api/diagnostics/snapshots/[snapshotId]/annotations/route';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { AnnotationsUnavailableError } from '@/lib/services/snapshotService';

const ID = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const base = 'https://app.example.com/api/diagnostics';

function post(body: unknown, contentType = 'application/json') {
  return new Request(`${base}/snapshots/${ID}/annotations`, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  h.diagnosticsOn = true;
  h.user = { id: 'user-1' };
  for (const fn of [...Object.values(h.snapshots), ...Object.values(h.discovery)]) fn.mockReset();
});

describe('GET connection-scopes/[id]/snapshots', () => {
  const ctx = { params: { id: ID } };
  const stored = (n: number) => ({
    snapshots: Array.from({ length: n }, (_, i) => ({ id: `s${i}` })),
    gapsAvailable: false,
  });

  it('is 404 with the flag off and 401 when unauthenticated', async () => {
    h.diagnosticsOn = false;
    expect((await listGET(new Request(`${base}/connection-scopes/${ID}/snapshots`), ctx)).status).toBe(404);
    h.diagnosticsOn = true;
    h.user = null;
    expect((await listGET(new Request(`${base}/connection-scopes/${ID}/snapshots`), ctx)).status).toBe(401);
    expect(h.snapshots.list).not.toHaveBeenCalled();
  });

  it('rejects a malformed id before any service call', async () => {
    const res = await listGET(new Request(`${base}/x`), { params: { id: 'nope' } });
    expect(res.status).toBe(400);
    expect(h.snapshots.list).not.toHaveBeenCalled();
  });

  it('returns the identical 404 for a foreign scope and makes no source request', async () => {
    h.snapshots.list.mockRejectedValue(new NotFoundError());
    const res = await listGET(new Request(`${base}/connection-scopes/${ID}/snapshots`), ctx);
    expect(res.status).toBe(404);
    expect(h.discovery.listIterations).not.toHaveBeenCalled();
  });

  it('still lists snapshots when the iteration source is unavailable (gaps unknown)', async () => {
    h.snapshots.list.mockResolvedValue(stored(2));
    h.discovery.listIterations.mockRejectedValue(new Error('unreachable'));
    const res = await listGET(new Request(`${base}/connection-scopes/${ID}/snapshots`), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ gapsAvailable: false });
  });

  it('derives gaps through the service when closed iterations load', async () => {
    h.snapshots.list.mockResolvedValueOnce(stored(2)).mockResolvedValueOnce({ snapshots: [], gapsAvailable: true });
    h.discovery.listIterations.mockResolvedValue([]);
    const res = await listGET(new Request(`${base}/connection-scopes/${ID}/snapshots`), ctx);
    expect((await res.json()).gapsAvailable).toBe(true);
    expect(h.snapshots.list).toHaveBeenLastCalledWith('user-1', ID, []);
  });
});

describe('GET snapshots/[snapshotId]/items/[sourceId]', () => {
  const ctx = { params: { snapshotId: ID, sourceId: '10001' } };

  it('passes prepare=false by default and prepare=true only when asked', async () => {
    h.snapshots.itemDetail.mockResolvedValue({ sourceId: '10001' });
    await itemGET(new Request(`${base}/snapshots/${ID}/items/10001`), ctx);
    await itemGET(new Request(`${base}/snapshots/${ID}/items/10001?prepare=true`), ctx);
    expect(h.snapshots.itemDetail.mock.calls.map((c) => c[3])).toEqual([{ prepare: false }, { prepare: true }]);
    expect(h.snapshots.itemDetail.mock.calls[0]![0]).toBe('user-1');
  });

  it('rejects an invalid prepare value without calling the service', async () => {
    const res = await itemGET(new Request(`${base}/snapshots/${ID}/items/10001?prepare=yes`), ctx);
    expect(res.status).toBe(400);
    expect(h.snapshots.itemDetail).not.toHaveBeenCalled();
  });

  it('is the identical 404 for a foreign snapshot', async () => {
    h.snapshots.itemDetail.mockRejectedValue(new NotFoundError());
    const res = await itemGET(new Request(`${base}/snapshots/${ID}/items/10001?prepare=true`), ctx);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toMatch(/displayName|assignee/);
  });
});

describe('annotations routes', () => {
  const ctx = { params: { snapshotId: ID } };

  it('creates an annotation with 201 and trims the text', async () => {
    h.snapshots.annotate.mockResolvedValue({ id: 'a1', snapshotId: ID, text: 'note', createdAt: '2026-01-01T00:00:00.000Z' });
    const res = await annotatePOST(post({ text: '  note  ' }), ctx);
    expect(res.status).toBe(201);
    expect(h.snapshots.annotate).toHaveBeenCalledWith('user-1', ID, 'note');
  });

  it('validates the body before the service (empty, too long, wrong type, bad JSON)', async () => {
    for (const body of [{ text: '   ' }, { text: 'x'.repeat(2001) }, { text: 5 }, 'not json']) {
      expect((await annotatePOST(post(body), ctx)).status).toBe(400);
    }
    expect((await annotatePOST(post({ text: 'ok' }, 'text/plain'), ctx)).status).toBe(415);
    expect(h.snapshots.annotate).not.toHaveBeenCalled();
  });

  it('is the identical 404 for a foreign snapshot', async () => {
    h.snapshots.annotate.mockRejectedValue(new NotFoundError());
    expect((await annotatePOST(post({ text: 'x' }), ctx)).status).toBe(404);
  });

  it('answers 503 ANNOTATIONS_UNAVAILABLE until the table exists', async () => {
    h.snapshots.annotate.mockRejectedValue(new AnnotationsUnavailableError());
    const res = await annotatePOST(post({ text: 'x' }), ctx);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('ANNOTATIONS_UNAVAILABLE');
    h.snapshots.listAnnotations.mockRejectedValue(new AnnotationsUnavailableError());
    expect((await annotationsGET(new Request(`${base}/snapshots/${ID}/annotations`), ctx)).status).toBe(503);
  });
});
