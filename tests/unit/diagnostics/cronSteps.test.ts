/**
 * Unit tests for the diagnostics cron steps (task 25.6; R1.4, R11.9, R30.5).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ dbTouched: vi.fn() }));

vi.mock('@/middleware/authGuard', () => ({ withAuth: (handler: unknown) => handler }));
vi.mock('@/lib/services', () => ({ retentionService: { purge: vi.fn() } }));
// Any import of a diagnostics service or the client would be a DB touch.
vi.mock('@/lib/db/client', () => {
  h.dbTouched();
  return { prisma: {} };
});
vi.mock('server-only', () => ({}));

import { retentionService } from '@/lib/services';
import { runDiagnosticsCronSteps, settle } from '@/lib/diagnostics/cron';
import { GET } from '@/app/api/system/purge/route';

const NOW = new Date('2030-06-15T02:00:00.000Z');
const PURGE = { responsesDeleted: 3, auditLogsDeleted: 2, pollsHardDeleted: 1 };

beforeEach(() => {
  h.dbTouched.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(retentionService.purge).mockReset();
  vi.mocked(retentionService.purge).mockResolvedValue(PURGE);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('runDiagnosticsCronSteps', () => {
  it('returns { skipped: true } and calls nothing while the flag is off', async () => {
    const purgeEvidence = vi.fn();
    const sweepJobs = vi.fn();
    const result = await runDiagnosticsCronSteps(NOW, { isEnabled: () => false, purgeEvidence, sweepJobs });
    expect(result).toEqual({ skipped: true });
    expect(purgeEvidence).not.toHaveBeenCalled();
    expect(sweepJobs).not.toHaveBeenCalled();
    expect(h.dbTouched).not.toHaveBeenCalled();
  });

  it('with the real flag unset, loads no diagnostics service and no database client', async () => {
    vi.stubEnv('NEXT_PUBLIC_DIAGNOSTICS_ENABLED', '');
    expect(await runDiagnosticsCronSteps(NOW)).toEqual({ skipped: true });
    expect(h.dbTouched).not.toHaveBeenCalled();
  });

  it('treats anything but exactly "true" as off', async () => {
    for (const value of ['TRUE', 'True', ' true', '1', 'yes']) {
      vi.stubEnv('NEXT_PUBLIC_DIAGNOSTICS_ENABLED', value);
      expect(await runDiagnosticsCronSteps(NOW)).toEqual({ skipped: true });
    }
  });

  it('runs both steps, retention first, when the flag is on', async () => {
    const order: string[] = [];
    const result = await runDiagnosticsCronSteps(NOW, {
      isEnabled: () => true,
      purgeEvidence: async () => (order.push('retention'), { counts: {} }),
      sweepJobs: async () => (order.push('sweep'), { claimed: 0 }),
    });
    expect(order).toEqual(['retention', 'sweep']);
    expect(result).toEqual({
      skipped: false,
      evidence: { ok: true, value: { counts: {} } },
      sweep: { ok: true, value: { claimed: 0 } },
    });
  });

  it('leaves the sweep unaffected when retention throws, and the reverse', async () => {
    const a = await runDiagnosticsCronSteps(NOW, {
      isEnabled: () => true,
      purgeEvidence: async () => {
        throw new TypeError('row value SECRET-TITLE');
      },
      sweepJobs: async () => ({ claimed: 1 }),
    });
    expect(a).toEqual({
      skipped: false,
      evidence: { ok: false, errorCode: 'TypeError' },
      sweep: { ok: true, value: { claimed: 1 } },
    });
    const b = await runDiagnosticsCronSteps(NOW, {
      isEnabled: () => true,
      purgeEvidence: async () => ({ counts: {} }),
      sweepJobs: async () => {
        throw new RangeError('x');
      },
    });
    expect(b).toMatchObject({ evidence: { ok: true }, sweep: { ok: false, errorCode: 'RangeError' } });
    expect(JSON.stringify([a, b])).not.toContain('SECRET-TITLE');
  });

  it('gives the sweep a budget that shrinks with the time retention used', async () => {
    let clock = 0;
    const sweepJobs = vi.fn(async () => ({}));
    await runDiagnosticsCronSteps(NOW, {
      isEnabled: () => true,
      nowMs: () => clock,
      purgeEvidence: async () => {
        clock += 20_000;
        return {};
      },
      sweepJobs,
    });
    // Default function limit 60 s, 10 s margin, 20 s spent: 30 s left.
    expect(sweepJobs).toHaveBeenCalledWith(NOW, { budgetSeconds: 30 });
  });
});

describe('settle', () => {
  it('never throws and reports only the error class', async () => {
    expect(await settle(async () => 5)).toEqual({ ok: true, value: 5 });
    expect(
      await settle(async () => {
        throw new Error('secret');
      }),
    ).toEqual({ ok: false, errorCode: 'Error' });
  });
});

describe('GET /api/system/purge with diagnostics steps', () => {
  const SECRET = 'cron-secret-for-tests-0123456789';
  const call = (headers: Record<string, string> = {}) =>
    GET(new Request('http://localhost/api/system/purge', { headers }));

  beforeEach(() => {
    vi.stubEnv('CRON_SECRET', SECRET);
  });

  it('flag off: the body is exactly the existing purge result', async () => {
    vi.stubEnv('NEXT_PUBLIC_DIAGNOSTICS_ENABLED', '');
    const res = await call({ authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(200);
    expect(await res.json()).toStrictEqual(PURGE);
    expect(h.dbTouched).not.toHaveBeenCalled();
  });

  it('an unauthorised call never reaches the diagnostics steps or the purge', async () => {
    vi.stubEnv('NEXT_PUBLIC_DIAGNOSTICS_ENABLED', 'true');
    const cron = await import('@/lib/diagnostics/cron');
    const spy = vi.spyOn(cron, 'runDiagnosticsCronSteps');
    for (const headers of [{} as Record<string, string>, { authorization: 'Bearer wrong' }, { authorization: SECRET }]) {
      const res = await call(headers);
      expect(res.status).toBe(401);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(retentionService.purge).not.toHaveBeenCalled();
    expect(h.dbTouched).not.toHaveBeenCalled();
  });

  it('flag on and both steps failing: the purge result and status are unchanged, plus a diagnostics field', async () => {
    vi.stubEnv('NEXT_PUBLIC_DIAGNOSTICS_ENABLED', 'true');
    // The real services are loaded lazily; their calls fail against the empty fake client.
    const res = await call({ authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject(PURGE);
    expect(body.diagnostics.skipped).toBe(false);
    expect(body.diagnostics.evidence.ok).toBe(false);
    expect(body.diagnostics.sweep.ok).toBe(false);
  });
});
