import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { formatZodError, validationError } from '@/lib/api/errors';
import { oauthCallbackQuerySchema } from '@/lib/validators/diagnostics';
import {
  OAUTH_NONCE_COOKIE_NAME,
  OAuthCallbackFailedError,
  OAuthCallbackRejectedError,
  oauthService,
} from '@/lib/services/oauthService';
import { ConnectionConfigError } from '@/lib/services/connectionService';
import { mapDiagnosticsError } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CONNECTIONS_PATH = '/admin/diagnostics/connections';
const SELECT_SITE_PATH = '/admin/diagnostics/connections/select-site';

/**
 * Result codes. This is the ONLY information that ever reaches the redirect
 * URL: never `state`, `code`, tokens or provider error text (R2.11).
 */
type OAuthResultCode =
  | 'connected'
  | 'denied'
  | 'no_sites'
  | 'rejected'
  | 'failed';

function redirectTo(
  request: Request,
  path: string,
  params: { result: OAuthResultCode } | { pendingId: string },
): NextResponse {
  const url = new URL(path, request.url);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = NextResponse.redirect(url, 302);
  response.headers.set('Cache-Control', 'no-store');
  // The nonce is single-use: clear it on every outcome of an executed callback.
  response.cookies.set(OAUTH_NONCE_COOKIE_NAME, '', {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
  return response;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0 || part.slice(0, idx).trim() !== name) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * GET /api/diagnostics/oauth/callback — Atlassian redirects the browser here.
 *
 * Composition `withDiagnosticsFlag(withAuth(...))`: flag-off is a 404 and an
 * unauthenticated caller gets withAuth's 401 BEFORE the handler runs, so no
 * state is consumed and no token request is made (R2.13). Query values are
 * Zod-bounded (<= 2,048 chars) before the service sees them; an over-long value
 * is a 400 and does not consume state.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (request: Request, context: { userId: string }) => {
    const query = Object.fromEntries(new URL(request.url).searchParams.entries());
    const parsed = oauthCallbackQuerySchema.safeParse(query);
    if (!parsed.success) return validationError(formatZodError(parsed.error));

    try {
      const result = await oauthService.handleCallback(context.userId, {
        code: parsed.data.code ?? null,
        state: parsed.data.state ?? null,
        error: parsed.data.error ?? null,
        nonceFromCookie: readCookie(request, OAUTH_NONCE_COOKIE_NAME),
      });

      switch (result.status) {
        case 'connected':
          return redirectTo(request, CONNECTIONS_PATH, { result: 'connected' });
        case 'site_selection_required':
          // pendingId is a server-generated opaque id, not a secret; the picker
          // fetches the site list through the tenant-filtered pending route.
          return redirectTo(request, SELECT_SITE_PATH, { pendingId: result.pendingId });
        case 'denied':
          return redirectTo(request, CONNECTIONS_PATH, { result: 'denied' });
        case 'no_sites':
          return redirectTo(request, CONNECTIONS_PATH, { result: 'no_sites' });
        default: {
          const unreachable: never = result;
          void unreachable;
          return redirectTo(request, CONNECTIONS_PATH, { result: 'failed' });
        }
      }
    } catch (error) {
      if (error instanceof OAuthCallbackRejectedError) {
        return redirectTo(request, CONNECTIONS_PATH, { result: 'rejected' });
      }
      if (error instanceof OAuthCallbackFailedError) {
        return redirectTo(request, CONNECTIONS_PATH, { result: 'failed' });
      }
      // Missing OAuth configuration: surface the variable-name-only 500.
      if (error instanceof ConnectionConfigError) return mapDiagnosticsError(error);
      // Anything unexpected: a generic result code, never the error text.
      return redirectTo(request, CONNECTIONS_PATH, { result: 'failed' });
    }
  }),
);
