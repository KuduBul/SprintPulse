/**
 * Property FX-F1: both flags must be exactly "true".
 * Validates: Requirements 1.1 (flow-experiment-support).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  isDiagnosticsEnabled,
  isExperimentsEnabled,
  isExperimentsNavEnabled,
} from '@/lib/diagnostics/flag';
import { withDiagnosticsFlag, withExperimentsFlag } from '@/lib/api/diagnosticsGuard';

const DIAG = 'NEXT_PUBLIC_DIAGNOSTICS_ENABLED';
const EXP = 'DIAGNOSTICS_EXPERIMENTS_ENABLED';
const EXP_PUBLIC = 'NEXT_PUBLIC_DIAGNOSTICS_EXPERIMENTS_ENABLED';

/** undefined means unset. */
function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) vi.stubEnv(name, undefined as unknown as string);
  else vi.stubEnv(name, value);
}

const notExactlyTrue = fc.oneof(
  fc.constantFrom('TRUE', 'True', '1', '', ' true', 'true ', 'yes', 'false', 'tru', 'true\n', undefined),
  fc.string().filter((s) => s !== 'true'),
);

afterEach(() => vi.unstubAllEnvs());

describe('experiments flag predicates', () => {
  it('is on only for the exact string "true"', () => {
    setEnv(EXP, 'true');
    expect(isExperimentsEnabled()).toBe(true);
    fc.assert(
      fc.property(notExactlyTrue, (value) => {
        setEnv(EXP, value);
        return isExperimentsEnabled() === false;
      }),
    );
  });

  it('the named bad values are all off', () => {
    for (const v of ['TRUE', '1', '', ' true', undefined]) {
      setEnv(EXP, v);
      expect(isExperimentsEnabled()).toBe(false);
    }
  });

  it('nav check needs both public variables exactly "true"', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant('true'), notExactlyTrue),
        fc.oneof(fc.constant('true'), notExactlyTrue),
        (a, b) => {
          setEnv(DIAG, a);
          setEnv(EXP_PUBLIC, b);
          return isExperimentsNavEnabled() === (a === 'true' && b === 'true');
        },
      ),
    );
  });

  it('the server check ignores the public variable', () => {
    setEnv(EXP, undefined);
    setEnv(EXP_PUBLIC, 'true');
    expect(isExperimentsEnabled()).toBe(false);
  });
});

describe('route guard composition', () => {
  it('calls the handler only when both flags are exactly "true"', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant('true'), notExactlyTrue),
        fc.oneof(fc.constant('true'), notExactlyTrue),
        async (diag, exp) => {
          setEnv(DIAG, diag);
          setEnv(EXP, exp);
          const handler = vi.fn(async () => new Response('ok', { status: 200 }));
          const route = withDiagnosticsFlag(withExperimentsFlag(handler));
          const res = await route();
          const bothOn = diag === 'true' && exp === 'true';
          if (bothOn) return res.status === 200 && handler.mock.calls.length === 1;
          const body = (await res.json()) as { error: { code: string } };
          return res.status === 404 && body.error.code === 'NOT_FOUND' && handler.mock.calls.length === 0;
        },
      ),
    );
  });

  it('withExperimentsFlag alone returns not-found without calling the handler', async () => {
    setEnv(EXP, 'TRUE');
    const handler = vi.fn(() => new Response('ok'));
    const res = await withExperimentsFlag(handler)();
    expect(res.status).toBe(404);
    expect(handler).not.toHaveBeenCalled();
  });

  it('diagnostics flag stays the outer check', () => {
    setEnv(DIAG, 'true');
    expect(isDiagnosticsEnabled()).toBe(true);
  });
});
