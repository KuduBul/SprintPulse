import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  findFirst: vi.fn(async () => null),
  validatePin: vi.fn(async () => null),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/client', () => ({ prisma: { team: { findFirst: h.findFirst } } }));
vi.mock('@/lib/services', () => ({ teamService: { validatePin: h.validatePin } }));

import { createTeamService } from '@/lib/services/teamService';
import { clearRateLimitStore } from '@/middleware/rateLimit';
import { POST } from '@/app/api/teams/validate-pin/route';

const CHARSET = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]+$/;

describe('new team PINs', () => {
  it('are 6 characters from the unambiguous charset', async () => {
    const service = createTeamService();
    const pins = new Set<string>();
    for (let i = 0; i < 200; i++) pins.add(await service.generateUniquePin());
    for (const pin of pins) {
      expect(pin).toHaveLength(6);
      expect(pin).toMatch(CHARSET);
    }
    expect(pins.size).toBeGreaterThan(190);
  });

  it('do not come from Math.random', async () => {
    const spy = vi.spyOn(Math, 'random');
    await createTeamService().generateUniquePin();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('POST /api/teams/validate-pin guessing limit', () => {
  beforeEach(() => {
    clearRateLimitStore();
    h.validatePin.mockClear();
  });

  const call = (ip: string) =>
    POST(
      new Request('http://localhost/api/teams/validate-pin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ pin: 'ABC234' }),
      }),
    );

  it('answers 429 after 10 guesses in a minute from one address', async () => {
    for (let i = 0; i < 10; i++) expect((await call('203.0.113.7')).status).toBe(404);
    expect((await call('203.0.113.7')).status).toBe(429);
    expect(h.validatePin).toHaveBeenCalledTimes(10);
  });

  it('counts each address separately', async () => {
    for (let i = 0; i < 10; i++) await call('203.0.113.8');
    expect((await call('203.0.113.9')).status).toBe(404);
  });
});

describe('security headers', () => {
  it('are configured for every route, with the full CSP enforced', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const config = require('../../../next.config.js');
    const [rule] = await config.headers();
    expect(rule.source).toBe('/:path*');
    const byKey = Object.fromEntries(rule.headers.map((x: { key: string; value: string }) => [x.key, x.value]));
    expect(byKey['X-Content-Type-Options']).toBe('nosniff');
    expect(byKey['X-Frame-Options']).toBe('SAMEORIGIN');
    expect(byKey['Strict-Transport-Security']).toMatch(/max-age=\d+/);
    const csp = byKey['Content-Security-Policy'];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("object-src 'none'");
    // The app loads Inter from Google Fonts and images from Supabase storage.
    expect(csp).toContain('https://fonts.googleapis.com');
    expect(csp).toContain('https://fonts.gstatic.com');
    expect(csp).toContain('https://*.supabase.co');
    expect(byKey['Content-Security-Policy-Report-Only']).toBeUndefined();
    expect(config.poweredByHeader).toBe(false);
  });
});
