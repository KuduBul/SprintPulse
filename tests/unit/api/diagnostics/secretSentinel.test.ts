/**
 * Secret sentinel test (task 29.4; R3.7, R4.5, R30.6). Synthetic data only.
 *
 * Known sentinel strings are placed in every credential environment variable and
 * in the OAuth callback query. The real routes, services, token vault and audit
 * logger then run over an in-memory database through the paths that touch
 * credentials: create, list, read, health check, unreadable credentials,
 * rejected credentials, a failing audit insert, a misconfigured vault, an
 * unexpected error whose message quotes a secret, revoke, and an OAuth callback.
 *
 * Everything the outside world can see is collected and searched for each
 * sentinel: response bodies and headers, audit rows, operational log rows and
 * captured console output. A match anywhere fails the test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  user: { id: '00000000-0000-4000-8000-000000000900' } as { id: string } | null,
  adapter: {
    health_check: vi.fn(),
    resolve_fields: vi.fn(),
    describe_capabilities: vi.fn(),
  },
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
vi.mock('@/lib/diagnostics/connectors/jira/jiraAdapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/diagnostics/connectors/jira/jiraAdapter')>();
  return { ...actual, createJiraAdapter: () => h.adapter };
});

import { fakeDb } from './support/fakePrisma';
import { GET as listGET, POST as createPOST } from '@/app/api/diagnostics/connections/route';
import {
  GET as oneGET,
  DELETE as revokeDELETE,
} from '@/app/api/diagnostics/connections/[connectionId]/route';
import { POST as healthPOST } from '@/app/api/diagnostics/connections/[connectionId]/health/route';
import { GET as callbackGET } from '@/app/api/diagnostics/oauth/callback/route';
import { createOpLog, type OpLogRow } from '@/lib/diagnostics/opLog';
import { redactSecrets } from '@/lib/diagnostics/redact';

const ACTOR = '00000000-0000-4000-8000-000000000900';
const base = 'https://app.example.com/api/diagnostics';

// Key material: valid base64url so the real vault accepts it, and recognisable.
const VAULT_KEY = ('SENTINELVAULTKEY' + 'A'.repeat(43)).slice(0, 43);
const PSEUDONYM_KEY = ('SENTINELPSEUDOKEY' + 'B'.repeat(43)).slice(0, 43);
const SENTINELS = {
  apiToken: 'SENTINEL_API_TOKEN_7f3a91c2d4',
  email: 'sentinel.owner@example.invalid',
  vaultKeys: `k1:${VAULT_KEY}`,
  vaultKey: VAULT_KEY,
  pseudonymKey: PSEUDONYM_KEY,
  clientSecret: 'SENTINEL_CLIENT_SECRET_91ab',
  cronSecret: 'SENTINEL_CRON_SECRET_55e0',
  authCode: 'SENTINEL_AUTH_CODE_3c7d',
  oauthState: 'SENTINEL_STATE_VALUE_8d1e',
};
const SECRET_VALUES = Object.values(SENTINELS);

const ENV_KEYS = [
  'DIAGNOSTICS_API_TOKEN_MODE',
  'DIAGNOSTICS_JIRA_SITE_URL',
  'DIAGNOSTICS_JIRA_EMAIL',
  'DIAGNOSTICS_JIRA_API_TOKEN',
  'DIAGNOSTICS_VAULT_KEYS',
  'DIAGNOSTICS_VAULT_ACTIVE_KID',
  'DIAGNOSTICS_PSEUDONYM_KEY',
  'JIRA_OAUTH_CLIENT_ID',
  'JIRA_OAUTH_CLIENT_SECRET',
  'JIRA_OAUTH_REDIRECT_URI',
  'CRON_SECRET',
] as const;
const savedEnv = new Map<string, string | undefined>();

function setSentinelEnv() {
  Object.assign(process.env, {
    DIAGNOSTICS_API_TOKEN_MODE: 'true',
    DIAGNOSTICS_JIRA_SITE_URL: 'https://sentinel-site.atlassian.net',
    DIAGNOSTICS_JIRA_EMAIL: SENTINELS.email,
    DIAGNOSTICS_JIRA_API_TOKEN: SENTINELS.apiToken,
    DIAGNOSTICS_VAULT_KEYS: SENTINELS.vaultKeys,
    DIAGNOSTICS_VAULT_ACTIVE_KID: 'k1',
    DIAGNOSTICS_PSEUDONYM_KEY: SENTINELS.pseudonymKey,
    JIRA_OAUTH_CLIENT_ID: 'synthetic-client-id',
    JIRA_OAUTH_CLIENT_SECRET: SENTINELS.clientSecret,
    JIRA_OAUTH_REDIRECT_URI: 'https://app.example.com/api/diagnostics/oauth/callback',
    CRON_SECRET: SENTINELS.cronSecret,
  });
}

// Everything the outside world could read, gathered as the test runs.
const seen = {
  responses: [] as string[],
  consoleLines: [] as string[],
  opLogRows: [] as OpLogRow[],
};

async function capture(res: Response): Promise<{ status: number; body: string }> {
  const body = await res.text();
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  seen.responses.push(`${res.status}\n${headers}\n${body}`);
  return { status: res.status, body };
}

function json(method: string, url: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

/** Every string the sentinel scan searches, with a label for the failure message. */
function surfaces(): Array<[string, string]> {
  return [
    ['responses', seen.responses.join('\n')],
    ['audit rows', JSON.stringify(fakeDb.tables.auditLog ?? [])],
    ['op log rows', JSON.stringify([...seen.opLogRows, ...(fakeDb.tables.diagnosticsOpLog ?? [])])],
    ['console output', seen.consoleLines.join('\n')],
  ];
}

function expectNoSecrets() {
  for (const [label, text] of surfaces()) {
    for (const [name, value] of Object.entries(SENTINELS)) {
      expect(text.includes(value), `${name} found in ${label}`).toBe(false);
    }
  }
}

const healthy = { status: 'healthy', remediation: '', checkedAt: '2026-01-01T00:00:00.000Z' };

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  setSentinelEnv();
  h.user = { id: ACTOR };
  fakeDb.reset({});
  seen.responses = [];
  seen.consoleLines = [];
  seen.opLogRows = [];
  h.adapter.health_check.mockReset().mockResolvedValue(healthy);
  h.adapter.resolve_fields.mockReset().mockResolvedValue({ iterationFieldId: 'f1', blockingFieldId: null });
  h.adapter.describe_capabilities.mockReset().mockResolvedValue({ entries: [] });
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      seen.consoleLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

async function createConnection(): Promise<string> {
  const res = await capture(await createPOST(json('POST', `${base}/connections`, { authType: 'api_token' }), { params: {} }));
  expect(res.status).toBe(201);
  return (JSON.parse(res.body) as { id: string }).id;
}

describe('secret sentinel', () => {
  it('the scan itself detects a sentinel (positive control)', () => {
    seen.consoleLines.push(`oops ${SENTINELS.apiToken}`);
    expect(() => expectNoSecrets()).toThrow(/apiToken found in console output/);
  });

  it('keeps every secret out of the normal create, list, read, health and revoke paths', async () => {
    const id = await createConnection();
    await capture(await listGET(json('GET', `${base}/connections`), { params: {} }));
    await capture(await oneGET(json('GET', `${base}/connections/${id}`), { params: { connectionId: id } }));
    const health = await capture(
      await healthPOST(json('POST', `${base}/connections/${id}/health`), { params: { connectionId: id } }),
    );
    expect(health.status).toBe(200);

    // The stored credential is ciphertext only (R3.1).
    const stored = JSON.stringify(fakeDb.tables.diagnosticsConnection?.[0]?.credentials);
    expect(stored).toContain('"ct"');
    expect(stored).not.toContain(SENTINELS.apiToken);
    expect(stored).not.toContain(SENTINELS.email);

    const revoke = await revokeDELETE(json('DELETE', `${base}/connections/${id}`), { params: { connectionId: id } });
    expect(revoke.status).toBe(204);

    // Audit rows exist, so the scan is not vacuous.
    expect((fakeDb.tables.auditLog ?? []).length).toBeGreaterThanOrEqual(2);
    expect(seen.responses.length).toBeGreaterThanOrEqual(4);
    expectNoSecrets();
  });

  it('keeps secrets out when the stored credentials cannot be read (409, audit row)', async () => {
    const id = await createConnection();
    const row = fakeDb.tables.diagnosticsConnection![0]!;
    const envelope = row.credentials as { ct: string };
    row.credentials = { ...envelope, ct: `${envelope.ct.slice(0, -2)}AA` }; // tampered ciphertext
    const res = await capture(
      await healthPOST(json('POST', `${base}/connections/${id}/health`), { params: { connectionId: id } }),
    );
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body).error.code).toBe('REAUTHORIZATION_REQUIRED');
    const audits = JSON.stringify(fakeDb.tables.auditLog);
    expect(audits).toContain('DIAG_CONNECTION_CREDENTIALS_UNREADABLE');
    expect(audits).not.toContain(envelope.ct);
    expectNoSecrets();
  });

  it('keeps secrets out when the source rejects the credentials (502)', async () => {
    h.adapter.health_check.mockResolvedValue({ ...healthy, status: 'reauthorization_required' });
    const res = await capture(await createPOST(json('POST', `${base}/connections`, { authType: 'api_token' }), { params: {} }));
    expect(res.status).toBe(502);
    expect(fakeDb.tables.diagnosticsConnection ?? []).toEqual([]);
    expectNoSecrets();
  });

  it('keeps secrets out when the vault key ring is malformed (500 CONFIG_ERROR, no key text)', async () => {
    process.env.DIAGNOSTICS_VAULT_KEYS = `k1:${SENTINELS.vaultKey}-not-a-valid-length`;
    const res = await capture(await createPOST(json('POST', `${base}/connections`, { authType: 'api_token' }), { params: {} }));
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error).toEqual({
      code: 'CONFIG_ERROR',
      message: 'Credential encryption is not configured',
    });
    expect(fakeDb.tables.diagnosticsConnection ?? []).toEqual([]);
    expectNoSecrets();
  });

  it('names only the variable when the API-token environment is incomplete', async () => {
    delete process.env.DIAGNOSTICS_JIRA_API_TOKEN;
    const res = await capture(await createPOST(json('POST', `${base}/connections`, { authType: 'api_token' }), { params: {} }));
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error.message).toBe('DIAGNOSTICS_JIRA_API_TOKEN is not configured correctly');
    expectNoSecrets();
  });

  it('redacts a secret quoted in an unexpected error before it is logged', async () => {
    const id = await createConnection();
    h.adapter.health_check.mockRejectedValue(
      new Error(
        `GET /myself failed: Authorization: Basic ${Buffer.from(`${SENTINELS.email}:${SENTINELS.apiToken}`).toString('base64')} ` +
          `token=${SENTINELS.apiToken} key=${SENTINELS.vaultKey} secret=${SENTINELS.clientSecret} cron=${SENTINELS.cronSecret}`,
      ),
    );
    const res = await capture(
      await healthPOST(json('POST', `${base}/connections/${id}/health`), { params: { connectionId: id } }),
    );
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error.code).toBe('INTERNAL_ERROR');
    // The error was logged, and the log line carries no secret.
    expect(seen.consoleLines.some((l) => l.includes('[diagnostics]'))).toBe(true);
    expect(seen.consoleLines.join('\n')).toContain('[redacted]');
    expectNoSecrets();
  });

  it('answers "not saved" and leaves no connection when the audit insert fails, without leaking row values', async () => {
    fakeDb.failCreate.set(
      'auditLog',
      new Error(`insert failed for metadata ${SENTINELS.apiToken} ${SENTINELS.email}`),
    );
    const res = await capture(await createPOST(json('POST', `${base}/connections`, { authType: 'api_token' }), { params: {} }));
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error).toEqual({ code: 'OPERATION_NOT_SAVED', message: 'The operation was not saved' });
    expect(fakeDb.tables.diagnosticsConnection ?? []).toEqual([]);
    expectNoSecrets();
  });

  it('never puts the OAuth code or state into the callback redirect or audit rows', async () => {
    const res = await callbackGET(
      json('GET', `${base}/oauth/callback?code=${SENTINELS.authCode}&state=${SENTINELS.oauthState}`),
      { params: {} },
    );
    seen.responses.push(`${res.status}\n${res.headers.get('location')}\n${[...res.headers.entries()].join('\n')}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('result=rejected');
    expect(JSON.stringify(fakeDb.tables.auditLog)).toContain('DIAG_OAUTH_CALLBACK_REJECTED');
    expectNoSecrets();
  });

  it('keeps secrets out of operational log rows, whatever a caller passes', async () => {
    const opLog = createOpLog({ write: async (row) => void seen.opLogRows.push(row) });
    await opLog(
      `EVENT_${SENTINELS.apiToken}`,
      {
        errorCode: SENTINELS.apiToken,
        reasonCode: SENTINELS.cronSecret,
        connectionId: SENTINELS.vaultKeys,
        ...({ message: SENTINELS.clientSecret, title: SENTINELS.email } as Record<string, unknown>),
      },
      { tenantKey: SENTINELS.oauthState },
    );
    await opLog('JOB_STEP', { count: 3, durationMs: 120, errorCode: 'RATE_LIMITED' }, { tenantKey: ACTOR });
    expect(seen.opLogRows).toHaveLength(2);
    expect(seen.opLogRows[1]).toMatchObject({ event: 'JOB_STEP', data: { count: 3, errorCode: 'RATE_LIMITED' } });
    expectNoSecrets();
  });
});

describe('redactSecrets', () => {
  it('replaces configured values, their pieces and credential-shaped strings', () => {
    const text = `a ${SENTINELS.apiToken} b ${SENTINELS.vaultKey} c Bearer abcdef1234567890 d access_token=xyz12345 e ok-words`;
    const out = redactSecrets(text);
    for (const value of SECRET_VALUES) expect(out).not.toContain(value);
    expect(out).toContain('ok-words');
    expect(out).toContain('Bearer [redacted]');
    expect(out).toContain('access_token=[redacted]');
  });

  it('leaves short or ordinary values alone', () => {
    process.env.CRON_SECRET = 'short';
    expect(redactSecrets('the word short stays')).toBe('the word short stays');
  });
});
