import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';

// In-memory fake of the two tables the refresh/revoke paths touch. No DB, no network.
type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  conns: [] as Row[],
  jobs: [] as Row[],
  /** Every pg_advisory_xact_lock query: template text + bound values. */
  lockQueries: [] as { sql: string; values: unknown[] }[],
}));

vi.mock('@/lib/db/client', () => {
  const same = (a: unknown, b: unknown): boolean => {
    if (a instanceof Date || b instanceof Date) {
      return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
    }
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  };
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      const cur = row[k];
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('equals' in v) return same(cur, v.equals);
        if ('in' in v) return (v.in as unknown[]).includes(cur);
        if ('not' in v) return cur !== v.not;
      }
      return same(cur, v);
    });
  const apply = (r: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      r[k] = v === Prisma.JsonNull || v === Prisma.DbNull ? null : v;
    }
  };
  const diagnosticsConnection = {
    findFirst: async ({ where }: Row) => {
      const hit = db.conns.find((r) => matches(r, where));
      return hit ? structuredClone(hit) : null;
    },
    update: async ({ where, data }: Row) => {
      const r = db.conns.find((x) => x.id === where.id)!;
      apply(r, data);
      return r;
    },
    // Atomic like one SQL UPDATE: JS is single-threaded between awaits.
    updateMany: async ({ where, data }: Row) => {
      const hits = db.conns.filter((r) => matches(r, where));
      hits.forEach((r) => apply(r, data));
      return { count: hits.length };
    },
  };
  const extractionJob = {
    updateMany: async ({ where, data }: Row) => {
      const hits = db.jobs.filter((r) => matches(r, where));
      hits.forEach((r) => apply(r, data));
      return { count: hits.length };
    },
  };
  const client = { diagnosticsConnection, extractionJob } as Row;
  // Transaction-scoped advisory lock: a per-key FIFO mutex held until the
  // transaction callback settles (commit/rollback), like pg_advisory_xact_lock.
  const tails = new Map<string, Promise<void>>();
  client.$transaction = async (fn: (tx: Row) => unknown) => {
    const releases: (() => void)[] = [];
    const tx: Row = {
      ...client,
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        db.lockQueries.push({ sql: strings.join('?'), values });
        const key = String(values[0]);
        const prev = tails.get(key) ?? Promise.resolve();
        let release!: () => void;
        const mine = new Promise<void>((r) => (release = r));
        tails.set(key, prev.then(() => mine));
        releases.push(release);
        await prev;
        return [];
      },
    };
    try {
      return await fn(tx);
    } finally {
      releases.forEach((r) => r());
    }
  };
  return { prisma: client };
});

import {
  createConnectionService,
  ReauthorizationRequiredError,
  toConnectionDTO,
} from '@/lib/services/connectionService';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { createTokenVault } from '@/lib/services/tokenVault';
import { OAuthHttpError, refreshAccessToken } from '@/lib/diagnostics/connectors/jira/oauthClient';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CONN_ID = '33333333-3333-4333-8333-333333333333';
const OLD_ACCESS = 'OLD_ACCESS_TOKEN_PLAINTEXT';
const OLD_REFRESH = 'OLD_REFRESH_TOKEN_PLAINTEXT';
const NEW_ACCESS = 'NEW_ACCESS_TOKEN_PLAINTEXT';
const NEW_REFRESH = 'NEW_REFRESH_TOKEN_PLAINTEXT';
const SECRET = 'CLIENT_SECRET_PLAINTEXT_q';
const SECRETS = [OLD_ACCESS, OLD_REFRESH, NEW_ACCESS, NEW_REFRESH, SECRET];

const NOW = new Date('2025-06-01T12:00:00.000Z');

let activeKid = 'k1';
const vault = createTokenVault(() => ({
  activeKid,
  keys: new Map([
    ['k1', Buffer.alloc(32, 1)],
    ['k2', Buffer.alloc(32, 2)],
  ]),
}));

let fetchFn: ReturnType<typeof vi.fn>;
let auditLog: ReturnType<typeof vi.fn>;
let refreshCalls: number;

function build() {
  return createConnectionService({
    auditLogger: { log: auditLog } as never,
    tokenVault: vault,
    fetch: fetchFn as never,
    now: () => NOW,
    getJiraOAuthEnv: () => ({
      clientId: 'client-id-1',
      clientSecret: SECRET,
      redirectUri: 'https://app.example.com/cb',
    }),
  });
}

function oauthPlain(expiresAt: Date) {
  return JSON.stringify({
    mode: 'oauth',
    cloudId: 'cloud-a',
    accessToken: OLD_ACCESS,
    refreshToken: OLD_REFRESH,
    expiresAt: expiresAt.toISOString(),
  });
}

/** Seeds an OAuth connection that expires `secondsLeft` s after NOW. */
function seed(secondsLeft: number, kid = 'k1'): Row {
  const prev = activeKid;
  activeKid = kid;
  const expiresAt = new Date(NOW.getTime() + secondsLeft * 1000);
  const row: Row = {
    id: CONN_ID,
    tenantKey: TENANT,
    userId: TENANT,
    authType: 'oauth',
    siteId: 'cloud-a',
    siteUrl: 'https://alpha.atlassian.net',
    siteName: 'Alpha',
    status: 'active',
    credentials: vault.encrypt(oauthPlain(expiresAt)),
    tokenExpiresAt: expiresAt,
    grantedScopes: ['offline_access', 'read:jira-work'],
    capabilityReport: null,
    capabilityCheckedAt: null,
    healthStatus: null,
    healthRemediation: null,
    healthCheckedAt: null,
    isDeleted: false,
    revokedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
  activeKid = prev;
  db.conns.push(row);
  return row;
}

function seedJobs() {
  for (const state of ['queued', 'running', 'waiting_rate_limit', 'completed', 'failed']) {
    db.jobs.push({
      id: randomUUID(),
      tenantKey: TENANT,
      connectionId: CONN_ID,
      state,
      waitReason: null,
      resumeAt: null,
    });
  }
}

const tokenResponse = (over: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      access_token: NEW_ACCESS,
      refresh_token: NEW_REFRESH,
      expires_in: 3600,
      ...over,
    }),
    { status: 200 },
  );

const stored = () => JSON.parse(vault.decrypt(db.conns[0]!.credentials));

let logSpies: ReturnType<typeof vi.spyOn>[];

beforeEach(() => {
  db.conns.length = 0;
  db.jobs.length = 0;
  db.lockQueries.length = 0;
  activeKid = 'k1';
  refreshCalls = 0;
  auditLog = vi.fn(async () => undefined);
  fetchFn = vi.fn(async () => {
    refreshCalls += 1;
    return tokenResponse();
  });
  logSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
});

afterEach(() => {
  const logged = JSON.stringify(logSpies.flatMap((s) => s.mock.calls));
  for (const s of SECRETS) expect(logged).not.toContain(s);
  logSpies.forEach((s) => s.mockRestore());
});

describe('OAuth refresh window (R2.7)', () => {
  it.each([
    [59, true],
    [60, true],
    [61, false],
  ])('token with %i s left refreshes=%s', async (secondsLeft, refreshes) => {
    seed(secondsLeft);
    const ctx = await build().getContext(TENANT, CONN_ID);
    expect(fetchFn).toHaveBeenCalledTimes(refreshes ? 1 : 0);
    expect(ctx.credentials).toMatchObject({
      mode: 'oauth',
      accessToken: refreshes ? NEW_ACCESS : OLD_ACCESS,
    });
    if (!refreshes) expect(stored().accessToken).toBe(OLD_ACCESS);
  });

  it('sends a refresh_token grant to the fixed Atlassian URL', async () => {
    seed(10);
    await build().getContext(TENANT, CONN_ID);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://auth.atlassian.com/oauth/token');
    expect(JSON.parse(init.body)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'client-id-1',
      client_secret: SECRET,
      refresh_token: OLD_REFRESH,
    });
    expect(init.signal).toBeDefined();
  });
});

describe('persisting refreshed credentials (R2.7, R3.6)', () => {
  it('stores the NEW rotated refresh token, expiry and scopes, encrypted', async () => {
    seed(10);
    fetchFn.mockImplementation(async () =>
      tokenResponse({ scope: 'offline_access read:jira-work read:jira-user' }),
    );
    await build().getContext(TENANT, CONN_ID);

    const row = db.conns[0]!;
    expect(JSON.stringify(row.credentials)).not.toMatch(/PLAINTEXT/);
    expect(stored()).toMatchObject({ accessToken: NEW_ACCESS, refreshToken: NEW_REFRESH });
    expect(row.tokenExpiresAt.getTime()).toBe(NOW.getTime() + 3600_000);
    expect(stored().expiresAt).toBe(new Date(NOW.getTime() + 3600_000).toISOString());
    expect(row.grantedScopes).toEqual(['offline_access', 'read:jira-work', 'read:jira-user']);
  });

  it('keeps the previous scopes and refresh token when the response omits them', async () => {
    seed(10);
    fetchFn.mockImplementation(async () => tokenResponse({ refresh_token: undefined }));
    await build().getContext(TENANT, CONN_ID);
    expect(db.conns[0]!.grantedScopes).toEqual(['offline_access', 'read:jira-work']);
    expect(stored().refreshToken).toBe(OLD_REFRESH);
  });

  it('re-encrypts a refreshed credential under the ACTIVE kid', async () => {
    seed(10, 'k1');
    activeKid = 'k2';
    await build().getContext(TENANT, CONN_ID);
    expect(db.conns[0]!.credentials.kid).toBe('k2');
    expect(stored().refreshToken).toBe(NEW_REFRESH);
  });

  it('re-encrypts a still-valid credential read under an older kid, without a refresh', async () => {
    seed(3600, 'k1');
    const before = db.conns[0]!.tokenExpiresAt;
    activeKid = 'k2';
    const ctx = await build().getContext(TENANT, CONN_ID);

    expect(fetchFn).not.toHaveBeenCalled();
    expect(db.conns[0]!.credentials.kid).toBe('k2');
    expect(stored()).toMatchObject({ accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH });
    expect(db.conns[0]!.tokenExpiresAt).toBe(before);
    expect(ctx.credentials).toMatchObject({ accessToken: OLD_ACCESS });
  });

  it('does not rewrite a credential already under the active kid', async () => {
    seed(3600, 'k1');
    const envelope = db.conns[0]!.credentials;
    await build().getContext(TENANT, CONN_ID);
    expect(db.conns[0]!.credentials).toBe(envelope);
  });
});

describe('concurrent refresh (serialized per connection)', () => {
  it('issues the advisory lock with a parameterised connection id', async () => {
    seed(10);
    await build().getContext(TENANT, CONN_ID);
    expect(db.lockQueries).toHaveLength(1);
    const [q] = db.lockQueries;
    expect(q!.sql).toContain('pg_advisory_xact_lock(hashtext(?))');
    expect(q!.sql).not.toContain(CONN_ID);
    expect(q!.values).toEqual([CONN_ID]);
  });

  it('makes exactly ONE Atlassian call; the second caller adopts the fresh credentials', async () => {
    seed(10);
    let n = 0;
    fetchFn.mockImplementation(async () => {
      n += 1;
      await new Promise((r) => setTimeout(r, 5));
      return tokenResponse({ access_token: `ACCESS_${n}`, refresh_token: `REFRESH_${n}` });
    });
    const svc = build();
    const [a, b] = await Promise.all([
      svc.getContext(TENANT, CONN_ID),
      svc.getContext(TENANT, CONN_ID),
    ]);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(db.lockQueries).toHaveLength(2);
    expect(stored()).toMatchObject({ accessToken: 'ACCESS_1', refreshToken: 'REFRESH_1' });
    expect(a.credentials).toMatchObject({ accessToken: 'ACCESS_1', refreshToken: 'REFRESH_1' });
    expect(b.credentials).toMatchObject({ accessToken: 'ACCESS_1', refreshToken: 'REFRESH_1' });
  });

  it('serializes many callers into a single refresh', async () => {
    seed(10);
    const svc = build();
    const ctxs = await Promise.all(
      Array.from({ length: 5 }, () => svc.getContext(TENANT, CONN_ID)),
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    for (const c of ctxs) expect(c.credentials).toMatchObject({ accessToken: NEW_ACCESS });
  });

  it('on invalid_grant the first caller marks reauth; waiting callers send nothing', async () => {
    seed(10);
    seedJobs();
    fetchFn.mockImplementation(async () => {
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 403 });
    });
    const svc = build();
    const results = await Promise.allSettled([
      svc.getContext(TENANT, CONN_ID),
      svc.getContext(TENANT, CONN_ID),
    ]);
    for (const r of results) {
      expect(r.status).toBe('rejected');
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ReauthorizationRequiredError);
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(db.conns[0]!.status).toBe('reauthorization_required');
    expect(auditLog).toHaveBeenCalledTimes(1);
  });
});

describe('invalid_grant (R2.8)', () => {
  const rejectRefresh = () =>
    fetchFn.mockImplementation(async () => {
      refreshCalls += 1;
      return new Response(
        JSON.stringify({ error: 'invalid_grant', error_description: OLD_REFRESH }),
        { status: 403 },
      );
    });

  it('flags reauthorization_required, audits without token values, pauses jobs, sends no source request', async () => {
    seed(10);
    seedJobs();
    rejectRefresh();
    const svc = build();

    const err = await svc.getContext(TENANT, CONN_ID).catch((e) => e);
    expect(err).toBeInstanceOf(ReauthorizationRequiredError);
    for (const s of SECRETS) expect(JSON.stringify([err.message, err.code])).not.toContain(s);

    // The only outbound call was the token endpoint.
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![0]).toBe('https://auth.atlassian.com/oauth/token');

    expect(db.conns[0]!.status).toBe('reauthorization_required');
    // Credentials are untouched (the user must reauthorize to replace them).
    expect(stored().refreshToken).toBe(OLD_REFRESH);

    expect(auditLog).toHaveBeenCalledTimes(1);
    const entry = auditLog.mock.calls[0]![0];
    expect(entry.action).toBe('DIAG_CONNECTION_CREDENTIALS_UNREADABLE');
    expect(entry.metadata).toEqual({
      tenantKey: TENANT,
      connectionId: CONN_ID,
      previousStatus: 'active',
      status: 'reauthorization_required',
      errorCode: 'OAUTH_REFRESH_INVALID_GRANT',
    });
    for (const s of SECRETS) expect(JSON.stringify(entry)).not.toContain(s);

    const byState = (state: string) => db.jobs.find((j) => j.state === state);
    const paused = db.jobs.filter((j) => j.waitReason === 'AUTH');
    expect(paused).toHaveLength(3);
    for (const j of paused) {
      expect(j.state).toBe('waiting_rate_limit');
      expect(j.resumeAt.getTime()).toBeGreaterThan(NOW.getTime() + 365 * 86_400_000);
    }
    expect(byState('completed')!.waitReason).toBeNull();
    expect(byState('failed')!.waitReason).toBeNull();

    // A later getContext throws immediately and sends nothing.
    await expect(svc.getContext(TENANT, CONN_ID)).rejects.toBeInstanceOf(
      ReauthorizationRequiredError,
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('does not flag the connection on a transient refresh failure', async () => {
    seed(10);
    seedJobs();
    fetchFn.mockImplementation(async () => new Response('boom ' + OLD_REFRESH, { status: 503 }));
    const err = await build().getContext(TENANT, CONN_ID).catch((e) => e);
    expect(err).toBeInstanceOf(OAuthHttpError);
    expect(err.code).toBe('OAUTH_REFRESH_FAILED');
    expect(err.message).toBe('OAUTH_REFRESH_FAILED');
    expect(db.conns[0]!.status).toBe('active');
    expect(auditLog).not.toHaveBeenCalled();
    expect(db.jobs.every((j) => j.waitReason === null)).toBe(true);
  });

  it('does not touch a connection revoked meanwhile', async () => {
    seed(10);
    fetchFn.mockImplementation(async () => {
      db.conns[0]!.status = 'revoked';
      db.conns[0]!.isDeleted = true;
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    });
    await expect(build().getContext(TENANT, CONN_ID)).rejects.toBeInstanceOf(
      ReauthorizationRequiredError,
    );
    expect(db.conns[0]!.status).toBe('revoked');
    expect(auditLog).not.toHaveBeenCalled();
  });
});

describe('refreshAccessToken client', () => {
  const input = { refreshToken: OLD_REFRESH, clientId: 'c', clientSecret: SECRET };

  it('classifies invalid_grant and other failures by code only', async () => {
    const bad = (status: number, body: string) =>
      refreshAccessToken(async () => new Response(body, { status }), input).catch((e) => e);
    const g = await bad(400, JSON.stringify({ error: 'invalid_grant' }));
    expect(g).toBeInstanceOf(OAuthHttpError);
    expect(g.code).toBe('OAUTH_REFRESH_INVALID_GRANT');
    expect((await bad(500, JSON.stringify({ error: 'invalid_grant' }))).code).toBe(
      'OAUTH_REFRESH_FAILED',
    );
    expect((await bad(403, 'not json')).code).toBe('OAUTH_REFRESH_FAILED');
    expect((await bad(200, JSON.stringify({ access_token: 'x' }))).code).toBe(
      'OAUTH_REFRESH_FAILED',
    );
  });

  it('maps network errors and timeouts to a code-only error', async () => {
    const e = await refreshAccessToken(async () => {
      throw new Error(`socket hang up ${OLD_REFRESH} ${SECRET}`);
    }, input).catch((x) => x);
    expect(e.code).toBe('OAUTH_REFRESH_FAILED');
    expect(e.message).toBe('OAUTH_REFRESH_FAILED');
    expect(JSON.stringify(e)).not.toContain(OLD_REFRESH);
  });
});

describe('no token values leak', () => {
  it('DTOs carry no credential material', async () => {
    const row = seed(10);
    await build().getContext(TENANT, CONN_ID);
    const dto = JSON.stringify(toConnectionDTO(db.conns[0]! as never));
    for (const s of SECRETS) expect(dto).not.toContain(s);
    expect(dto).not.toContain('credentials');
    expect(dto).not.toContain(row.credentials.ct);
  });
});

describe('OAuth revocation (R2.9, R27.6)', () => {
  it('deletes credentials, cancels non-terminal jobs, keeps terminal jobs, makes no request', async () => {
    seed(3600);
    seedJobs();
    const svc = build();
    await svc.revoke(TENANT, CONN_ID);

    const row = db.conns[0]!;
    expect(row.credentials).toBeNull();
    expect(row.tokenExpiresAt).toBeNull();
    expect(row.status).toBe('revoked');
    expect(row.isDeleted).toBe(true);
    expect(db.jobs.map((j) => j.state).sort()).toEqual(
      ['cancelled', 'cancelled', 'cancelled', 'completed', 'failed'],
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(auditLog.mock.calls[0]![0].action).toBe('DIAG_CONNECTION_REVOKED');
    expect(JSON.stringify(auditLog.mock.calls)).not.toMatch(/PLAINTEXT/);

    await expect(svc.getContext(TENANT, CONN_ID)).rejects.toBeInstanceOf(NotFoundError);
  });
});
