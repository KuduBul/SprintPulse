/**
 * Thin, testable fetch wrapper for the Jira adapter.
 *
 * It ONLY issues allow-listed requests (validated via `endpoints.ts`, throws
 * otherwise — R4.8), rejects any `expand=changelog` request (R10.5), builds
 * Basic auth for API-token mode from injected credentials (never logged), and
 * captures only allow-listed rate-limit response headers (never auth headers —
 * R12.9). A per-request hook lets the rate limiter and request counter plug in
 * (R12.13). `fetch` is injected so the client is testable.
 *
 * Credentials come from the caller (ultimately the env vars
 * `DIAGNOSTICS_JIRA_EMAIL` and `DIAGNOSTICS_JIRA_API_TOKEN` in API-token mode);
 * their values are never logged, echoed, or returned.
 */
import { assertAllowed, resolveEndpoint, type EndpointName, type HttpMethod } from './endpoints';
import type { RateHeaders } from '../port';

/** Allow-listed rate-limit response headers (lower-cased). Never auth headers (R12.9). */
const RATE_HEADER_NAMES = [
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'retry-after',
  'ratelimit-reason',
] as const;

/** 10 s timeout for the `myself` health check (R5.2 derivation needs a bounded probe). */
const MYSELF_TIMEOUT_MS = 10_000;
/**
 * Default timeout for every other request. A single Jira call must never be able
 * to run the whole serverless function past its 60 s limit: a slow call is cut
 * off and fails like any network error, so the ledger retries it cleanly.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;

/** Credentials for API-token (Basic auth) mode. Values are never logged. */
export interface ApiTokenCredentials {
  email: string;
  apiToken: string;
}

/** Either static credentials or a lazy getter, so secrets can stay out of long-lived objects. */
export type CredentialsSource = ApiTokenCredentials | (() => ApiTokenCredentials);

export interface JiraRequest {
  endpoint: EndpointName;
  /** Concrete path, must match the endpoint's pattern (e.g. `/rest/api/3/issue/TST-1/changelog`). */
  path: string;
  /** Query parameters appended to the path. */
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON body for POST endpoints. */
  body?: unknown;
  /** Extra non-auth headers (e.g. Accept). Auth headers are set internally. */
  headers?: Record<string, string>;
  /** Override the per-request timeout (ms). Defaults to 25 s, or 10 s for `myself`. */
  timeoutMs?: number;
}

export interface JiraResponse {
  status: number;
  /** Only allow-listed rate headers; never auth headers. */
  rateHeaders: RateHeaders;
  /** Parsed JSON body when the response is JSON, else null. */
  json: unknown;
  /** Raw response text for verbatim storage. */
  text: string;
}

/** Context passed to the per-request hook (limiter + counter). No secrets. */
export interface RequestHookContext {
  endpoint: EndpointName;
  method: HttpMethod;
  path: string;
}

export interface JiraHttpClientOptions {
  /** Base site URL, e.g. `https://example.atlassian.net`. */
  siteUrl: string;
  credentials: CredentialsSource;
  /** Injected fetch; defaults to the global fetch so the client is testable. */
  fetchImpl?: typeof fetch;
  /**
   * Called before each request actually sent (including retries) so a rate
   * limiter can gate and a request counter can increment (R12.13). May be async.
   */
  onRequest?: (ctx: RequestHookContext) => void | Promise<void>;
}

export interface JiraHttpClient {
  send(req: JiraRequest): Promise<JiraResponse>;
}

function resolveCredentials(source: CredentialsSource): ApiTokenCredentials {
  return typeof source === 'function' ? source() : source;
}

/** Build the `Authorization: Basic base64(email:token)` header. Never logged. */
function buildBasicAuthHeader(creds: ApiTokenCredentials): string {
  const token = Buffer.from(`${creds.email}:${creds.apiToken}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

/**
 * Reject any request whose query or body contains `expand` combined with
 * `changelog`. `expand=changelog` must never be sent (R10.5).
 */
function assertNoChangelogExpand(req: JiraRequest): void {
  const queryExpand = req.query?.expand;
  if (typeof queryExpand === 'string' && /changelog/i.test(queryExpand)) {
    throw new Error('Rejected request: expand=changelog is not allowed (R10.5)');
  }
  if (req.body !== undefined && req.body !== null) {
    // Scan the serialized body for an expand field referencing changelog.
    const serialized = JSON.stringify(req.body);
    if (/"expand"\s*:/i.test(serialized) && /changelog/i.test(serialized)) {
      // Confirm the changelog token actually sits in an expand context, not an
      // unrelated field, by parsing when possible.
      if (containsExpandChangelog(req.body)) {
        throw new Error('Rejected request: body expand includes changelog (R10.5)');
      }
    }
  }
}

function containsExpandChangelog(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsExpandChangelog);
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key.toLowerCase() === 'expand') {
        const flat = Array.isArray(v) ? v.join(',') : String(v);
        if (/changelog/i.test(flat)) return true;
      }
      if (containsExpandChangelog(v)) return true;
    }
  }
  return false;
}

function buildUrl(siteUrl: string, path: string, query?: JiraRequest['query']): string {
  const url = new URL(path, siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`);
  if (query) {
    for (const [key, val] of Object.entries(query)) {
      if (val !== undefined) url.searchParams.set(key, String(val));
    }
  }
  return url.toString();
}

/** Capture only allow-listed rate headers. Auth headers are never read. */
function captureRateHeaders(headers: Headers): RateHeaders {
  const get = (name: string): string | undefined => headers.get(name) ?? undefined;
  const out: RateHeaders = {};
  const remaining = get('x-ratelimit-remaining');
  const reset = get('x-ratelimit-reset');
  const retryAfter = get('retry-after');
  const reason = get('ratelimit-reason');
  if (remaining !== undefined) out.remaining = remaining;
  if (reset !== undefined) out.reset = reset;
  if (retryAfter !== undefined) out.retryAfter = retryAfter;
  if (reason !== undefined) out.reason = reason;
  return out;
}

export function createJiraHttpClient(options: JiraHttpClientOptions): JiraHttpClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available; inject fetchImpl');
  }

  async function send(req: JiraRequest): Promise<JiraResponse> {
    const def = resolveEndpoint(req.endpoint);
    // Throw before sending anything that is not on the read-only allow-list.
    assertAllowed(def.method, req.path);
    assertNoChangelogExpand(req);

    if (options.onRequest) {
      await options.onRequest({ endpoint: req.endpoint, method: def.method, path: req.path });
    }

    const creds = resolveCredentials(options.credentials);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      // Never logged or echoed. Built from DIAGNOSTICS_JIRA_EMAIL / DIAGNOSTICS_JIRA_API_TOKEN.
      Authorization: buildBasicAuthHeader(creds),
      ...req.headers,
    };
    if (def.method === 'POST') headers['Content-Type'] = 'application/json';

    const timeoutMs = req.timeoutMs ?? (req.endpoint === 'myself' ? MYSELF_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS);
    const controller = timeoutMs !== undefined ? new AbortController() : undefined;
    const timer =
      controller && timeoutMs !== undefined
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;

    try {
      const response = await fetchImpl(buildUrl(options.siteUrl, req.path, req.query), {
        method: def.method,
        headers,
        body: def.method === 'POST' && req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: controller?.signal,
      });

      const text = await response.text();
      let json: unknown = null;
      if (text.length > 0) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }

      return {
        status: response.status,
        rateHeaders: captureRateHeaders(response.headers),
        json,
        text,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { send };
}

export { RATE_HEADER_NAMES, MYSELF_TIMEOUT_MS };
