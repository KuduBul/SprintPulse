/**
 * Route contract for POST /api/diagnostics/experiments/[id]/discussion-retro.
 * The service is mocked; the HTTP contract and the data policy are pinned here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  diagnosticsOn: true,
  experimentsOn: true,
  retroOn: true,
  user: { id: 'user-1' } as { id: string } | null,
  create: vi.fn(),
}));

vi.mock('@/lib/diagnostics/flag', () => ({
  isDiagnosticsEnabled: () => h.diagnosticsOn,
  isExperimentsEnabled: () => h.experimentsOn,
}));
vi.mock('@/lib/featureFlags', () => ({ isRetroEnabled: () => h.retroOn, RETRO_ENABLED: true }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: h.user }, error: null }) } }),
}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
vi.mock('@/lib/services/discussionRetroService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/discussionRetroService')>();
  return { ...actual, discussionRetroService: { createFromSignals: h.create } };
});

import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { TeamNotOwnedError } from '@/lib/services/discussionRetroService';
import * as route from '@/app/api/diagnostics/experiments/[id]/discussion-retro/route';

const EXP_ID = '11111111-1111-4111-8111-111111111111';
const BODY = {
  iterationId: 'it-2',
  sprintName: 'Sprint B',
  categories: [{ category: 'Carryover', ticketKeys: ['TST-1', 'TST-1', 'TST-2'] }],
};

function call(body: unknown, init: { id?: string; contentType?: string | null } = {}) {
  const headers: Record<string, string> = {};
  if (init.contentType !== null) headers['content-type'] = init.contentType ?? 'application/json';
  return route.POST(
    new Request('http://localhost/api/x', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: { id: init.id ?? EXP_ID } } as never,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  h.diagnosticsOn = h.experimentsOn = h.retroOn = true;
  h.user = { id: 'user-1' };
  h.create.mockResolvedValue({ pollId: 'p', boardId: 'b', accessToken: 't', title: 'T', laneCount: 1, cardCount: 2 });
});
afterEach(() => vi.restoreAllMocks());

describe('POST discussion-retro', () => {
  it.each(['diagnosticsOn', 'experimentsOn', 'retroOn'] as const)('is a 404 before auth, Zod or the service when %s is off', async (flag) => {
    h[flag] = false;
    h.user = null;
    const res = await call({ not: 'valid' });
    expect(res.status).toBe(404);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('is 401 when signed out', async () => {
    h.user = null;
    expect((await call(BODY)).status).toBe(401);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates the board from a valid body, de-duplicating keys', async () => {
    const res = await call(BODY);
    expect(res.status).toBe(201);
    expect(h.create).toHaveBeenCalledWith('user-1', EXP_ID, {
      iterationId: 'it-2',
      sprintName: 'Sprint B',
      categories: [{ category: 'Carryover', ticketKeys: ['TST-1', 'TST-2'] }],
    });
  });

  it.each([
    ['observation at top level', { ...BODY, observation: 'free text' }],
    ['evidence at top level', { ...BODY, evidence: 'free text' }],
    ['question inside a category', { ...BODY, categories: [{ ...BODY.categories[0], question: 'Why?' }] }],
    ['raw category text', { ...BODY, categories: [{ category: 'carry over (raw)', ticketKeys: ['TST-1'] }] }],
    ['text inside ticketKeys', { ...BODY, categories: [{ category: 'Carryover', ticketKeys: ['TST-1 plus some comment'] }] }],
  ])('rejects extra text: %s (400, nothing created)', async (_name, body) => {
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('does not echo submitted text back in the error body', async () => {
    const res = await call({ ...BODY, observation: 'ECHO-SENTINEL-5521' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain('ECHO-SENTINEL-5521');
  });

  it('rejects a bad id, a non-JSON content type and invalid JSON', async () => {
    expect((await call(BODY, { id: 'nope' })).status).toBe(400);
    expect((await call(BODY, { contentType: 'text/plain' })).status).toBe(415);
    expect((await call('{not json')).status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('maps a foreign experiment to the generic 404 and an unowned team to 403', async () => {
    h.create.mockRejectedValueOnce(new NotFoundError());
    expect((await call(BODY)).status).toBe(404);
    h.create.mockRejectedValueOnce(new TeamNotOwnedError());
    expect((await call(BODY)).status).toBe(403);
  });
});
