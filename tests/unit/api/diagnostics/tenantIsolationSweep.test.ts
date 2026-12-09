/// <reference types="vite/client" />
/**
 * Tenant isolation sweep (task 29.5; R29.2, R32.6). Synthetic data only.
 *
 * Every route under app/api/diagnostics runs against the REAL services with an
 * in-memory database. The database holds a resource that belongs to "the owning tenant";
 * the signed-in Facilitator is "the caller". For each route the test sends the
 * foreign resource's id and, separately, an id that does not exist, then asserts:
 *   - the response (status and body) is identical in both cases, and is a 404;
 *   - no database write and no audit entry was made for the foreign id;
 *   - no request was sent to the source system.
 * A completeness check fails if a route file is added without a case here.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  user: { id: '00000000-0000-4000-8000-000000000900' } as { id: string } | null,
}));

vi.mock('@/lib/diagnostics/flag', () => ({
  isDiagnosticsEnabled: () => true,
  isExperimentsEnabled: () => true,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}));
vi.mock('@/lib/db/client', async () => ({
  prisma: (await import('./support/fakePrisma')).fakeDb.client,
}));

import { fakeDb } from './support/fakePrisma';

const modules = import.meta.glob('/app/api/diagnostics/**/route.ts');

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ACTOR = uuid(900);
const OWNER = uuid(901);
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

interface Ids {
  connection: string;
  scope: string;
  job: string;
  snapshot: string;
  experiment: string;
  backfill: string;
  pending: string;
}
const FOREIGN: Ids = {
  connection: uuid(1),
  scope: uuid(2),
  job: uuid(3),
  snapshot: uuid(4),
  experiment: uuid(5),
  backfill: uuid(6),
  pending: uuid(7),
};
const MISSING: Ids = {
  connection: uuid(101),
  scope: uuid(102),
  job: uuid(103),
  snapshot: uuid(104),
  experiment: uuid(105),
  backfill: uuid(106),
  pending: uuid(107),
};

function seed(): Record<string, Record<string, unknown>[]> {
  const future = new Date('2099-01-01T00:00:00.000Z');
  const past = new Date('2026-01-01T00:00:00.000Z');
  return {
    diagnosticsConnection: [
      {
        id: FOREIGN.connection,
        tenantKey: OWNER,
        userId: OWNER,
        isDeleted: false,
        status: 'active',
        authType: 'api_token',
        siteId: 'https://synthetic.atlassian.net',
        siteUrl: 'https://synthetic.atlassian.net',
        siteName: 'Synthetic site',
        credentials: { v: 1 },
      },
    ],
    connectionScope: [
      {
        id: FOREIGN.scope,
        tenantKey: OWNER,
        connectionId: FOREIGN.connection,
        scopeId: '919',
        scopeName: 'Synthetic board',
        teamId: uuid(50),
        isDeleted: false,
        createdAt: past,
        updatedAt: past,
      },
    ],
    teamConfigurationVersion: [
      { id: uuid(20), tenantKey: OWNER, connectionScopeId: FOREIGN.scope, version: 1, isDeleted: false },
    ],
    extractionJob: [
      {
        id: FOREIGN.job,
        tenantKey: OWNER,
        connectionId: FOREIGN.connection,
        connectionScopeId: FOREIGN.scope,
        state: 'running',
        phase: 'SEARCH',
      },
    ],
    evidenceSnapshot: [
      {
        id: FOREIGN.snapshot,
        tenantKey: OWNER,
        connectionScopeId: FOREIGN.scope,
        status: 'published',
        frozen: true,
        revision: 1,
      },
    ],
    snapshotWorkItem: [{ id: uuid(30), tenantKey: OWNER, snapshotId: FOREIGN.snapshot, sourceId: '10001' }],
    snapshotAnnotation: [{ id: uuid(31), tenantKey: OWNER, snapshotId: FOREIGN.snapshot, text: 'private' }],
    flowExperiment: [
      { id: FOREIGN.experiment, tenantKey: OWNER, connectionScopeId: FOREIGN.scope, isDeleted: false, status: 'draft' },
    ],
    backfillRun: [{ id: FOREIGN.backfill, tenantKey: OWNER, connectionScopeId: FOREIGN.scope, status: 'running' }],
    oAuthState: [
      {
        id: FOREIGN.pending,
        tenantKey: OWNER,
        userId: OWNER,
        stateHash: sha256('foreign-state'),
        nonceHash: sha256('foreign-nonce'),
        usedAt: past,
        expiresAt: future,
        pendingCredential: { v: 1 },
        pendingSites: [{ id: 'site-1', name: 'Synthetic site', url: 'https://synthetic.atlassian.net' }],
      },
    ],
  };
}

const config = {
  schema: 1,
  scopeId: '919',
  statuses: { s1: { name: 'To Do' }, s2: { name: 'In Progress' }, s3: { name: 'Done' } },
  sets: { not_started: ['s1'], active: ['s2'], testing: [], blocked: [], terminal: ['s3'], cancelled: [] },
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

interface Call {
  url: string;
  method?: string;
  body?: unknown;
  params?: Record<string, string>;
}
interface Case {
  /** Route file, relative to app/api/diagnostics, without `/route.ts`. */
  route: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** `list` routes answer 200 with no foreign data instead of a 404. */
  kind?: 'list' | 'oauth-callback';
  call: (ids: Ids) => Call;
}

const B = 'https://app.example.com/api/diagnostics';
const CASES: Case[] = [
  { route: 'connections', method: 'GET', kind: 'list', call: () => ({ url: `${B}/connections` }) },
  {
    route: 'connections/[connectionId]',
    method: 'GET',
    call: (i) => ({ url: `${B}/connections/${i.connection}`, params: { connectionId: i.connection } }),
  },
  {
    route: 'connections/[connectionId]',
    method: 'DELETE',
    call: (i) => ({ url: `${B}/connections/${i.connection}`, params: { connectionId: i.connection } }),
  },
  {
    route: 'connections/[connectionId]/health',
    method: 'POST',
    call: (i) => ({ url: `${B}/connections/${i.connection}/health`, params: { connectionId: i.connection } }),
  },
  {
    route: 'connections/[connectionId]/scopes',
    method: 'GET',
    call: (i) => ({ url: `${B}/connections/${i.connection}/scopes`, params: { connectionId: i.connection } }),
  },
  { route: 'connection-scopes', method: 'GET', kind: 'list', call: () => ({ url: `${B}/connection-scopes` }) },
  {
    route: 'connection-scopes',
    method: 'POST',
    call: (i) => ({ url: `${B}/connection-scopes`, body: { connectionId: i.connection, scopeId: '919', teamId: uuid(50) } }),
  },
  {
    route: 'connection-scopes/[id]',
    method: 'DELETE',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}`, params: { id: i.scope } }),
  },
  {
    route: 'connection-scopes/[id]/configuration',
    method: 'GET',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/configuration`, params: { id: i.scope } }),
  },
  {
    route: 'connection-scopes/[id]/configuration',
    method: 'POST',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/configuration`, params: { id: i.scope }, body: { baseVersion: 1, config } }),
  },
  {
    route: 'connection-scopes/[id]/definitions',
    method: 'GET',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/definitions`, params: { id: i.scope } }),
  },
  {
    route: 'connection-scopes/[id]/definitions',
    method: 'PUT',
    call: (i) => ({
      url: `${B}/connection-scopes/${i.scope}/definitions`,
      params: { id: i.scope },
      body: { baseVersion: 1, definitions: { deliveryItemTypes: ['Story'] } },
    }),
  },
  {
    route: 'connection-scopes/[id]/iterations',
    method: 'GET',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/iterations`, params: { id: i.scope } }),
  },
  {
    route: 'connection-scopes/[id]/mapping-proposal',
    method: 'GET',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/mapping-proposal`, params: { id: i.scope } }),
  },
  {
    route: 'connection-scopes/[id]/refresh',
    method: 'POST',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/refresh`, params: { id: i.scope }, body: { iterationId: '5001' } }),
  },
  {
    route: 'connection-scopes/[id]/resolved-thresholds',
    method: 'GET',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/resolved-thresholds`, params: { id: i.scope } }),
  },
  {
    route: 'connection-scopes/[id]/snapshots',
    method: 'GET',
    call: (i) => ({ url: `${B}/connection-scopes/${i.scope}/snapshots`, params: { id: i.scope } }),
  },
  {
    route: 'jobs/[jobId]',
    method: 'GET',
    call: (i) => ({ url: `${B}/jobs/${i.job}`, params: { jobId: i.job } }),
  },
  {
    route: 'jobs/[jobId]/step',
    method: 'POST',
    call: (i) => ({ url: `${B}/jobs/${i.job}/step`, params: { jobId: i.job }, body: {} }),
  },
  {
    route: 'jobs/[jobId]/cancel',
    method: 'POST',
    call: (i) => ({ url: `${B}/jobs/${i.job}/cancel`, params: { jobId: i.job }, body: {} }),
  },
  {
    route: 'snapshots/[snapshotId]',
    method: 'GET',
    call: (i) => ({ url: `${B}/snapshots/${i.snapshot}`, params: { snapshotId: i.snapshot } }),
  },
  {
    route: 'snapshots/[snapshotId]/annotations',
    method: 'GET',
    call: (i) => ({ url: `${B}/snapshots/${i.snapshot}/annotations`, params: { snapshotId: i.snapshot } }),
  },
  {
    route: 'snapshots/[snapshotId]/annotations',
    method: 'POST',
    call: (i) => ({
      url: `${B}/snapshots/${i.snapshot}/annotations`,
      params: { snapshotId: i.snapshot },
      body: { text: 'a note' },
    }),
  },
  {
    route: 'snapshots/[snapshotId]/items/[sourceId]',
    method: 'GET',
    call: (i) => ({
      url: `${B}/snapshots/${i.snapshot}/items/10001?prepare=true`,
      params: { snapshotId: i.snapshot, sourceId: '10001' },
    }),
  },
  {
    route: 'snapshots/[snapshotId]/restage',
    method: 'POST',
    call: (i) => ({ url: `${B}/snapshots/${i.snapshot}/restage`, params: { snapshotId: i.snapshot }, body: {} }),
  },
  { route: 'experiments', method: 'GET', kind: 'list', call: () => ({ url: `${B}/experiments` }) },
  {
    route: 'experiments',
    method: 'POST',
    call: (i) => ({ url: `${B}/experiments`, body: { connectionScopeId: i.scope, name: 'Synthetic experiment' } }),
  },
  {
    route: 'experiments/[id]',
    method: 'GET',
    call: (i) => ({ url: `${B}/experiments/${i.experiment}`, params: { id: i.experiment } }),
  },
  {
    route: 'experiments/[id]',
    method: 'PATCH',
    call: (i) => ({ url: `${B}/experiments/${i.experiment}`, params: { id: i.experiment }, body: { name: 'Renamed' } }),
  },
  {
    route: 'experiments/[id]',
    method: 'DELETE',
    call: (i) => ({ url: `${B}/experiments/${i.experiment}`, params: { id: i.experiment } }),
  },
  {
    route: 'experiments/[id]/iterations',
    method: 'PUT',
    call: (i) => ({
      url: `${B}/experiments/${i.experiment}/iterations`,
      params: { id: i.experiment },
      body: { assignments: [{ iterationId: '5001', period: 'baseline' }] },
    }),
  },
  {
    route: 'experiments/[id]/discussion-retro',
    method: 'POST',
    call: (i) => ({
      url: `${B}/experiments/${i.experiment}/discussion-retro`,
      params: { id: i.experiment },
      body: {
        iterationId: '5001',
        sprintName: 'Sprint A',
        categories: [{ category: 'Carryover', ticketKeys: ['TST-1'] }],
      },
    }),
  },
  {
    route: 'experiments/[id]/comparison',
    method: 'GET',
    call: (i) => ({ url: `${B}/experiments/${i.experiment}/comparison`, params: { id: i.experiment } }),
  },
  {
    route: 'experiments/[id]/coverage',
    method: 'GET',
    call: (i) => ({ url: `${B}/experiments/${i.experiment}/coverage`, params: { id: i.experiment } }),
  },
  {
    route: 'experiments/[id]/export',
    method: 'GET',
    call: (i) => ({ url: `${B}/experiments/${i.experiment}/export?format=csv`, params: { id: i.experiment } }),
  },
  {
    route: 'backfills',
    method: 'POST',
    call: (i) => ({ url: `${B}/backfills`, body: { connectionScopeId: i.scope, iterationIds: ['5001'] } }),
  },
  {
    route: 'backfills/estimate',
    method: 'POST',
    call: (i) => ({ url: `${B}/backfills/estimate`, body: { connectionScopeId: i.scope, iterationIds: ['5001'] } }),
  },
  {
    route: 'backfills/[id]',
    method: 'GET',
    call: (i) => ({ url: `${B}/backfills/${i.backfill}`, params: { id: i.backfill } }),
  },
  {
    route: 'backfills/[id]/step',
    method: 'POST',
    call: (i) => ({ url: `${B}/backfills/${i.backfill}/step`, params: { id: i.backfill }, body: {} }),
  },
  {
    route: 'backfills/[id]/cancel',
    method: 'POST',
    call: (i) => ({ url: `${B}/backfills/${i.backfill}/cancel`, params: { id: i.backfill }, body: {} }),
  },
  {
    route: 'oauth/pending',
    method: 'GET',
    call: (i) => ({ url: `${B}/oauth/pending?pendingId=${i.pending}` }),
  },
  {
    route: 'oauth/select-site',
    method: 'POST',
    call: (i) => ({ url: `${B}/oauth/select-site`, body: { pendingId: i.pending, siteId: 'site-1' } }),
  },
  {
    route: 'oauth/callback',
    method: 'GET',
    kind: 'oauth-callback',
    // `connection` carries the state value: the foreign one, or one never issued.
    call: (i) => ({
      url: `${B}/oauth/callback?code=synthetic-code&state=${i === FOREIGN ? 'foreign-state' : 'unknown-state'}`,
    }),
  },
];

/** Routes that take no tenant resource at all (they act only for the caller). */
const NO_RESOURCE_ROUTES = new Set(['connections|POST', 'oauth/start|GET']);

function toRequest(method: string, call: Call): Request {
  const hasBody = call.body !== undefined;
  return new Request(call.url, {
    method,
    headers: hasBody || method === 'POST' ? { 'content-type': 'application/json' } : {},
    ...(hasBody ? { body: JSON.stringify(call.body) } : {}),
  });
}

async function invoke(testCase: Case, ids: Ids): Promise<{ status: number; text: string; location: string | null }> {
  const loader = modules[`/app/api/diagnostics/${testCase.route}/route.ts`];
  if (!loader) throw new Error(`no route module for ${testCase.route}`);
  const mod = (await loader()) as Record<string, (r: Request, c: unknown) => Promise<Response>>;
  const call = testCase.call(ids);
  const res = await mod[testCase.method]!(toRequest(testCase.method, call), { params: call.params ?? {} });
  return { status: res.status, text: await res.text(), location: res.headers.get('location') };
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  h.user = { id: ACTOR };
  fakeDb.reset(seed());
  fetchSpy = vi.fn(async () => {
    throw new Error('no source request is expected');
  });
  vi.stubGlobal('fetch', fetchSpy);
  // The retro route is also gated by the retro flag; turn it on so the sweep exercises the service.
  vi.stubEnv('NEXT_PUBLIC_RETRO_ENABLED', 'true');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('diagnostics tenant isolation sweep', () => {
  it('has a case for every route file and method', async () => {
    const covered = new Set(CASES.map((c) => `${c.route}|${c.method}`));
    const missing: string[] = [];
    for (const [path, loader] of Object.entries(modules)) {
      const route = path.replace('/app/api/diagnostics/', '').replace('/route.ts', '');
      const mod = (await loader()) as Record<string, unknown>;
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const key = `${route}|${method}`;
        if (typeof mod[method] === 'function' && !covered.has(key) && !NO_RESOURCE_ROUTES.has(key)) {
          missing.push(key);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  const resourceCases = CASES.filter((c) => c.kind === undefined);

  it.each(resourceCases.map((c) => [`${c.method} ${c.route}`, c] as const))(
    '%s: a foreign id is the same 404 as a missing id, with no write',
    async (_name, testCase) => {
      fakeDb.reset(seed());
      const foreign = await invoke(testCase, FOREIGN);
      const foreignWrites = [...fakeDb.writes];
      const foreignRaw = fakeDb.rawStatements.filter((s) => /^\s*(UPDATE|INSERT|DELETE)/i.test(s.sql));

      fakeDb.reset(seed());
      const missing = await invoke(testCase, MISSING);

      expect(foreign.status).toBe(404);
      expect(foreign.status).toBe(missing.status);
      expect(foreign.text).toBe(missing.text);
      expect(JSON.parse(foreign.text)).toEqual({
        error: { code: 'NOT_FOUND', message: 'Resource not found' },
      });
      expect(foreignWrites).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      // A guarded raw statement may be issued, but only for the caller's tenant.
      for (const statement of foreignRaw) {
        expect(statement.values).toContain(ACTOR);
        expect(statement.values).not.toContain(OWNER);
      }
    },
  );

  it.each(CASES.filter((c) => c.kind === 'list').map((c) => [`${c.method} ${c.route}`, c] as const))(
    '%s: lists nothing that belongs to another tenant',
    async (_name, testCase) => {
      const res = await invoke(testCase, FOREIGN);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual([]);
      expect(res.text).not.toContain(OWNER);
      expect(fakeDb.writes).toEqual([]);
    },
  );

  it('oauth callback: another tenant\'s state is rejected like an unknown state and is not consumed', async () => {
    const testCase = CASES.find((c) => c.kind === 'oauth-callback')!;
    const foreign = await invoke(testCase, FOREIGN);
    const foreignWrites = fakeDb.writes.filter((w) => w.model !== 'auditLog');
    const foreignOAuthRow = fakeDb.tables.oAuthState?.find((r) => r.id === FOREIGN.pending);

    fakeDb.reset(seed());
    const unknown = await invoke(testCase, MISSING);

    expect(foreign.status).toBe(302);
    expect(foreign.location).toBe(unknown.location);
    expect(new URL(foreign.location ?? '').searchParams.get('result')).toBe('rejected');
    expect(foreignWrites).toEqual([]);
    expect(foreignOAuthRow?.usedAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
  });

  it('a 401 for an unauthenticated caller touches nothing', async () => {
    h.user = null;
    const testCase = CASES.find((c) => c.route === 'connection-scopes/[id]/snapshots')!;
    const res = await invoke(testCase, FOREIGN);
    expect(res.status).toBe(401);
    expect(fakeDb.writes).toEqual([]);
    expect(fakeDb.rawStatements).toEqual([]);
  });
});
