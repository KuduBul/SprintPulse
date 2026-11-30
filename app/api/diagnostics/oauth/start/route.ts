import { NextResponse } from 'next/server';
import { withAuth } from '@/middleware/authGuard';
import { withDiagnosticsFlag } from '@/lib/api/diagnosticsGuard';
import { oauthService } from '@/lib/services/oauthService';
import { mapDiagnosticsError } from '../../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/diagnostics/oauth/start — begin the Atlassian OAuth flow (R2.4).
 *
 * `oauthService.startOAuth` persists only hashes of the state and nonce. The
 * plaintext nonce goes into an HttpOnly cookie that binds the callback to this
 * browser; the state travels only inside the authorization URL.
 *
 * The cookie is `Secure`. Browsers treat http://localhost as a secure context,
 * so it is still sent in local development; other plain-http hosts will not
 * send it and the callback is then rejected (fail-closed).
 *
 * A missing OAuth env var maps to 500 CONFIG_ERROR naming only the variable.
 */
export const GET = withDiagnosticsFlag(
  withAuth(async (_request: Request, context: { userId: string }) => {
    try {
      const { authorizationUrl, nonce, cookie } = await oauthService.startOAuth(context.userId);
      const response = NextResponse.redirect(authorizationUrl, 302);
      response.cookies.set(cookie.name, nonce, {
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite,
        path: cookie.path,
        maxAge: cookie.maxAge,
      });
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } catch (error) {
      return mapDiagnosticsError(error);
    }
  }),
);
