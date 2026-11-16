/**
 * Feature: daily-purge-cron-fix
 * Property 5: Fail Closed - Unauthorized or misconfigured cron GET never purges
 * (design Properties 1 and 2 at scale)
 *
 * Kept separate from purgeCron.prop.test.ts, which runs the real retention service
 * with a partial `@/lib/config` mock; this file mocks `@/lib/services` instead.
 *
 * **Validates: Requirements 2.1, 2.2, 2.3, 2.4**
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fc from 'fast-check';

vi.mock('@/middleware/authGuard', () => ({
  withAuth: (handler: Function) => handler,
}));

vi.mock('@/lib/services', () => ({
  retentionService: { purge: vi.fn() },
}));

import { retentionService } from '@/lib/services';
import { GET } from '@/app/api/system/purge/route';

/**
 * The route only reads `request.headers.get('authorization')`. A minimal stub hands it the
 * raw header so arbitrary strings and whitespace padding reach the handler unnormalised
 * (a real `Request` trims padding and rejects non-ByteString values).
 */
const requestWith = (header: string | null) =>
  ({
    headers: { get: (name: string) => (name.toLowerCase() === 'authorization' ? header : null) },
  }) as unknown as Request;

// Secrets are long so a leak check against the short error JSON cannot pass or fail by coincidence.
const secretArb = fc.oneof(
  fc.constant(undefined),
  fc.constant(''),
  fc.string({ minLength: 16, maxLength: 64 })
);

const flipCase = (s: string) =>
  s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

const nearMisses = (s: string): string[] => [
  `bearer ${s}`, // case change: scheme
  `BEARER ${s}`,
  `Bearer ${flipCase(s)}`, // case change: token
  `Bearer  ${s}`, // extra space
  `Bearer${s}`, // missing space
  ` Bearer ${s}`, // whitespace padding
  `Bearer ${s} `,
  `\tBearer ${s}\n`,
  `Bearer ${s.slice(0, -1)}`, // prefix of the secret
  `Bearer ${s}x`, // extension
  `Bearer x${s}`,
  `Basic ${s}`, // wrong scheme
  `Token ${s}`,
  `${s}`,
  'Bearer ', // empty token
];

const caseArb = secretArb.chain((secret) => {
  const s = secret ?? '';
  const header = fc.oneof(
    fc.constant(null),
    fc.string(),
    fc.string().map((t) => `Bearer ${t}`),
    fc.constantFrom(...nearMisses(s)),
    fc.constant(`Bearer ${s}`) // correct header
  );
  return fc.tuple(fc.constant(secret), header);
});

const purgeResultArb = fc.record({
  responsesDeleted: fc.nat(),
  auditLogsDeleted: fc.nat(),
  pollsHardDeleted: fc.nat(),
});

describe('Property 5: Fail Closed - cron GET auth', () => {
  const originalSecret = process.env.CRON_SECRET;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    vi.mocked(retentionService.purge).mockReset();
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  });

  it('purges iff the secret is set and the header is exactly `Bearer <secret>`; never leaks', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, purgeResultArb, async ([secret, header], result) => {
        vi.mocked(retentionService.purge).mockReset();
        vi.mocked(retentionService.purge).mockResolvedValue(result);
        errorSpy.mockClear();
        logSpy.mockClear();
        warnSpy.mockClear();
        if (secret === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = secret;

        const response = await GET(requestWith(header));
        const text = await response.text();

        const authorized = !!secret && header === `Bearer ${secret}`;
        if (authorized) {
          expect(response.status).toBe(200);
          expect(JSON.parse(text)).toEqual(result);
          expect(retentionService.purge).toHaveBeenCalledTimes(1);
        } else {
          expect(retentionService.purge).not.toHaveBeenCalled();
          expect(response.status).toBe(secret ? 401 : 500);
          expect(JSON.parse(text).error.code).toBe(secret ? 'UNAUTHORIZED' : 'INTERNAL_ERROR');
        }

        const consoleText = [...errorSpy.mock.calls, ...logSpy.mock.calls, ...warnSpy.mock.calls]
          .map((args) => args.map(String).join(' '))
          .join('\n');
        // Only values long enough to be meaningful; short ones could match JSON keys by chance.
        for (const value of [secret, header]) {
          if (value && value.length >= 16) {
            expect(text).not.toContain(value);
            expect(consoleText).not.toContain(value);
          }
        }
      }),
      { numRuns: 300 }
    );
  });
});
