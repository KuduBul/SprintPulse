// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useApi } from '@/lib/hooks/useApi';

function stubFetch(response: Partial<Response> & { json: () => Promise<unknown> }) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, ...response }));
}

afterEach(() => vi.unstubAllGlobals());

describe('useApi response handling', () => {
  it('returns the data for a JSON success', async () => {
    stubFetch({ ok: true, status: 200, json: async () => ({ hello: 'world' }) });
    const { result } = renderHook(() => useApi());
    expect(await result.current.get('/x')).toEqual({ status: 200, data: { hello: 'world' } });
  });

  it('returns the API error for a JSON failure', async () => {
    stubFetch({ ok: false, status: 404, json: async () => ({ error: { code: 'NOT_FOUND', message: 'Resource not found' } }) });
    const { result } = renderHook(() => useApi());
    expect(await result.current.get('/x')).toEqual({
      status: 404,
      error: { code: 'NOT_FOUND', message: 'Resource not found' },
    });
  });

  it('explains a gateway timeout page instead of showing a JSON parser message', async () => {
    stubFetch({
      ok: false,
      status: 504,
      json: async () => {
        throw new SyntaxError('Unexpected token \'A\', "An error o"... is not valid JSON');
      },
    });
    const { result } = renderHook(() => useApi());
    const res = await result.current.post('/api/diagnostics/backfills/x/step');
    expect(res.status).toBe(504);
    expect(res.error?.code).toBe('SERVER_TIMEOUT');
    expect(res.error?.message).toContain('did not answer in time');
    expect(res.error?.message).not.toMatch(/JSON|Unexpected token/);
  });

  it('treats 502 and 503 like a timeout, and other unreadable responses as a bad response', async () => {
    const parseFail = async () => {
      throw new SyntaxError('not json');
    };
    for (const status of [502, 503]) {
      stubFetch({ ok: false, status, json: parseFail });
      const { result } = renderHook(() => useApi());
      expect((await result.current.get('/x')).error?.code).toBe('SERVER_TIMEOUT');
    }
    stubFetch({ ok: false, status: 500, json: parseFail });
    const { result } = renderHook(() => useApi());
    const res = await result.current.get('/x');
    expect(res.error?.code).toBe('BAD_RESPONSE');
    expect(res.error?.message).toContain('HTTP 500');
  });

  it('still reports a network failure as NETWORK_ERROR', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const { result } = renderHook(() => useApi());
    const res = await result.current.get('/x');
    expect(res.status).toBe(0);
    expect(res.error).toEqual({ code: 'NETWORK_ERROR', message: 'offline' });
  });

  it('passes a 204 through without reading a body', async () => {
    const json = vi.fn();
    stubFetch({ ok: true, status: 204, json });
    const { result } = renderHook(() => useApi());
    expect(await result.current.get('/x')).toEqual({ status: 204, data: undefined });
    expect(json).not.toHaveBeenCalled();
  });
});
