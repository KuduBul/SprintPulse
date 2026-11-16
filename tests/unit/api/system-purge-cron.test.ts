/**
 * Bug condition exploration test for the daily purge cron (daily-purge-cron-fix).
 *
 * Property 1: Bug Condition - Authorized cron GET runs the purge once and returns its result.
 * Vercel Cron calls GET /api/system/purge with `Authorization: Bearer <CRON_SECRET>`.
 * On unfixed code the route only exports POST (wrapped in withAuth), so this test is
 * EXPECTED TO FAIL there; the failure confirms the bug.
 *
 * **Validates: Requirements 1.1, 1.2, 2.1**
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { unauthorizedError } from '@/lib/api/errors';

const MOCK_USER_ID = 'test-user-id';
const authState = { hasSession: true };

// Same pass-through as tests/unit/api/system-purge.test.ts, plus a switch to simulate "no session".
vi.mock('@/middleware/authGuard', () => ({
  withAuth: (handler: Function) => (request?: Request, context?: any) =>
    authState.hasSession
      ? handler(request, { userId: MOCK_USER_ID, ...context })
      : unauthorizedError('Authentication required'),
}));

vi.mock('@/lib/services', () => ({
  retentionService: {
    purge: vi.fn(),
  },
}));

import { retentionService } from '@/lib/services';
import * as mod from '@/app/api/system/purge/route';

const URL = 'http://localhost/api/system/purge';

// Fake secrets generated in the test: printable ASCII without spaces (valid header bytes),
// long enough that they cannot coincidentally appear inside a JSON body of small counts.
const secretArb = fc.stringMatching(/^[\x21-\x7e]{16,64}$/);
const purgeResultArb = fc.record({
  responsesDeleted: fc.nat(),
  auditLogsDeleted: fc.nat(),
  pollsHardDeleted: fc.nat(),
});

describe('daily purge cron: GET /api/system/purge (bug condition exploration)', () => {
  const originalSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    authState.hasSession = true;
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  });

  it('exports a GET handler', () => {
    expect(typeof (mod as Record<string, unknown>).GET).toBe('function');
  });

  it('exports route segment config dynamic = force-dynamic and runtime = nodejs', () => {
    const m = mod as Record<string, unknown>;
    expect(m.dynamic).toBe('force-dynamic');
    expect(m.runtime).toBe('nodejs');
  });

  it('authorized GET returns 200 with the PurgeResult and calls purge exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(secretArb, purgeResultArb, async (secret, result) => {
        vi.mocked(retentionService.purge).mockReset();
        vi.mocked(retentionService.purge).mockResolvedValue(result);
        process.env.CRON_SECRET = secret;

        const GET = (mod as Record<string, unknown>).GET as
          | ((req: Request) => Promise<Response>)
          | undefined;
        expect(typeof GET).toBe('function');

        const response = await GET!(
          new Request(URL, { method: 'GET', headers: { Authorization: `Bearer ${secret}` } })
        );
        const text = await response.text();

        expect(response.status).toBe(200);
        expect(JSON.parse(text)).toEqual(result);
        expect(retentionService.purge).toHaveBeenCalledTimes(1);
        expect(text).not.toContain(secret);
      }),
      { numRuns: 50 }
    );
  });

  it('POST ignores a valid bearer header: no session -> 401 and purge not called', async () => {
    await fc.assert(
      fc.asyncProperty(secretArb, async (secret) => {
        vi.mocked(retentionService.purge).mockReset();
        authState.hasSession = false;
        process.env.CRON_SECRET = secret;

        const response = await mod.POST(
          new Request(URL, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } })
        );

        expect(response.status).toBe(401);
        expect(retentionService.purge).not.toHaveBeenCalled();
      }),
      { numRuns: 50 }
    );
  });
});

/**
 * Unit tests for the fixed cron GET: fail-closed auth, error shape, no secret leakage.
 *
 * **Validates: Requirements 2.2, 2.3, 2.4, 2.5, 2.9**
 */
describe('daily purge cron: GET /api/system/purge (unit)', () => {
  const GET = (mod as Record<string, unknown>).GET as (req: Request) => Promise<Response>;
  const originalSecret = process.env.CRON_SECRET;
  // Generated per run; never a real credential.
  const secret = `test-${crypto.randomUUID()}`;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  const get = (authorization?: string) =>
    GET(
      new Request(URL, {
        method: 'GET',
        headers: authorization === undefined ? {} : { Authorization: authorization },
      })
    );

  const consoleText = () =>
    [...errorSpy.mock.calls, ...logSpy.mock.calls].map((args) => args.map(String).join(' ')).join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    authState.hasSession = true;
    process.env.CRON_SECRET = secret;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  });

  it('CRON_SECRET unset -> 500 INTERNAL_ERROR, purge not called', async () => {
    delete process.env.CRON_SECRET;
    const response = await get(`Bearer ${secret}`);
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({
      error: { code: 'INTERNAL_ERROR', message: expect.any(String) },
    });
    expect(retentionService.purge).not.toHaveBeenCalled();
    expect(text).not.toContain(secret);
    expect(consoleText()).not.toContain(secret);
  });

  it('CRON_SECRET empty with header "Bearer " -> 500 INTERNAL_ERROR, purge not called', async () => {
    process.env.CRON_SECRET = '';
    const response = await get('Bearer ');

    expect(response.status).toBe(500);
    expect((await response.json()).error.code).toBe('INTERNAL_ERROR');
    expect(retentionService.purge).not.toHaveBeenCalled();
  });

  it.each([
    ['missing header', undefined],
    ['wrong token', 'Bearer wrong-token-value'],
    ['wrong scheme', `Basic ${secret}`],
  ])('%s -> 401 UNAUTHORIZED, purge not called', async (_label, header) => {
    const response = await get(header);
    const text = await response.text();

    expect(response.status).toBe(401);
    expect(JSON.parse(text).error.code).toBe('UNAUTHORIZED');
    expect(retentionService.purge).not.toHaveBeenCalled();
    expect(text).not.toContain(secret);
    if (header) expect(text).not.toContain(header);
    expect(consoleText()).not.toContain(secret);
  });

  it('purge rejects -> 500 INTERNAL_ERROR with no error detail', async () => {
    vi.mocked(retentionService.purge).mockRejectedValue(new Error('db exploded: detail-xyz'));
    const response = await get(`Bearer ${secret}`);
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(text).error.code).toBe('INTERNAL_ERROR');
    expect(text).not.toContain('detail-xyz');
    expect(text).not.toContain(secret);
    expect(consoleText()).not.toContain('detail-xyz');
    expect(consoleText()).not.toContain(secret);
  });

  it('success with no extra steps -> body equals exactly the PurgeResult, nothing leaked', async () => {
    const result = { responsesDeleted: 3, auditLogsDeleted: 1, pollsHardDeleted: 0 };
    vi.mocked(retentionService.purge).mockResolvedValue(result);
    const response = await get(`Bearer ${secret}`);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toStrictEqual(result);
    expect(retentionService.purge).toHaveBeenCalledTimes(1);
    expect(text).not.toContain(secret);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('POST without a session is still 401 and does not purge', async () => {
    authState.hasSession = false;
    const response = await mod.POST(new Request(URL, { method: 'POST' }));

    expect(response.status).toBe(401);
    expect(retentionService.purge).not.toHaveBeenCalled();
  });
});
