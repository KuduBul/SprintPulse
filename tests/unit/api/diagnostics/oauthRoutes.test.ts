import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  flagOn: true,
  user: { id: 'user-1' } as { id: string } | null,
  svc: {
    startOAuth: vi.fn(),
    handleCallback: vi.fn(),
    selectSite: vi.fn(),
    getPendingSites: vi.fn(),
  },
}));

vi.mock('@/lib/diagnostics/flag', () => ({ isDiagnosticsEnabled: () => h.flagOn }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
vi.mock('@/lib/services/oauthService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/oauthService')>();
  return { ...actual, oauthService: h.svc };
});

import {
  OAuthCallbackFailedError,
  OAuthCallbackRejectedError,
  OAuthPendingNotFoundError,
  OAuthSiteNotAllowedError,
} from '@/lib/services/oauthService';
import { ConnectionConfigError } from '@/lib/services/connectionService';
import { GET as start } from '@/app/api/diagnostics/oauth/start/route';
import { GET as callback } from '@/app/api/diagnostics/oauth/callback/route';
import { POST as selectSite } from '@/app/api/diagnostics/oauth/select-site/route';
import { GET as pending } from '@/app/api/diagnostics/oauth/pending/route';

const BASE = 'https://app.example.com';
const UUID = '5b0f3a4e-8f3b-4c0e-9a55-0d6c2f1e7a11';
const STATE = 'STATE_SECRET_VALUE';
const CODE = 'AUTH_CODE_SECRET';
const PROVIDER_ERR = 'access_denied_with_provider_text';

function cb(query: Record<string, string>, cookie: string | null = 'sp_oauth_nonce=nonce-1') {
  const url = new URL('/api/diagnostics/oauth/callback', BASE);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

function post(body: unknown, contentType = 'application/json') {
  return new Request(`${BASE}/api/diagnostics/oauth/select-site`, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function location(res: Response): URL {
  return new URL(res.headers.get('location')!);
}

beforeEach(() => {
  h.flagOn = true;
  h.user = { id: 'user-1' };
  Object.values(h.svc).forEach((f) => f.mockReset());
});

describe('flag off', () => {
  it('returns 404 and never calls the service', async () => {
    h.flagOn = false;
    const responses = [
      await start(new Request(`${BASE}/api/diagnostics/oauth/start`)),
      await callback(cb({ state: STATE, code: CODE })),
      await selectSite(post({ pendingId: UUID, siteId: 'c' })),
      await pending(new Request(`${BASE}/api/diagnostics/oauth/pending?pendingId=${UUID}`)),
    ];
    expect(responses.map((r) => r.status)).toEqual([404, 404, 404, 404]);
    for (const f of Object.values(h.svc)) expect(f).not.toHaveBeenCalled();
  });
});

describe('unauthenticated', () => {
  it('callback is 401 and does not consume state', async () => {
    h.user = null;
    const res = await callback(cb({ state: STATE, code: CODE }));
    expect(res.status).toBe(401);
    expect(h.svc.handleCallback).not.toHaveBeenCalled();
    expect(JSON.stringify(await res.json())).not.toContain(STATE);
  });

  it('start, select-site and pending are 401 without service calls', async () => {
    h.user = null;
    expect((await start(new Request(`${BASE}/x`))).status).toBe(401);
    expect((await selectSite(post({ pendingId: UUID, siteId: 'c' }))).status).toBe(401);
    expect((await pending(new Request(`${BASE}/x?pendingId=${UUID}`))).status).toBe(401);
    for (const f of Object.values(h.svc)) expect(f).not.toHaveBeenCalled();
  });
});

describe('GET /oauth/start', () => {
  it('sets the HttpOnly nonce cookie and 302s to the authorization URL', async () => {
    h.svc.startOAuth.mockResolvedValue({
      authorizationUrl: 'https://auth.atlassian.com/authorize?state=abc',
      nonce: 'NONCE',
      cookie: {
        name: 'sp_oauth_nonce',
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 600,
      },
    });
    const res = await start(new Request(`${BASE}/api/diagnostics/oauth/start`));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://auth.atlassian.com/authorize?state=abc');
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toContain('sp_oauth_nonce=NONCE');
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/Max-Age=600/i);
    expect(h.svc.startOAuth).toHaveBeenCalledWith('user-1');
  });

  it('missing env maps to a 500 naming only the variable', async () => {
    h.svc.startOAuth.mockRejectedValue(new ConnectionConfigError('JIRA_OAUTH_CLIENT_ID'));
    const res = await start(new Request(`${BASE}/x`));
    expect(res.status).toBe(500);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('JIRA_OAUTH_CLIENT_ID');
  });
});

describe('GET /oauth/callback', () => {
  it('passes validated query + cookie nonce to the service', async () => {
    h.svc.handleCallback.mockResolvedValue({ status: 'no_sites' });
    await callback(cb({ state: STATE, code: CODE }));
    expect(h.svc.handleCallback).toHaveBeenCalledWith('user-1', {
      state: STATE,
      code: CODE,
      error: null,
      nonceFromCookie: 'nonce-1',
    });
  });

  it.each([
    ['connected', { status: 'connected', connection: {} }, 'connected'],
    ['denied', { status: 'denied' }, 'denied'],
    ['no_sites', { status: 'no_sites' }, 'no_sites'],
  ])('maps %s to ?result=%s', async (_n, result, code) => {
    h.svc.handleCallback.mockResolvedValue(result);
    const res = await callback(cb({ state: STATE, code: CODE }));
    expect(res.status).toBe(302);
    const loc = location(res);
    expect(loc.pathname).toBe('/admin/diagnostics/connections');
    expect(loc.searchParams.get('result')).toBe(code);
  });

  it('site selection redirects to the picker with only the pendingId', async () => {
    h.svc.handleCallback.mockResolvedValue({
      status: 'site_selection_required',
      needsSiteSelection: true,
      pendingId: UUID,
      sites: [{ id: 'a', name: 'Alpha', url: 'https://a.example' }],
    });
    const res = await callback(cb({ state: STATE, code: CODE }));
    const loc = location(res);
    expect(loc.pathname).toBe('/admin/diagnostics/connections/select-site');
    expect([...loc.searchParams.keys()]).toEqual(['pendingId']);
    expect(loc.searchParams.get('pendingId')).toBe(UUID);
    expect(res.headers.get('location')).not.toContain('Alpha');
  });

  it.each([
    [new OAuthCallbackRejectedError('STATE_UNKNOWN'), 'rejected'],
    [new OAuthCallbackFailedError('OAUTH_HTTP_400'), 'failed'],
    [new Error(`boom ${CODE} ${STATE}`), 'failed'],
  ])('maps thrown %s to ?result=%s', async (err, code) => {
    h.svc.handleCallback.mockRejectedValue(err);
    const res = await callback(cb({ state: STATE, code: CODE }));
    expect(res.status).toBe(302);
    expect(location(res).searchParams.get('result')).toBe(code);
  });

  it('never reflects state, code, error text or tokens in the redirect or body', async () => {
    const cases: unknown[] = [
      { status: 'denied' },
      { status: 'no_sites' },
      { status: 'connected', connection: {} },
      new OAuthCallbackRejectedError('NONCE_MISMATCH'),
      new OAuthCallbackFailedError('X'),
    ];
    for (const c of cases) {
      if (c instanceof Error) h.svc.handleCallback.mockRejectedValue(c);
      else h.svc.handleCallback.mockResolvedValue(c);
      const res = await callback(
        cb({ state: STATE, code: CODE, error: PROVIDER_ERR }, 'sp_oauth_nonce=NONCE_SECRET'),
      );
      const everything = `${res.headers.get('location')}\n${await res.text()}`;
      for (const secret of [STATE, CODE, PROVIDER_ERR, 'NONCE_SECRET']) {
        expect(everything).not.toContain(secret);
      }
      expect([...location(res).searchParams.keys()]).toEqual(['result']);
    }
  });

  it('clears the nonce cookie on success and on rejection', async () => {
    for (const outcome of ['ok', 'reject'] as const) {
      if (outcome === 'ok') h.svc.handleCallback.mockResolvedValue({ status: 'denied' });
      else h.svc.handleCallback.mockRejectedValue(new OAuthCallbackRejectedError('STATE_UNKNOWN'));
      const res = await callback(cb({ state: STATE, code: CODE }));
      const cookie = res.headers.get('set-cookie')!;
      expect(cookie).toContain('sp_oauth_nonce=;');
      expect(cookie).toMatch(/Max-Age=0/i);
      expect(cookie).toMatch(/HttpOnly/i);
    }
  });

  it('rejects over-long query values before the service (400, no state use)', async () => {
    const res = await callback(cb({ state: STATE, code: 'x'.repeat(2049) }));
    expect(res.status).toBe(400);
    expect(h.svc.handleCallback).not.toHaveBeenCalled();
  });

  it('missing config surfaces a variable-name-only 500', async () => {
    h.svc.handleCallback.mockRejectedValue(new ConnectionConfigError('JIRA_OAUTH_CLIENT_SECRET'));
    const res = await callback(cb({ state: STATE, code: CODE }));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('JIRA_OAUTH_CLIENT_SECRET');
  });
});

describe('POST /oauth/select-site', () => {
  it('validates the body before the service', async () => {
    expect((await selectSite(post({ pendingId: 'not-a-uuid', siteId: 'c' }))).status).toBe(400);
    expect((await selectSite(post({ pendingId: UUID }))).status).toBe(400);
    expect((await selectSite(post({ pendingId: UUID, siteId: 'x'.repeat(2049) }))).status).toBe(400);
    expect((await selectSite(post('{not json'))).status).toBe(400);
    expect((await selectSite(post({}, 'text/plain'))).status).toBe(415);
    expect(h.svc.selectSite).not.toHaveBeenCalled();
  });

  it('returns the ConnectionDTO', async () => {
    h.svc.selectSite.mockResolvedValue({ id: 'conn-1', siteId: 'cloud-b' });
    const res = await selectSite(post({ pendingId: UUID, siteId: 'cloud-b' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'conn-1', siteId: 'cloud-b' });
    expect(h.svc.selectSite).toHaveBeenCalledWith('user-1', { pendingId: UUID, cloudId: 'cloud-b' });
  });

  it('maps pending-not-found to the generic 404 and a foreign site to 400', async () => {
    h.svc.selectSite.mockRejectedValueOnce(new OAuthPendingNotFoundError());
    const missing = await selectSite(post({ pendingId: UUID, siteId: 'c' }));
    expect(missing.status).toBe(404);

    h.svc.selectSite.mockRejectedValueOnce(new OAuthSiteNotAllowedError());
    const bad = await selectSite(post({ pendingId: UUID, siteId: 'c' }));
    expect(bad.status).toBe(400);

    // The 404 body is identical to an ordinary tenant not-found.
    h.svc.selectSite.mockRejectedValueOnce(new OAuthPendingNotFoundError());
    const again = await selectSite(post({ pendingId: UUID, siteId: 'c' }));
    expect(await again.json()).toEqual(await missing.json());
  });
});

describe('GET /oauth/pending', () => {
  const req = (q: string) => new Request(`${BASE}/api/diagnostics/oauth/pending${q}`);

  it('validates pendingId and returns the site list', async () => {
    expect((await pending(req(''))).status).toBe(400);
    expect((await pending(req('?pendingId=nope'))).status).toBe(400);
    expect(h.svc.getPendingSites).not.toHaveBeenCalled();

    h.svc.getPendingSites.mockResolvedValue([{ id: 'a', name: 'A', url: 'https://a.example' }]);
    const res = await pending(req(`?pendingId=${UUID}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: 'a', name: 'A', url: 'https://a.example' }]);
    expect(h.svc.getPendingSites).toHaveBeenCalledWith('user-1', UUID);
  });

  it('404s for a missing, foreign or expired pending selection', async () => {
    h.svc.getPendingSites.mockRejectedValue(new OAuthPendingNotFoundError());
    expect((await pending(req(`?pendingId=${UUID}`))).status).toBe(404);
  });
});
