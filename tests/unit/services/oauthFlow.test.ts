import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';

// In-memory fake of the three tables the OAuth service touches. No DB, no network.
type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  states: [] as Row[],
  conns: [] as Row[],
  jobs: [] as Row[],
  /** Called inside connection.create; may throw to simulate DB errors. */
  onCreate: null as null | ((data: Row) => void),
}));

vi.mock('@/lib/db/client', () => {
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      const cur = row[k];
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('gt' in v) return cur > v.gt;
        if ('not' in v) {
          // `null` => not null; Prisma.DbNull sentinel => not null as well.
          return cur !== null && cur !== undefined;
        }
      }
      return v === null ? cur == null : cur === v;
    });
  const oAuthState = {
    create: async ({ data }: Row) => {
      const row = { id: randomUUID(), usedAt: null, pendingCredential: null, pendingSites: null, ...data };
      db.states.push(row);
      return row;
    },
    findUnique: async ({ where }: Row) => db.states.find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: Row) => db.states.find((r) => matches(r, where)) ?? null,
    // Atomic like a single SQL UPDATE: JS is single-threaded between awaits.
    updateMany: async ({ where, data }: Row) => {
      const hits = db.states.filter((r) => matches(r, where));
      hits.forEach((r) => {
        for (const [k, v] of Object.entries(data)) r[k] = isDbNull(v) ? null : v;
      });
      return { count: hits.length };
    },
    update: async ({ where, data }: Row) => {
      const r = db.states.find((x) => x.id === where.id)!;
      Object.assign(r, data);
      return r;
    },
  };
  const diagnosticsConnection = {
    findFirst: async ({ where }: Row) => db.conns.find((r) => matches(r, where)) ?? null,
    create: async ({ data }: Row) => {
      db.onCreate?.(data);
      const now = new Date('2025-01-01T00:00:00Z');
      const row = { id: randomUUID(), createdAt: now, updatedAt: now, revokedAt: null, isDeleted: false, healthStatus: null, healthRemediation: null, healthCheckedAt: null, ...data };
      db.conns.push(row);
      return row;
    },
    update: async ({ where, data }: Row) => {
      const r = db.conns.find((x) => x.id === where.id)!;
      Object.assign(r, data);
      return r;
    },
  };
  const extractionJob = {
    updateMany: async ({ where, data }: Row) => {
      const hits = db.jobs.filter((r) => matches(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    },
  };
  const client = { oAuthState, diagnosticsConnection, extractionJob } as Row;
  client.$transaction = async (fn: (tx: Row) => unknown) => fn(client);
  return { prisma: client };
});

function isDbNull(v: unknown): boolean {
  return v === Prisma.DbNull;
}

import {
  createOAuthService,
  OAuthCallbackRejectedError,
  OAuthCallbackFailedError,
  OAuthSiteNotAllowedError,
  OAuthPendingNotFoundError,
} from '@/lib/services/oauthService';
import { createTokenVault } from '@/lib/services/tokenVault';
import { JIRA_OAUTH_SCOPES } from '@/lib/diagnostics/connectors/jira/scopes';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ACCESS = 'ACCESS_TOKEN_PLAINTEXT_xyz';
const REFRESH = 'REFRESH_TOKEN_PLAINTEXT_abc';
const SECRET = 'CLIENT_SECRET_PLAINTEXT_q';

const vault = createTokenVault(() => ({
  activeKid: 'k1',
  keys: new Map([['k1', Buffer.alloc(32, 7)]]),
}));

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SITE_A = { id: 'cloud-a', name: 'Alpha', url: 'https://alpha.atlassian.net' };
const SITE_B = { id: 'cloud-b', name: 'Beta', url: 'https://beta.atlassian.net' };

let clock = new Date('2025-06-01T12:00:00Z');
let sites: unknown = [SITE_A];
let fetchFn: ReturnType<typeof vi.fn>;
let auditLog: ReturnType<typeof vi.fn>;
let counter = 0;

function build() {
  return createOAuthService({
    auditLogger: { log: auditLog } as never,
    tokenVault: vault,
    fetch: fetchFn as never,
    now: () => clock,
    getJiraOAuthEnv: () => ({
      clientId: 'client-id-1',
      clientSecret: SECRET,
      redirectUri: 'https://app.example.com/cb',
    }),
    // Deterministic, distinct bytes per call.
    randomBytes: (n) => Buffer.alloc(n, ++counter),
  });
}

beforeEach(() => {
  db.states.length = 0;
  db.conns.length = 0;
  db.jobs.length = 0;
  db.onCreate = null;
  clock = new Date('2025-06-01T12:00:00Z');
  sites = [SITE_A];
  counter = 0;
  auditLog = vi.fn(async () => undefined);
  fetchFn = vi.fn(async (url: string) => {
    if (url.endsWith('/oauth/token')) {
      return new Response(
        JSON.stringify({
          access_token: ACCESS,
          refresh_token: REFRESH,
          expires_in: 3600,
          scope: 'offline_access read:jira-work read:jira-user',
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify(sites), { status: 200 });
  });
});

async function start(svc = build(), user = USER) {
  const res = await svc.startOAuth(user);
  const state = new URL(res.authorizationUrl).searchParams.get('state')!;
  return { ...res, state };
}

const noTokenCalls = () => expect(fetchFn).not.toHaveBeenCalled();
const rejectedReasons = () =>
  auditLog.mock.calls
    .filter((c) => c[0].action === 'DIAG_OAUTH_CALLBACK_REJECTED')
    .map((c) => c[0].metadata.reasonCode);

describe('startOAuth', () => {
  it('builds an allow-listed URL and persists only hashes with 10-minute expiry', async () => {
    const { authorizationUrl, nonce, state, cookie } = await start();
    const p = new URL(authorizationUrl).searchParams;
    expect(authorizationUrl.startsWith('https://auth.atlassian.com/authorize?')).toBe(true);
    expect(p.get('audience')).toBe('api.atlassian.com');
    expect(p.get('client_id')).toBe('client-id-1');
    expect(p.get('response_type')).toBe('code');
    expect(p.get('prompt')).toBe('consent');
    expect(p.get('redirect_uri')).toBe('https://app.example.com/cb');
    expect(p.get('scope')!.split(' ').sort()).toEqual([...JIRA_OAUTH_SCOPES].sort());
    expect(p.get('scope')).not.toMatch(/write:|delete:|manage:/);

    expect(db.states).toHaveLength(1);
    const row = db.states[0]!;
    expect(row.stateHash).toBe(sha(state));
    expect(row.nonceHash).toBe(sha(nonce));
    expect(JSON.stringify(row)).not.toContain(state);
    expect(JSON.stringify(row)).not.toContain(nonce);
    expect(row.expiresAt.getTime() - clock.getTime()).toBe(600_000);
    expect(row.userId).toBe(USER);
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });
  });

  it('names only the variable when config is missing', async () => {
    const svc = createOAuthService({
      getJiraOAuthEnv: () => {
        throw Object.assign(new Error('x'), { variable: 'JIRA_OAUTH_CLIENT_ID' });
      },
    });
    await expect(svc.startOAuth(USER)).rejects.toMatchObject({
      code: 'CONFIG_ERROR',
      variable: 'JIRA_OAUTH_CLIENT_ID',
    });
    expect(db.states).toHaveLength(0);
  });
});

describe('handleCallback rejections', () => {
  it.each([
    ['unknown state', 'STATE_UNKNOWN'],
    ['expired state', 'STATE_EXPIRED'],
    ['reused state', 'STATE_ALREADY_USED'],
    ['foreign user', 'STATE_FOREIGN'],
    ['wrong nonce', 'NONCE_MISMATCH'],
    ['missing nonce', 'NONCE_MISSING'],
  ])('%s -> %s, audited, no token exchange', async (label, reason) => {
    const svc = build();
    const s = await start(svc);
    let args = { code: 'c', state: s.state, nonceFromCookie: s.nonce as string | null };
    let user = USER;
    if (label === 'unknown state') args.state = 'nope';
    if (label === 'expired state') clock = new Date(clock.getTime() + 600_001);
    if (label === 'reused state') {
      await svc.handleCallback(USER, args);
      fetchFn.mockClear();
      auditLog.mockClear();
    }
    if (label === 'foreign user') user = OTHER;
    if (label === 'wrong nonce') args.nonceFromCookie = 'other-nonce';
    if (label === 'missing nonce') args.nonceFromCookie = null;

    await expect(svc.handleCallback(user, args)).rejects.toBeInstanceOf(
      OAuthCallbackRejectedError,
    );
    expect(rejectedReasons()).toEqual([reason]);
    noTokenCalls();
    // Audit metadata never carries the state or nonce values.
    const blob = JSON.stringify(auditLog.mock.calls);
    expect(blob).not.toContain(s.state);
    expect(blob).not.toContain(s.nonce);
  });

  it('a wrong nonce does not burn the state', async () => {
    const svc = build();
    const s = await start(svc);
    await expect(
      svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: 'bad' }),
    ).rejects.toBeInstanceOf(OAuthCallbackRejectedError);
    const ok = await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });
    expect(ok.status).toBe('connected');
  });

  it('only one of two concurrent callbacks consumes the state', async () => {
    const svc = build();
    const s = await start(svc);
    const args = { code: 'c', state: s.state, nonceFromCookie: s.nonce };
    const results = await Promise.allSettled([
      svc.handleCallback(USER, args),
      svc.handleCallback(USER, args),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(db.conns).toHaveLength(1);
  });

  it('rejects over-long parameters', async () => {
    const svc = build();
    await expect(
      svc.handleCallback(USER, { code: 'x'.repeat(5000), state: 's', nonceFromCookie: 'n' }),
    ).rejects.toBeInstanceOf(OAuthCallbackRejectedError);
    expect(rejectedReasons()).toEqual(['INVALID_PARAMETERS']);
  });
});

describe('handleCallback outcomes', () => {
  it('denied consent is a distinct result, makes no token call', async () => {
    const svc = build();
    const s = await start(svc);
    const res = await svc.handleCallback(USER, {
      error: 'access_denied',
      state: s.state,
      nonceFromCookie: s.nonce,
    });
    expect(res).toEqual({ status: 'denied' });
    noTokenCalls();
    expect(db.conns).toHaveLength(0);
  });

  it('no accessible sites is a distinct result and creates nothing', async () => {
    sites = [];
    const svc = build();
    const s = await start(svc);
    const res = await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });
    expect(res).toEqual({ status: 'no_sites' });
    expect(db.conns).toHaveLength(0);
  });

  it('token exchange failure audits FAILED without secrets', async () => {
    fetchFn.mockImplementation(async () => new Response('{"error":"boom"}', { status: 400 }));
    const svc = build();
    const s = await start(svc);
    await expect(
      svc.handleCallback(USER, { code: 'THE_CODE', state: s.state, nonceFromCookie: s.nonce }),
    ).rejects.toBeInstanceOf(OAuthCallbackFailedError);
    const calls = auditLog.mock.calls.map((c) => c[0]);
    expect(calls.map((c) => c.action)).toEqual(['DIAG_OAUTH_CALLBACK_FAILED']);
    const blob = JSON.stringify(calls);
    for (const secret of [s.state, SECRET, 'THE_CODE']) expect(blob).not.toContain(secret);
    expect(db.conns).toHaveLength(0);
  });

  it('single site creates an encrypted connection; no plaintext in DTO or audit', async () => {
    const svc = build();
    const s = await start(svc);
    const res = await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });
    expect(res.status).toBe('connected');
    if (res.status !== 'connected') return;

    // Token request: POST with the secret in the body, correct grant.
    const [tokenUrl, tokenInit] = fetchFn.mock.calls[0]!;
    expect(tokenUrl).toBe('https://auth.atlassian.com/oauth/token');
    expect(JSON.parse(tokenInit.body)).toMatchObject({ grant_type: 'authorization_code', client_secret: SECRET });
    expect(fetchFn.mock.calls[1]![0]).toBe('https://api.atlassian.com/oauth/token/accessible-resources');

    const row = db.conns[0]!;
    expect(row).toMatchObject({
      authType: 'oauth',
      siteId: 'cloud-a',
      siteUrl: SITE_A.url,
      status: 'active',
      tenantKey: USER,
      grantedScopes: ['offline_access', 'read:jira-work', 'read:jira-user'],
    });
    expect(row.tokenExpiresAt).toEqual(new Date(clock.getTime() + 3_600_000));
    expect(JSON.stringify(row)).not.toContain(ACCESS);
    expect(JSON.stringify(row)).not.toContain(REFRESH);
    expect(JSON.parse(vault.decrypt(row.credentials))).toMatchObject({
      mode: 'oauth',
      cloudId: 'cloud-a',
      accessToken: ACCESS,
      refreshToken: REFRESH,
    });
    expect(row.capabilityReport.entries.length).toBeGreaterThan(0);

    const blob = JSON.stringify([res, auditLog.mock.calls]);
    for (const secret of [ACCESS, REFRESH, SECRET, s.state, 'credentials']) {
      expect(blob).not.toContain(secret);
    }
    expect(auditLog.mock.calls.map((c) => c[0].action)).toEqual(['DIAG_CONNECTION_CREATED']);
  });

  it('re-authorizing an existing site updates the row and audits REAUTHORIZED', async () => {
    const svc = build();
    for (let i = 0; i < 2; i++) {
      const s = await start(svc);
      await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });
    }
    expect(db.conns).toHaveLength(1);
    expect(auditLog.mock.calls.map((c) => c[0].action)).toEqual([
      'DIAG_CONNECTION_CREATED',
      'DIAG_CONNECTION_REAUTHORIZED',
    ]);
  });
});

describe('reauthorization resumes parked jobs', () => {
  const FAR = new Date('9999-12-31T00:00:00.000Z');
  const parked = (
    connectionId: string,
    tenantKey = USER,
    waitReason = 'AUTH',
    progress: Row = {},
  ) => ({
    id: randomUUID(),
    connectionId,
    tenantKey,
    state: 'waiting_rate_limit',
    waitReason,
    resumeAt: FAR,
    pagesCompleted: 0,
    progressMarker: 0,
    leaseOwner: null,
    ...progress,
  });

  it('resumes only this connection\'s AUTH-parked jobs, clearing the wait', async () => {
    const svc = build();
    const s1 = await start(svc);
    await svc.handleCallback(USER, { code: 'c', state: s1.state, nonceFromCookie: s1.nonce });
    const connId = db.conns[0]!.id;
    const mine = parked(connId);
    const rateWait = parked(connId, USER, 'HOURLY_BUDGET');
    const otherConn = parked('other-conn');
    const otherTenant = parked(connId, OTHER);
    const withPages = parked(connId, USER, 'AUTH', { pagesCompleted: 3 });
    const withMarker = parked(connId, USER, 'AUTH', { progressMarker: 2 });
    const leased = parked(connId, USER, 'AUTH', { leaseOwner: 'worker-1' });
    db.jobs.push(mine, rateWait, otherConn, otherTenant, withPages, withMarker, leased);

    const s2 = await start(svc);
    await svc.handleCallback(USER, { code: 'c', state: s2.state, nonceFromCookie: s2.nonce });

    // No progress and no lease: back to queued.
    expect(mine).toMatchObject({ state: 'queued', waitReason: null, resumeAt: null });
    // Any progress or a lease: running.
    for (const j of [withPages, withMarker, leased]) {
      expect(j).toMatchObject({ state: 'running', waitReason: null, resumeAt: null });
    }
    expect(rateWait.state).toBe('waiting_rate_limit');
    expect(otherConn.state).toBe('waiting_rate_limit');
    expect(otherTenant.state).toBe('waiting_rate_limit');
  });
});

describe('simultaneous first connection (unique-index race)', () => {
  const p2002 = () =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
    });

  it('retries in a fresh transaction and reauthorizes the winner row', async () => {
    const svc = build();
    const s = await start(svc);
    let creates = 0;
    db.onCreate = (data) => {
      creates += 1;
      // A competing request wins the insert, then ours hits the unique index.
      db.conns.push({
        id: randomUUID(),
        ...data,
        credentials: vault.encrypt('{"winner":true}'),
        createdAt: new Date(),
        updatedAt: new Date(),
        revokedAt: null,
        isDeleted: false,
        healthStatus: null,
        healthRemediation: null,
        healthCheckedAt: null,
      });
      throw p2002();
    };

    const res = await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });

    expect(res.status).toBe('connected');
    expect(creates).toBe(1);
    expect(db.conns).toHaveLength(1);
    expect(auditLog.mock.calls.map((c) => c[0].action)).toEqual(['DIAG_CONNECTION_REAUTHORIZED']);
    // Our (loser) tokens replaced the winner's credentials, encrypted.
    expect(JSON.parse(vault.decrypt(db.conns[0]!.credentials))).toMatchObject({
      accessToken: ACCESS,
      refreshToken: REFRESH,
    });
    const blob = JSON.stringify([res, auditLog.mock.calls, db.conns]);
    for (const secret of [ACCESS, REFRESH, SECRET]) expect(blob).not.toContain(secret);
  });

  it('surfaces a typed failure when the conflict persists after one retry', async () => {
    const svc = build();
    const s = await start(svc);
    let creates = 0;
    db.onCreate = () => {
      creates += 1;
      throw p2002();
    };
    const err = await svc
      .handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce })
      .catch((e) => e);
    expect(err).toBeInstanceOf(OAuthCallbackFailedError);
    expect(err.failure).toBe('OAUTH_CONNECTION_CONFLICT');
    expect(creates).toBe(2);
    expect(db.conns).toHaveLength(0);
    expect(JSON.stringify(auditLog.mock.calls)).not.toContain(ACCESS);
  });

  it('does not retry non-unique database errors', async () => {
    const svc = build();
    const s = await start(svc);
    let creates = 0;
    db.onCreate = () => {
      creates += 1;
      throw new Error('boom');
    };
    const err = await svc
      .handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce })
      .catch((e) => e);
    expect(err.failure).toBe('OAUTH_PERSIST_FAILED');
    expect(creates).toBe(1);
  });
});

describe('getPendingSites', () => {
  it('returns only id/name/url for the owner and 404s otherwise', async () => {
    sites = [SITE_A, SITE_B];
    const svc = build();
    const s = await start(svc);
    const res = await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });
    if (res.status !== 'site_selection_required') throw new Error('expected picker');
    expect(await svc.getPendingSites(USER, res.pendingId)).toEqual([SITE_A, SITE_B]);
    await expect(svc.getPendingSites(OTHER, res.pendingId)).rejects.toBeInstanceOf(
      OAuthPendingNotFoundError,
    );
    await expect(svc.getPendingSites(USER, 'missing')).rejects.toBeInstanceOf(
      OAuthPendingNotFoundError,
    );
  });
});

describe('multi-site selection', () => {
  async function pending(svc = build()) {
    sites = [SITE_A, SITE_B];
    const s = await start(svc);
    const res = await svc.handleCallback(USER, { code: 'c', state: s.state, nonceFromCookie: s.nonce });
    if (res.status !== 'site_selection_required') throw new Error('expected picker');
    return { svc, res };
  }

  it('returns a picker and stores only an encrypted pending credential', async () => {
    const { res } = await pending();
    expect(res.needsSiteSelection).toBe(true);
    expect(res.sites.map((x) => x.id)).toEqual(['cloud-a', 'cloud-b']);
    expect(db.conns).toHaveLength(0);
    const stored = JSON.stringify(db.states[0]);
    expect(stored).not.toContain(ACCESS);
    expect(stored).not.toContain(REFRESH);
    expect(JSON.stringify(res)).not.toContain(ACCESS);
  });

  it('selectSite creates the connection and clears the pending credential', async () => {
    const { svc, res } = await pending();
    const dto = await svc.selectSite(USER, { pendingId: res.pendingId, cloudId: 'cloud-b' });
    expect(dto).toMatchObject({ siteId: 'cloud-b', authType: 'oauth', status: 'active' });
    expect(JSON.stringify(dto)).not.toContain(ACCESS);
    expect(JSON.parse(vault.decrypt(db.conns[0]!.credentials))).toMatchObject({
      cloudId: 'cloud-b',
      accessToken: ACCESS,
    });
    expect(db.states[0]!.pendingCredential).toBeNull();
    await expect(
      svc.selectSite(USER, { pendingId: res.pendingId, cloudId: 'cloud-b' }),
    ).rejects.toBeInstanceOf(OAuthPendingNotFoundError);
    expect(db.conns).toHaveLength(1);
  });

  it('rejects a cloudId outside the pending list', async () => {
    const { svc, res } = await pending();
    await expect(
      svc.selectSite(USER, { pendingId: res.pendingId, cloudId: 'cloud-evil' }),
    ).rejects.toBeInstanceOf(OAuthSiteNotAllowedError);
    expect(db.conns).toHaveLength(0);
  });

  it('rejects another user and an expired pending selection', async () => {
    const { svc, res } = await pending();
    await expect(
      svc.selectSite(OTHER, { pendingId: res.pendingId, cloudId: 'cloud-a' }),
    ).rejects.toBeInstanceOf(OAuthPendingNotFoundError);
    clock = new Date(clock.getTime() + 600_001);
    await expect(
      svc.selectSite(USER, { pendingId: res.pendingId, cloudId: 'cloud-a' }),
    ).rejects.toBeInstanceOf(OAuthPendingNotFoundError);
    expect(db.conns).toHaveLength(0);
  });
});
