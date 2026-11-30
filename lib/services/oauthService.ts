import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import {
  auditLogger as defaultAuditLogger,
  type AuditLogger,
  type PrismaTransactionClient,
} from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import {
  tokenVault as defaultTokenVault,
  type TokenVault,
} from '@/lib/services/tokenVault';
import { getJiraOAuthEnv } from '@/lib/diagnostics/env';
import { buildScopeString } from '@/lib/diagnostics/connectors/jira/scopes';
import { deriveCapabilitiesFromScopes } from '@/lib/diagnostics/connectors/capabilities';
import {
  ATLASSIAN_AUTHORIZE_URL,
  exchangeAuthorizationCode,
  fetchAccessibleSites,
  OAuthHttpError,
  type AccessibleSite,
  type FetchLike,
  type OAuthTokens,
} from '@/lib/diagnostics/connectors/jira/oauthClient';
import {
  ConnectionConfigError,
  toConnectionDTO,
  type ConnectionDTO,
} from '@/lib/services/connectionService';

/**
 * OAuth_Service — Atlassian OAuth 2.0 (3LO) connect flow (task 19.5).
 *
 *   - `startOAuth`: 256-bit random `state`; only its SHA-256 is persisted. A
 *     separate random nonce goes into an HttpOnly cookie (only its hash is
 *     persisted) so a callback is bound to the browser that started the flow.
 *   - `handleCallback`: the state is consumed with ONE conditional
 *     `updateMany` (stateHash + user + tenant + nonceHash + unused + unexpired),
 *     so it can be used once even under concurrency. Every rejection is
 *     audited `DIAG_OAUTH_CALLBACK_REJECTED` without state values and makes no
 *     token request.
 *   - `selectSite`: finishes a multi-site grant from the encrypted pending
 *     credential held on the consumed OAuthState row.
 *
 * Tokens exist in plaintext only in memory; they are stored via the vault, and
 * never logged, audited or returned in a DTO (R3.1, R32.1).
 *
 * Requirements: 2.1, 2.3, 2.4, 2.5, 2.10, 2.11, 2.12, 2.13, 3.1, 32.1.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OAuthCookieAttributes {
  name: string;
  httpOnly: true;
  secure: true;
  sameSite: 'lax';
  path: string;
  maxAge: number;
}

export interface StartOAuthResult {
  authorizationUrl: string;
  /** Plaintext nonce for the cookie value; the route sets the cookie (19.7). */
  nonce: string;
  cookie: OAuthCookieAttributes;
}

export interface OAuthCallbackInput {
  code?: string | null;
  state?: string | null;
  nonceFromCookie?: string | null;
  /** Provider `error` query parameter (e.g. `access_denied`). */
  error?: string | null;
}

export interface SiteSummary {
  id: string;
  name: string;
  url: string;
}

export type OAuthCallbackResult =
  | { status: 'connected'; connection: ConnectionDTO }
  | {
      status: 'site_selection_required';
      needsSiteSelection: true;
      pendingId: string;
      sites: SiteSummary[];
    }
  | { status: 'denied' }
  | { status: 'no_sites' };

export interface SelectSiteInput {
  pendingId: string;
  cloudId: string;
}

export type OAuthRejectionReason =
  | 'INVALID_PARAMETERS'
  | 'NONCE_MISSING'
  | 'STATE_UNKNOWN'
  | 'STATE_EXPIRED'
  | 'STATE_ALREADY_USED'
  | 'STATE_FOREIGN'
  | 'NONCE_MISMATCH';

/** Callback rejected before any token request. Carries a stable reason only. */
export class OAuthCallbackRejectedError extends Error {
  readonly code = 'OAUTH_CALLBACK_REJECTED' as const;
  readonly reason: OAuthRejectionReason;
  constructor(reason: OAuthRejectionReason) {
    super('The authorization callback was rejected');
    this.name = 'OAuthCallbackRejectedError';
    this.reason = reason;
  }
}

/** Token exchange / resource lookup / persistence failed after acceptance. */
export class OAuthCallbackFailedError extends Error {
  readonly code = 'OAUTH_CALLBACK_FAILED' as const;
  readonly failure: string;
  constructor(failure: string) {
    super('The authorization could not be completed');
    this.name = 'OAuthCallbackFailedError';
    this.failure = failure;
  }
}

/** Pending site selection missing, expired, foreign or already completed. */
export class OAuthPendingNotFoundError extends Error {
  readonly code = 'OAUTH_PENDING_NOT_FOUND' as const;
  constructor() {
    super('No pending site selection found');
    this.name = 'OAuthPendingNotFoundError';
  }
}

/** Chosen cloudId is not one of the sites the grant can access. */
export class OAuthSiteNotAllowedError extends Error {
  readonly code = 'OAUTH_SITE_NOT_ALLOWED' as const;
  constructor() {
    super('The selected site is not available for this authorization');
    this.name = 'OAuthSiteNotAllowedError';
  }
}

/** Two simultaneous first connections for one site kept conflicting after one retry. */
export class OAuthConnectionConflictError extends Error {
  readonly code = 'OAUTH_CONNECTION_CONFLICT' as const;
  constructor() {
    super('The connection for this site is being created concurrently');
    this.name = 'OAuthConnectionConflictError';
  }
}

export interface OAuthService {
  startOAuth(userId: string): Promise<StartOAuthResult>;
  handleCallback(userId: string, input: OAuthCallbackInput): Promise<OAuthCallbackResult>;
  selectSite(userId: string, input: SelectSiteInput): Promise<ConnectionDTO>;
  /** Sites of a pending multi-site grant (id/name/url only); tenant-filtered. */
  getPendingSites(userId: string, pendingId: string): Promise<SiteSummary[]>;
}

export interface OAuthServiceDeps {
  auditLogger?: AuditLogger;
  tokenVault?: TokenVault;
  fetch?: FetchLike;
  getJiraOAuthEnv?: typeof getJiraOAuthEnv;
  now?: () => Date;
  randomBytes?: (size: number) => Buffer;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const OAUTH_NONCE_COOKIE_NAME = 'sp_oauth_nonce';
const MAX_STATE_LEN = 128;
const MAX_NONCE_LEN = 128;
const MAX_CODE_LEN = 2048;
const MAX_ERROR_LEN = 256;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createOAuthService(deps: OAuthServiceDeps = {}): OAuthService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const vault = deps.tokenVault ?? defaultTokenVault;
  const fetchFn: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  const readEnv = deps.getJiraOAuthEnv ?? getJiraOAuthEnv;
  const now = deps.now ?? (() => new Date());
  const random = deps.randomBytes ?? ((n: number) => randomBytes(n));

  function loadEnv() {
    try {
      return readEnv();
    } catch (err) {
      const variable =
        err && typeof err === 'object' && 'variable' in err
          ? String((err as { variable: unknown }).variable)
          : 'JIRA_OAUTH_CLIENT_ID';
      throw new ConnectionConfigError(variable);
    }
  }

  async function reject(
    userId: string,
    reason: OAuthRejectionReason,
  ): Promise<never> {
    // Metadata: tenant + enum reason only — never state, nonce or code.
    await audit.log({
      action: 'DIAG_OAUTH_CALLBACK_REJECTED',
      actor: userId,
      metadata: buildAuditMetadata({ tenantKey: userId, reasonCode: reason }),
    });
    throw new OAuthCallbackRejectedError(reason);
  }

  async function fail(userId: string, errorCode: string): Promise<never> {
    await audit.log({
      action: 'DIAG_OAUTH_CALLBACK_FAILED',
      actor: userId,
      metadata: buildAuditMetadata({ tenantKey: userId, errorCode }),
    });
    throw new OAuthCallbackFailedError(errorCode);
  }

  /** Why a conditional claim matched no row. Reads only; never mutates. */
  async function classifyRejection(
    userId: string,
    stateHash: string,
  ): Promise<OAuthRejectionReason> {
    const row = await prisma.oAuthState.findUnique({ where: { stateHash } });
    if (!row) return 'STATE_UNKNOWN';
    if (row.userId !== userId || row.tenantKey !== userId) return 'STATE_FOREIGN';
    if (row.usedAt) return 'STATE_ALREADY_USED';
    if (row.expiresAt.getTime() <= now().getTime()) return 'STATE_EXPIRED';
    return 'NONCE_MISMATCH';
  }

  /**
   * Creates or reauthorizes the OAuth Connection for one site, with its audit
   * entry, inside the caller's transaction (R32.7). Tokens are encrypted here.
   */
  async function upsertConnection(
    tx: PrismaTransactionClient,
    userId: string,
    site: SiteSummary,
    tokens: { accessToken: string; refreshToken: string; expiresAt: Date; scopes: string[] },
  ): Promise<ConnectionDTO> {
    const tenantKey = userId;
    const envelope = vault.encrypt(
      JSON.stringify({
        mode: 'oauth',
        cloudId: site.id,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt.toISOString(),
      }),
    );
    const checkedAt = now();
    const data = {
      siteUrl: site.url,
      siteName: site.name,
      status: 'active',
      credentials: envelope as unknown as Prisma.InputJsonValue,
      tokenExpiresAt: tokens.expiresAt,
      grantedScopes: tokens.scopes,
      capabilityReport: deriveCapabilitiesFromScopes(
        tokens.scopes,
      ) as unknown as Prisma.InputJsonValue,
      capabilityCheckedAt: checkedAt,
    };

    const existing = await tx.diagnosticsConnection.findFirst({
      where: { tenantKey, siteId: site.id, authType: 'oauth', isDeleted: false },
    });

    const row = existing
      ? await tx.diagnosticsConnection.update({ where: { id: existing.id }, data })
      : await tx.diagnosticsConnection.create({
          data: { ...data, tenantKey, userId, authType: 'oauth', siteId: site.id },
        });

    // Resume jobs parked by 19.6 (`waiting_rate_limit` / `AUTH`, far-future
    // resumeAt). The pre-park state is not stored (no schema change), so infer
    // it: a job that never progressed (no pages, no progress marker, no lease)
    // goes back to `queued`; everything else to `running`. Clearing resumeAt +
    // waitReason matches extractionPhases.clearWait; the claim SQL accepts both
    // states. The `queued` update runs first, so the second one only sees the
    // remainder. Same transaction as the credentials so a failed upsert never
    // resumes jobs.
    const parkedWhere = {
      connectionId: row.id,
      tenantKey,
      state: 'waiting_rate_limit',
      waitReason: 'AUTH',
    };
    await tx.extractionJob.updateMany({
      where: { ...parkedWhere, pagesCompleted: 0, progressMarker: 0, leaseOwner: null },
      data: { state: 'queued', waitReason: null, resumeAt: null },
    });
    await tx.extractionJob.updateMany({
      where: parkedWhere,
      data: { state: 'running', waitReason: null, resumeAt: null },
    });

    await audit.log(
      {
        action: existing ? 'DIAG_CONNECTION_REAUTHORIZED' : 'DIAG_CONNECTION_CREATED',
        actor: userId,
        metadata: buildAuditMetadata({
          tenantKey,
          connectionId: row.id,
          mode: 'oauth',
          status: 'active',
          ...(existing ? { previousStatus: existing.status } : {}),
        }),
      },
      tx,
    );
    return toConnectionDTO(row);
  }

  /**
   * Runs one connection-writing transaction, retrying ONCE on a unique
   * violation (P2002) of the partial unique index on (tenantKey, siteId) for
   * live connections. A failed INSERT aborts the Postgres transaction, so the
   * retry must be a FRESH transaction: this wraps the whole `$transaction`
   * call. On retry `upsertConnection` finds the winner's row and takes the
   * update / REAUTHORIZED path. A second conflict surfaces a typed error.
   */
  async function withCreateRaceRetry<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
    try {
      return await run();
    } catch (err) {
      if (isUniqueViolation(err)) throw new OAuthConnectionConflictError();
      throw err;
    }
  }

  return {
    async startOAuth(userId: string): Promise<StartOAuthResult> {
      const { clientId, redirectUri } = loadEnv();
      // Asserts the read-only allow-list BEFORE any URL is produced (R2.1).
      const scope = buildScopeString();

      const state = random(32).toString('base64url');
      const nonce = random(32).toString('base64url');
      const expiresAt = new Date(now().getTime() + OAUTH_STATE_TTL_MS);

      await prisma.oAuthState.create({
        data: {
          tenantKey: userId,
          userId,
          stateHash: sha256(state),
          nonceHash: sha256(nonce),
          expiresAt,
        },
      });

      const url = new URL(ATLASSIAN_AUTHORIZE_URL);
      url.searchParams.set('audience', 'api.atlassian.com');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('scope', scope);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('prompt', 'consent');

      return {
        authorizationUrl: url.toString(),
        nonce,
        cookie: {
          name: OAUTH_NONCE_COOKIE_NAME,
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          path: '/',
          maxAge: OAUTH_STATE_TTL_MS / 1000,
        },
      };
    },

    async handleCallback(userId, input): Promise<OAuthCallbackResult> {
      const { code, state, nonceFromCookie, error } = input;

      // Query-parameter validation (bounded lengths, strings only).
      const badLen = (v: unknown, max: number): boolean =>
        v != null && (typeof v !== 'string' || v.length > max);
      if (
        typeof state !== 'string' || state.length === 0 ||
        badLen(state, MAX_STATE_LEN) ||
        badLen(code, MAX_CODE_LEN) ||
        badLen(error, MAX_ERROR_LEN) ||
        badLen(nonceFromCookie, MAX_NONCE_LEN) ||
        (!error && (typeof code !== 'string' || code.length === 0))
      ) {
        return reject(userId, 'INVALID_PARAMETERS');
      }
      if (typeof nonceFromCookie !== 'string' || nonceFromCookie.length === 0) {
        return reject(userId, 'NONCE_MISSING');
      }

      const stateHash = sha256(state);
      const nonceHash = sha256(nonceFromCookie);
      const at = now();

      // SINGLE-USE claim: one conditional UPDATE. Matches only an unused,
      // unexpired row owned by this user/tenant whose nonce hash matches, so a
      // wrong nonce does not burn the state and two racing callbacks cannot
      // both win (count is 1 for exactly one of them).
      const claimed = await prisma.oAuthState.updateMany({
        where: {
          stateHash,
          nonceHash,
          userId,
          tenantKey: userId,
          usedAt: null,
          expiresAt: { gt: at },
        },
        data: { usedAt: at },
      });
      if (claimed.count !== 1) {
        return reject(userId, await classifyRejection(userId, stateHash));
      }

      // Denied consent is only believed after the state/nonce validated.
      if (error) return { status: 'denied' };

      const env = loadEnv();
      let tokens: OAuthTokens;
      let sites: AccessibleSite[];
      try {
        tokens = await exchangeAuthorizationCode(fetchFn, {
          code: code as string,
          clientId: env.clientId,
          clientSecret: env.clientSecret,
          redirectUri: env.redirectUri,
        });
        sites = await fetchAccessibleSites(fetchFn, tokens.accessToken);
      } catch (err) {
        return fail(
          userId,
          err instanceof OAuthHttpError ? err.code : 'OAUTH_UNEXPECTED_ERROR',
        );
      }

      if (sites.length === 0) return { status: 'no_sites' };

      const expiresAt = new Date(now().getTime() + tokens.expiresIn * 1000);
      const stored = {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt,
        scopes: tokens.scopes,
      };

      try {
        const [only] = sites;
        if (sites.length === 1 && only) {
          const connection = await withCreateRaceRetry(() =>
            prisma.$transaction((tx) => upsertConnection(tx, userId, only, stored)),
          );
          return { status: 'connected', connection };
        }

        // Multi-site: park the encrypted tokens + site list on the consumed
        // state row with a fresh short expiry, until selectSite completes.
        const pending = vault.encrypt(
          JSON.stringify({
            accessToken: stored.accessToken,
            refreshToken: stored.refreshToken,
            expiresAt: expiresAt.toISOString(),
            scopes: stored.scopes,
          }),
        );
        const row = await prisma.oAuthState.findUnique({ where: { stateHash } });
        if (!row) throw new Error('state row vanished');
        await prisma.oAuthState.update({
          where: { id: row.id },
          data: {
            pendingCredential: pending as unknown as Prisma.InputJsonValue,
            pendingSites: sites as unknown as Prisma.InputJsonValue,
            expiresAt: new Date(now().getTime() + OAUTH_STATE_TTL_MS),
          },
        });
        return {
          status: 'site_selection_required',
          needsSiteSelection: true,
          pendingId: row.id,
          sites,
        };
      } catch (err) {
        return fail(
          userId,
          err instanceof OAuthConnectionConflictError
            ? err.code
            : 'OAUTH_PERSIST_FAILED',
        );
      }
    },

    async getPendingSites(userId, pendingId): Promise<SiteSummary[]> {
      if (typeof pendingId !== 'string' || pendingId.length === 0 || pendingId.length > 64) {
        throw new OAuthPendingNotFoundError();
      }
      const row = await prisma.oAuthState.findFirst({
        where: {
          id: pendingId,
          userId,
          tenantKey: userId,
          usedAt: { not: null },
          expiresAt: { gt: now() },
          pendingCredential: { not: Prisma.DbNull },
        },
      });
      if (!row || !Array.isArray(row.pendingSites)) throw new OAuthPendingNotFoundError();
      // Project explicitly so nothing but the picker fields can ever leave.
      return (row.pendingSites as unknown as SiteSummary[]).map((s) => ({
        id: s.id,
        name: s.name,
        url: s.url,
      }));
    },

    async selectSite(userId, input): Promise<ConnectionDTO> {
      const { pendingId, cloudId } = input;
      if (typeof pendingId !== 'string' || pendingId.length === 0 || pendingId.length > 64) {
        throw new OAuthPendingNotFoundError();
      }
      if (typeof cloudId !== 'string' || cloudId.length === 0 || cloudId.length > 128) {
        throw new OAuthSiteNotAllowedError();
      }
      const at = now();
      const ownedPending = {
        id: pendingId,
        userId,
        tenantKey: userId,
        usedAt: { not: null },
        expiresAt: { gt: at },
        pendingCredential: { not: Prisma.DbNull },
      } as const;

      const row = await prisma.oAuthState.findFirst({ where: ownedPending });
      if (!row || row.pendingCredential == null) throw new OAuthPendingNotFoundError();

      const sites = Array.isArray(row.pendingSites)
        ? (row.pendingSites as unknown as SiteSummary[])
        : [];
      const site = sites.find((s) => s.id === cloudId);
      if (!site) throw new OAuthSiteNotAllowedError();

      let tokens: { accessToken: string; refreshToken: string; expiresAt: string; scopes: string[] };
      try {
        tokens = JSON.parse(vault.decrypt(row.pendingCredential)) as typeof tokens;
      } catch {
        throw new OAuthPendingNotFoundError();
      }

      return withCreateRaceRetry(() => prisma.$transaction(async (tx) => {
        // Clear the pending credential with a conditional update so two
        // concurrent selections cannot both complete.
        const cleared = await tx.oAuthState.updateMany({
          where: ownedPending,
          data: { pendingCredential: Prisma.DbNull, pendingSites: Prisma.DbNull },
        });
        if (cleared.count !== 1) throw new OAuthPendingNotFoundError();
        return upsertConnection(tx, userId, site, {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: new Date(tokens.expiresAt),
          scopes: tokens.scopes,
        });
      }));
    },
  };
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Singleton instance for app-wide use. */
export const oauthService = createOAuthService();
