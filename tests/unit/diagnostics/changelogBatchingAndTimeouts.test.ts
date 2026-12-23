// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import {
  batchChangelogIds,
  clampBatchSize,
  DEFAULT_BATCH_SIZE,
  MIN_BATCH_SIZE,
  MAX_BATCH_SIZE,
} from '@/lib/diagnostics/core/pagination';
import { createJiraHttpClient, DEFAULT_REQUEST_TIMEOUT_MS } from '@/lib/diagnostics/connectors/jira/httpClient';
import { isTransientRequestError } from '@/lib/services/extractionPhases';

const ids = (n: number) => Array.from({ length: n }, (_, i) => String(10_000 + i));

describe('changelog batching (R10.2)', () => {
  it('defaults to small batches so one bulk request stays inside the function limit', () => {
    expect(DEFAULT_BATCH_SIZE).toBe(50);
    expect(MIN_BATCH_SIZE).toBe(25);
    expect(MAX_BATCH_SIZE).toBe(500);
    const batches = batchChangelogIds(ids(501));
    expect(batches).toHaveLength(11);
    expect(batches.slice(0, 10).every((b) => b.length === 50)).toBe(true);
    expect(batches[10]).toHaveLength(1);
  });

  it('clamps an explicit size into [25, 500]', () => {
    expect(clampBatchSize(10)).toBe(25);
    expect(clampBatchSize(1_000)).toBe(500);
    expect(clampBatchSize(120.9)).toBe(120);
    expect(clampBatchSize(Number.NaN)).toBe(50);
  });

  it('covers every ID exactly once, never exceeds the size, and is the same for any input order', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 1_000_000 }).map(String), { maxLength: 400 }),
        fc.integer({ min: 25, max: 500 }),
        (list, size) => {
          const batches = batchChangelogIds(list, size);
          const flat = batches.flat();
          expect(new Set(flat).size).toBe(list.length);
          expect(flat.length).toBe(list.length);
          for (const b of batches) expect(b.length).toBeLessThanOrEqual(size);
          if (list.length > 0 && list.length <= size) expect(batches).toHaveLength(1);
          expect(batchChangelogIds([...list].reverse(), size)).toEqual(batches);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('Jira request timeout', () => {
  it('aborts any request (not only the health check) after the default timeout', async () => {
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });
      const client = createJiraHttpClient({
        siteUrl: 'https://example.atlassian.net',
        credentials: { email: 'person@example.invalid', apiToken: 'synthetic-token' },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      const pending = client.send({
        endpoint: 'changelog_bulk',
        path: '/rest/api/3/changelog/bulkfetch',
        body: { issueIdsOrKeys: ['1'], fieldIds: [] },
      });
      const settled = pending.catch((e: unknown) => e);
      expect(seenSignal).toBeDefined();
      await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
      expect(seenSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = (await settled) as Error;
      expect(error.name).toBe('AbortError');
      expect(isTransientRequestError(error)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the request timeout well under the 60 s function limit', () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(25_000);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBeLessThan(60_000 / 2);
  });
});

describe('isTransientRequestError', () => {
  const named = (name: string, message = 'x') => Object.assign(new Error(message), { name });

  it('treats timeouts and network failures as transient', () => {
    expect(isTransientRequestError(named('AbortError'))).toBe(true);
    expect(isTransientRequestError(named('TimeoutError'))).toBe(true);
    expect(isTransientRequestError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientRequestError(Object.assign(new Error('socket'), { cause: { code: 'ECONNRESET' } }))).toBe(true);
    expect(isTransientRequestError(Object.assign(new Error('undici'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true);
  });

  it('does not hide real defects', () => {
    expect(isTransientRequestError(new Error('Endpoint not allow-listed'))).toBe(false);
    expect(isTransientRequestError(new TypeError('Cannot read properties of undefined'))).toBe(false);
    expect(isTransientRequestError(new RangeError('bad'))).toBe(false);
    expect(isTransientRequestError('a string')).toBe(false);
    expect(isTransientRequestError(null)).toBe(false);
  });
});
