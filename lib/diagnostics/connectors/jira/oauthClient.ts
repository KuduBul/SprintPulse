/**
 * Atlassian OAuth 2.0 (3LO) HTTP helpers (R2.3, R2.4, R2.5).
 *
 * The token endpoint and `accessible-resources` are NOT Jira REST endpoints, so
 * they live here as small dedicated functions with fixed URLs instead of
 * loosening the Jira read-only endpoint allow-list. `fetch` is injected for
 * tests. No function here logs, and no error carries a response body, a token,
 * the authorization code or the client secret.
 */

export const ATLASSIAN_AUTHORIZE_URL = 'https://auth.atlassian.com/authorize';
export const ATLASSIAN_TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
export const ATLASSIAN_ACCESSIBLE_RESOURCES_URL =
  'https://api.atlassian.com/oauth/token/accessible-resources';

const REQUEST_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  scopes: string[];
}

export interface AccessibleSite {
  id: string;
  name: string;
  url: string;
}

/** Token exchange or resource lookup failed. Carries a stable code only. */
export class OAuthHttpError extends Error {
  readonly code: 'OAUTH_TOKEN_EXCHANGE_FAILED' | 'OAUTH_RESOURCES_FAILED';
  constructor(code: OAuthHttpError['code']) {
    super(code);
    this.name = 'OAuthHttpError';
    this.code = code;
  }
}

export interface ExchangeCodeInput {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export async function exchangeAuthorizationCode(
  fetchFn: FetchLike,
  input: ExchangeCodeInput,
): Promise<OAuthTokens> {
  let body: unknown;
  try {
    const res = await fetchFn(ATLASSIAN_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new OAuthHttpError('OAUTH_TOKEN_EXCHANGE_FAILED');
    body = await res.json();
  } catch {
    throw new OAuthHttpError('OAUTH_TOKEN_EXCHANGE_FAILED');
  }

  const b = body as Record<string, unknown> | null;
  const accessToken = b?.access_token;
  const refreshToken = b?.refresh_token;
  const expiresIn = b?.expires_in;
  const scope = b?.scope;
  if (
    typeof accessToken !== 'string' || accessToken === '' ||
    typeof refreshToken !== 'string' || refreshToken === '' ||
    typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0 ||
    typeof scope !== 'string'
  ) {
    throw new OAuthHttpError('OAUTH_TOKEN_EXCHANGE_FAILED');
  }
  return {
    accessToken,
    refreshToken,
    expiresIn,
    scopes: scope.split(' ').filter((s) => s.length > 0),
  };
}

export async function fetchAccessibleSites(
  fetchFn: FetchLike,
  accessToken: string,
): Promise<AccessibleSite[]> {
  let body: unknown;
  try {
    const res = await fetchFn(ATLASSIAN_ACCESSIBLE_RESOURCES_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new OAuthHttpError('OAUTH_RESOURCES_FAILED');
    body = await res.json();
  } catch {
    throw new OAuthHttpError('OAUTH_RESOURCES_FAILED');
  }
  if (!Array.isArray(body)) throw new OAuthHttpError('OAUTH_RESOURCES_FAILED');

  const sites: AccessibleSite[] = [];
  for (const item of body as unknown[]) {
    const r = item as Record<string, unknown> | null;
    if (!r || typeof r.id !== 'string' || typeof r.url !== 'string') continue;
    if (r.id === '' || !r.url.startsWith('https://')) continue;
    const name = typeof r.name === 'string' && r.name !== '' ? r.name : r.url;
    sites.push({ id: r.id, name: name.slice(0, 255), url: r.url });
  }
  return sites;
}
