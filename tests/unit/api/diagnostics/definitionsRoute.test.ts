/**
 * Route tests for GET/PUT /api/diagnostics/connection-scopes/[id]/definitions
 * (flow-experiment-support task 11.2). Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  diagnosticsOn: true,
  experimentsOn: true,
  user: { id: 'user-1' } as { id: string } | null,
  svc: { current: vi.fn(), save: vi.fn() },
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
vi.mock('@/lib/services/configurationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/configurationService')>();
  return { ...actual, configurationService: h.svc };
});

import { ConfigConflictError } from '@/lib/services/configurationService';
import { GET, PUT } from '@/app/api/diagnostics/connection-scopes/[id]/definitions/route';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';

const ID = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const URL_ = `https://app.example.com/api/diagnostics/connection-scopes/${ID}/definitions`;
const ctx = { params: { id: ID } };

const config = {
  schema: 1,
  scopeId: 'SCOPE-1',
  statuses: { 's-todo': { name: 'To Do' }, 's-active': { name: 'In Progress' }, 's-done': { name: 'Done' } },
  sets: {
    not_started: ['s-todo'],
    active: ['s-active'],
    testing: [],
    blocked: [],
    terminal: ['s-done'],
    cancelled: [],
  },
  stageRanks: { not_started: 0, active: 10, blocked: 10, testing: 20, terminal: 30 },
  backwardOverrides: [],
  timezone: 'UTC',
  holidays: [],
  workingWeekdays: [1, 2, 3, 4, 5],
  thresholds: {},
  blockingMergeToleranceMinutes: 60,
  minSampleSize: 3,
  minCompleteness: 0.8,
  percentileMinSampleSize: 10,
  asOfOffsetMinutes: 0,
  scopeOverloadEnabled: false,
  iterationFieldId: null,
  blockingFieldId: null,
  deliveryItemTypes: ['Story'],
};
const dto = { connectionScopeId: ID, version: 4, config, createdBy: 'user-1', createdAt: '2026-01-01T00:00:00.000Z' };

function put(body: unknown, contentType = 'application/json') {
  return new Request(URL_, {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  h.diagnosticsOn = true;
  h.experimentsOn = true;
  h.user = { id: 'user-1' };
  h.svc.current.mockReset().mockResolvedValue(dto);
  h.svc.save.mockReset().mockImplementation(async (_u, _s, baseVersion, input) => ({
    ...dto,
    version: baseVersion + 1,
    config: input,
  }));
});

describe('flags', () => {
  it('is 404 with no service call when either flag is off', async () => {
    for (const flags of [
      { diagnosticsOn: false, experimentsOn: true },
      { diagnosticsOn: true, experimentsOn: false },
    ]) {
      Object.assign(h, flags);
      const responses = [
        await GET(new Request(URL_), ctx),
        await PUT(put({ baseVersion: 4, definitions: {} }), ctx),
      ];
      expect(responses.map((r) => r.status)).toEqual([404, 404]);
    }
    expect(h.svc.current).not.toHaveBeenCalled();
    expect(h.svc.save).not.toHaveBeenCalled();
  });

  it('is 404 for an unauthenticated caller when the experiments flag is off (flag before auth)', async () => {
    h.experimentsOn = false;
    h.user = null;
    expect((await GET(new Request(URL_), ctx)).status).toBe(404);
  });

  it('is 401 for an unauthenticated caller when both flags are on', async () => {
    h.user = null;
    expect((await GET(new Request(URL_), ctx)).status).toBe(401);
    expect(h.svc.current).not.toHaveBeenCalled();
  });
});

describe('GET', () => {
  it('returns the definitions group and the board statuses with a stage hint', async () => {
    const res = await GET(new Request(URL_), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.version).toBe(4);
    expect(body.definitions).toEqual({ deliveryItemTypes: ['Story'] });
    expect(body.statuses).toEqual([
      { id: 's-done', name: 'Done', stage: 'terminal' },
      { id: 's-active', name: 'In Progress', stage: 'active' },
      { id: 's-todo', name: 'To Do', stage: 'not_started' },
    ]);
  });

  it('is the generic 404 for a missing or foreign scope', async () => {
    h.svc.current.mockRejectedValue(new NotFoundError());
    const res = await GET(new Request(URL_), ctx);
    expect(res.status).toBe(404);
  });

  it('rejects a non-uuid id before the service', async () => {
    const res = await GET(new Request(URL_), { params: { id: 'not-a-uuid' } });
    expect(res.status).toBe(400);
    expect(h.svc.current).not.toHaveBeenCalled();
  });
});

describe('PUT', () => {
  it('saves a new version with the group replaced and the rest of the configuration kept', async () => {
    const res = await PUT(
      put({ baseVersion: 4, definitions: { backlogStatusIds: ['s-todo'], excludedItemTypes: ['Epic'] } }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(h.svc.save).toHaveBeenCalledTimes(1);
    const [userId, scopeId, baseVersion, saved] = h.svc.save.mock.calls[0] ?? [];
    expect([userId, scopeId, baseVersion]).toEqual(['user-1', ID, 4]);
    expect(saved.backlogStatusIds).toEqual(['s-todo']);
    expect(saved.excludedItemTypes).toEqual(['Epic']);
    // The omitted field is cleared; the mapping is untouched.
    expect(saved.deliveryItemTypes).toBeUndefined();
    expect(saved.sets).toEqual(config.sets);
    expect((await res.json()).version).toBe(5);
  });

  it('names the offending field for a backlog status that is also terminal', async () => {
    const res = await PUT(put({ baseVersion: 4, definitions: { backlogStatusIds: ['s-done'] } }), ctx);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details[0].path).toEqual(['backlogStatusIds', 0]);
    expect(body.error.details[0].message).toContain('s-done');
    expect(h.svc.save).not.toHaveBeenCalled();
  });

  it('names the field for a status in both readiness lists', async () => {
    const res = await PUT(
      put({
        baseVersion: 4,
        definitions: { readiness: { readyStatusIds: ['s-active'], notReadyStatusIds: ['s-active'] } },
      }),
      ctx,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.details[0].path).toEqual(['readiness', 'notReadyStatusIds', 0]);
  });

  it('rejects fields outside the Definitions group and bad bodies', async () => {
    const outside = await PUT(put({ baseVersion: 4, definitions: { timezone: 'UTC' } }), ctx);
    expect(outside.status).toBe(400);
    const noBase = await PUT(put({ definitions: {} }), ctx);
    expect(noBase.status).toBe(400);
    const wrongType = await PUT(put({ baseVersion: 4, definitions: {} }, 'text/plain'), ctx);
    expect(wrongType.status).toBeGreaterThanOrEqual(400);
    expect(h.svc.save).not.toHaveBeenCalled();
  });

  it('shows a stale baseVersion as the 409 conflict with the current version', async () => {
    h.svc.save.mockRejectedValue(new ConfigConflictError(6));
    const res = await PUT(put({ baseVersion: 4, definitions: {} }), ctx);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe('CONFIG_CONFLICT');
    expect(body.error.details.currentVersion).toBe(6);
  });
});
describe('retro point', () => {
  const rule = { anchor: 'after_sprint_end', workingDay: 0, time: '09:15' };
  it('round-trips through PUT into the saved configuration and back out of GET', async () => {
    const res = await PUT(put({ baseVersion: 4, definitions: { retroPoint: rule } }), ctx);
    expect(res.status).toBe(200);
    const saved = h.svc.save.mock.calls[0]?.[3];
    expect(saved.retroPoint).toEqual(rule);
    const body = await res.json();
    expect(body.definitions.retroPoint).toEqual(rule);
    expect(body.timezone).toBe('UTC');
    expect(body.workingWeekdays).toEqual([1, 2, 3, 4, 5]);
    expect(body.holidays).toEqual([]);
  });
  it('clears the retro point when the group is saved without it', async () => {
    h.svc.current.mockResolvedValue({ ...dto, config: { ...config, retroPoint: rule } });
    const res = await PUT(put({ baseVersion: 4, definitions: {} }), ctx);
    expect(res.status).toBe(200);
    expect('retroPoint' in h.svc.save.mock.calls[0]?.[3]).toBe(false);
  });
  it('names the field for an invalid time or day', async () => {
    const bad = await PUT(put({ baseVersion: 4, definitions: { retroPoint: { ...rule, time: '9:5' } } }), ctx);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.details[0].path).toEqual(['definitions', 'retroPoint', 'time']);
    const day = await PUT(put({ baseVersion: 4, definitions: { retroPoint: { ...rule, workingDay: 10 } } }), ctx);
    expect(day.status).toBe(400);
    expect(h.svc.save).not.toHaveBeenCalled();
  });
});
