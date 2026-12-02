import 'server-only';
import { Prisma, type DiagnosticsConnection } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import {
  auditLogger as defaultAuditLogger,
  type AuditLogger,
  type PrismaTransactionClient,
} from '@/lib/services/auditLogger';
import { buildAuditMetadata } from '@/lib/diagnostics/auditMetadata';
import {
  tokenVault as defaultTokenVault,
  VaultDecryptError,
  type TokenVault,
  type VaultEnvelope,
} from '@/lib/services/tokenVault';
import {
  getApiTokenModeEnv,
  getJiraOAuthEnv,
  isApiTokenModeEnabled,
} from '@/lib/diagnostics/env';
import {
  OAuthHttpError,
  refreshAccessToken,
  type FetchLike,
} from '@/lib/diagnostics/connectors/jira/oauthClient';
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import { pseudonymService } from '@/lib/services/pseudonymService';
import type {
  CapabilityReport,
  ConnectorContext,
  ConnectorPort,
  DecryptedCredentials,
  ResolvedFields,
} from '@/lib/diagnostics/connectors/port';

/**
 * Connection_Service — API-token subset for Milestone 1 (task 13.5).
 *
 * Responsibilities covered here (the OAuth members of the design's
 * `ConnectionService` interface land in later tasks):
 *   - `createApiTokenConnection` — reads the API-token env at REQUEST time,
 *     refuses when mode is off, surfaces malformed-env errors that name only
 *     the variable, and persists NO Connection if the source rejects the
 *     credentials (R4.1, R4.2, R4.4, R4.6, R4.7, R5.1, R5.3).
 *   - `list` / `get` — tenant-filtered reads; a cross-tenant id is the same
 *     not-found as a missing row (R32.6).
 *   - `healthCheck` — runs the adapter health check, STORES the capability
 *     report (replacing the previous one), flips the row to
 *     `reauthorization_required` on rejection, and makes NO further source
 *     request after a rejection (R5.1, R5.5, R5.6, R5.7, R4.7).
 *   - `revoke` — deletes credentials, soft-deletes the Connection, cancels every
 *     non-terminal Extraction_Job, and KEEPS all snapshots (R2.9, R27.6).
 *   - `getContext` — builds a `ConnectorContext` for the adapter; a vault
 *     decrypt failure flips the row to `reauthorization_required`, audits
 *     `DIAG_CONNECTION_CREDENTIALS_UNREADABLE` and sends no request (R3.6).
 *
 * Conventions (match the existing service layer):
 *   - Factory `createConnectionService(deps)` + singleton `connectionService`,
 *     exported from `lib/services/index.ts`.
 *   - Every mutation runs inside `prisma.$transaction`; the audit row is written
 *     with the SAME transaction client, so a failing audit insert rolls the
 *     whole mutation back (R32.7).
 *   - Tenant isolation: Tenant_Key equals the Facilitator's `userId` in this
 *     spec; every query filters by `tenantKey` (R32.2, R32.3, R32.6).
 *   - DTOs NEVER carry credential fields; credentials are decrypted only in
 *     memory for the lifetime of a call and are never logged, returned or put
 *     in audit metadata (R3.7, R32.1).
 *
 * Requirements: 4.1, 4.4, 4.5, 4.6, 4.7, 5.1, 5.3, 5.5, 5.6, 5.7, 2.9, 3.6,
 * 27.6, 32.1, 32.2, 32.3, 32.6, 32.7.
 */

// ---------------------------------------------------------------------------
// DTOs (never include credentials)
// ---------------------------------------------------------------------------

/** One capability's stored support level, as surfaced to the Evidence_View. */
export interface CapabilityReportDTO {
  entries: CapabilityReport['entries'];
  requestCostNote?: string;
}

/**
 * Public view of a Connection. By construction this omits the `credentials`
 * column entirely, so no vault envelope can leak through a response (R3.7).
 */
export interface ConnectionDTO {
  id: string;
  authType: 'api_token' | 'oauth';
  siteId: string;
  siteUrl: string;
  siteName: string;
  status: ConnectionStatus;
  /** API-token connections are prototype connections (R4.3 label is UI-side). */
  isPrototype: boolean;
  grantedScopes: string[];
  capabilityReport: CapabilityReportDTO | null;
  capabilityCheckedAt: string | null;
  healthStatus: HealthDTO['status'] | null;
  healthRemediation: string | null;
  healthCheckedAt: string | null;
  tokenExpiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Result of a health check, mirroring the Connector_Port `HealthResult`. */
export interface HealthDTO {
  status: 'healthy' | 'degraded' | 'reauthorization_required' | 'unreachable';
  remediation: string;
  /** UTC ISO string. */
  checkedAt: string;
  capabilityReport: CapabilityReportDTO | null;
}

type ConnectionStatus = 'active' | 'reauthorization_required' | 'revoked';

// ---------------------------------------------------------------------------
// Typed domain errors (routes in task 13.10 map these to HTTP)
// ---------------------------------------------------------------------------

/** API-token mode is not exactly `"true"` (R4.4). */
export class ApiTokenModeDisabledError extends Error {
  readonly code = 'API_TOKEN_MODE_DISABLED' as const;
  constructor() {
    super('API-token mode is disabled');
    this.name = 'ApiTokenModeDisabledError';
  }
}

/**
 * An API-token env variable is unset, empty or malformed. Carries only the
 * variable NAME — never its value (R4.6).
 */
export class ConnectionConfigError extends Error {
  readonly code = 'CONFIG_ERROR' as const;
  readonly variable: string;
  constructor(variable: string) {
    super(`${variable} is not configured correctly`);
    this.name = 'ConnectionConfigError';
    this.variable = variable;
  }
}

/** The source rejected the credentials (HTTP 401/403) (R4.7, R5.6-adjacent). */
export class CredentialsRejectedError extends Error {
  readonly code = 'CREDENTIALS_REJECTED' as const;
  constructor() {
    super('The source rejected the supplied credentials');
    this.name = 'CredentialsRejectedError';
  }
}

/**
 * Stored credentials could not be decrypted; the Connection has been flagged
 * `reauthorization_required` and no source request was made (R3.6).
 */
export class ReauthorizationRequiredError extends Error {
  readonly code = 'REAUTHORIZATION_REQUIRED' as const;
  constructor() {
    super('The connection must be reauthorized');
    this.name = 'ReauthorizationRequiredError';
  }
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface ConnectionService {
  /** Creates an API-token Connection for the Facilitator. No row on any failure. */
  createApiTokenConnection(userId: string): Promise<ConnectionDTO>;
  /** Lists the Facilitator's non-revoked Connections, newest first. */
  list(userId: string): Promise<ConnectionDTO[]>;
  /** Reads one Connection the Facilitator owns; NotFound on tenant mismatch. */
  get(userId: string, id: string): Promise<ConnectionDTO>;
  /** Runs a health check, stores the result + capability report, returns it. */
  healthCheck(userId: string, id: string): Promise<HealthDTO>;
  /** Revokes: delete credentials, cancel non-terminal jobs, keep snapshots. */
  revoke(userId: string, id: string): Promise<void>;
  /** Builds a Connector_Port context (decrypts credentials in memory only). */
  getContext(tenantKey: string, id: string): Promise<ConnectorContext>;
}

export interface ConnectionServiceDeps {
  auditLogger?: AuditLogger;
  tokenVault?: TokenVault;
  /** Factory for the connector port; injectable for tests. */
  createAdapter?: () => ConnectorPort;
  /** API-token mode env reader, read at request time. */
  getApiTokenModeEnv?: typeof getApiTokenModeEnv;
  isApiTokenModeEnabled?: typeof isApiTokenModeEnabled;
  /** OAuth app settings reader (refresh grant); read at refresh time. */
  getJiraOAuthEnv?: typeof getJiraOAuthEnv;
  /** Injectable fetch for the Atlassian token endpoint (tests). */
  fetch?: FetchLike;
  now?: () => Date;
}

const API_TOKEN_MODE = 'api_token' as const;

/** Refresh when the access token has this much life left, or less (R2.7). */
export const OAUTH_REFRESH_WINDOW_MS = 60_000;

/**
 * Jobs of a connection that needs reauthorization are parked as
 * `waiting_rate_limit` / `AUTH` with a resume time that never arrives. The
 * claim SQL only takes jobs whose `resumeAt` is null or past, so no step (and
 * therefore no source request) runs until the jobs are explicitly resumed.
 */
const PAUSED_RESUME_AT = new Date('9999-12-31T00:00:00.000Z');
const AUTH_WAIT_REASON = 'AUTH';

/** Non-terminal job states whose source requests must stop on revoke (R2.9). */
const NON_TERMINAL_JOB_STATES = ['queued', 'running', 'waiting_rate_limit'] as const;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createConnectionService(deps: ConnectionServiceDeps = {}): ConnectionService {
  const audit = deps.auditLogger ?? defaultAuditLogger;
  const vault = deps.tokenVault ?? defaultTokenVault;
  const readApiTokenEnv = deps.getApiTokenModeEnv ?? getApiTokenModeEnv;
  const readApiTokenModeEnabled = deps.isApiTokenModeEnabled ?? isApiTokenModeEnabled;
  const readOAuthEnv = deps.getJiraOAuthEnv ?? getJiraOAuthEnv;
  const fetchFn: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? (() => new Date());
  // The adapter needs a pseudonymiser only for extraction; discovery/health do
  // not touch assignees. Wire the real service so the shape is correct.
  const makeAdapter: () => ConnectorPort =
    deps.createAdapter ??
    (() =>
      createJiraAdapter({
        pseudonymize: (raw: string) => pseudonymService.ref('', raw),
      }) as unknown as ConnectorPort);

  /**
   * Tenant-scoped lookup. A missing row OR a row belonging to another tenant
   * both throw the identical {@link NotFoundError}, so a cross-tenant id is
   * indistinguishable from a non-existent one (R32.6).
   */
  async function findOwned(
    tenantKey: string,
    id: string,
    opts: { includeRevoked: boolean },
  ): Promise<DiagnosticsConnection> {
    const row = await prisma.diagnosticsConnection.findFirst({
      where: {
        id,
        tenantKey,
        ...(opts.includeRevoked ? {} : { isDeleted: false, status: { not: 'revoked' } }),
      },
    });
    if (!row) throw new NotFoundError();
    return row;
  }

  /** Decrypts a row's credentials; an unreadable envelope forces reauthorization (R3.6). */
  async function readCredentials(
    tenantKey: string,
    row: DiagnosticsConnection,
  ): Promise<DecryptedCredentials> {
    try {
      return decryptCredentials(vault, row.credentials);
    } catch (err) {
      if (err instanceof VaultDecryptError) {
        await markReauthorizationRequired(audit, tenantKey, row);
        throw new ReauthorizationRequiredError();
      }
      throw err;
    }
  }

  /**
   * The guarded write lost (or the source said `invalid_grant` while another
   * caller may have rotated): re-read and use whatever the winner persisted.
   * Never refreshes again, so a rotation can not be applied twice.
   */
  async function adoptCurrent(
    tenantKey: string,
    id: string,
  ): Promise<DecryptedCredentials> {
    const current = await findOwned(tenantKey, id, { includeRevoked: false });
    if (current.status === 'reauthorization_required') throw new ReauthorizationRequiredError();
    return readCredentials(tenantKey, current);
  }

  /** True when an OAuth access token is at/within the refresh window (R2.7). */
  function isRefreshDue(row: DiagnosticsConnection, credentials: DecryptedCredentials): boolean {
    if (credentials.mode !== 'oauth') return false;
    const expiresAtMs = row.tokenExpiresAt?.getTime() ?? Date.parse(credentials.expiresAt);
    // Unknown/NaN expiry refreshes; exactly 60 s left refreshes, 61 s does not.
    return !(expiresAtMs - now().getTime() > OAUTH_REFRESH_WINDOW_MS);
  }

  function loadOAuthEnv(): ReturnType<typeof getJiraOAuthEnv> {
    try {
      return readOAuthEnv();
    } catch (err) {
      const variable =
        err && typeof err === 'object' && 'variable' in err
          ? String((err as { variable: unknown }).variable)
          : 'JIRA_OAUTH_CLIENT_ID';
      throw new ConnectionConfigError(variable);
    }
  }

  /**
   * Re-encrypts `next` under the ACTIVE vault key and writes it with ONE
   * conditional UPDATE guarded on the credentials and expiry that were read
   * (R3.6). Returns false when the guard matched no row (someone else wrote).
   * No write happens when nothing changed and the kid is already active.
   */
  async function guardedWrite(
    db: PrismaTransactionClient,
    tenantKey: string,
    row: DiagnosticsConnection,
    next: DecryptedCredentials,
    refreshed: { expiresAt: Date; scopes: string[] | null } | null,
  ): Promise<'unchanged' | 'written' | 'lost'> {
    const storedKid = (row.credentials as unknown as VaultEnvelope).kid;
    const envelope = vault.encrypt(serializeCredentials(next));
    if (!refreshed && envelope.kid === storedKid) return 'unchanged';

    const written = await db.diagnosticsConnection.updateMany({
      where: {
        id: row.id,
        tenantKey,
        isDeleted: false,
        status: row.status,
        credentials: { equals: row.credentials as Prisma.InputJsonValue },
        tokenExpiresAt: row.tokenExpiresAt,
      },
      data: {
        credentials: envelope as unknown as Prisma.InputJsonValue,
        ...(refreshed ? { tokenExpiresAt: refreshed.expiresAt } : {}),
        ...(refreshed?.scopes ? { grantedScopes: refreshed.scopes } : {}),
      },
    });
    return written.count === 1 ? 'written' : 'lost';
  }

  /**
   * Refresh, SERIALIZED per connection. Two concurrent refreshes must not both
   * call Atlassian: with rotating refresh tokens the loser can burn the chain,
   * and a row version would not prevent the second call. So everything
   * (read -> decide -> Atlassian -> guarded write) runs in one interactive
   * transaction that first takes `pg_advisory_xact_lock`.
   *
   * The lock is TRANSACTION-scoped on purpose: it is released automatically at
   * COMMIT/ROLLBACK on the same server connection, so it is safe behind
   * pgbouncer transaction pooling (a session-level `pg_advisory_lock` could be
   * left on, or taken on, a different pooled backend). The row is RE-READ under
   * the lock; if another refresher already rotated it, the Atlassian call is
   * skipped and the fresh credentials are used.
   *
   * invalid_grant: the reauthorization marking (status, parked jobs, audit) is
   * written inside this transaction and the transaction COMMITS (the outcome is
   * returned, not thrown), so the failure marking is never rolled back and the
   * next waiter sees `reauthorization_required` instead of re-sending a dead
   * token. Transient failures throw and roll back (nothing was written).
   */
  async function refreshUnderLock(
    tenantKey: string,
    row: DiagnosticsConnection,
  ): Promise<DecryptedCredentials> {
    type Outcome =
      | { kind: 'done'; credentials: DecryptedCredentials }
      | { kind: 'stale' }
      | { kind: 'reauth' };

    const outcome = await prisma.$transaction(
      async (tx): Promise<Outcome> => {
        // Value is parameterised (tagged template), never string-concatenated.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${row.id}))`;

        const fresh = await tx.diagnosticsConnection.findFirst({
          where: { id: row.id, tenantKey, isDeleted: false, status: { not: 'revoked' } },
        });
        if (!fresh) throw new NotFoundError();
        if (fresh.status === 'reauthorization_required') return { kind: 'reauth' };

        let credentials: DecryptedCredentials;
        try {
          credentials = decryptCredentials(vault, fresh.credentials);
        } catch (err) {
          if (err instanceof VaultDecryptError) {
            await markReauthorizationRequiredTx(audit, tx, tenantKey, fresh);
            return { kind: 'reauth' };
          }
          throw err;
        }

        let next: DecryptedCredentials = credentials;
        let refreshed: { expiresAt: Date; scopes: string[] | null } | null = null;

        if (credentials.mode === 'oauth' && isRefreshDue(fresh, credentials)) {
          const oauthEnv = loadOAuthEnv();
          let tokens: Awaited<ReturnType<typeof refreshAccessToken>>;
          try {
            tokens = await refreshAccessToken(fetchFn, {
              refreshToken: credentials.refreshToken,
              clientId: oauthEnv.clientId,
              clientSecret: oauthEnv.clientSecret,
            });
          } catch (err) {
            if (err instanceof OAuthHttpError && err.code === 'OAUTH_REFRESH_INVALID_GRANT') {
              // Revoked or flagged meanwhile: nothing to mark, no request.
              const current = await tx.diagnosticsConnection.findFirst({
                where: { id: row.id, tenantKey, isDeleted: false, status: 'active' },
              });
              if (!current) return { kind: 'reauth' };
              if (!isSameJson(current.credentials, fresh.credentials)) {
                return { kind: 'stale' };
              }
              await markReauthorizationRequiredTx(
                audit,
                tx,
                tenantKey,
                fresh,
                'OAUTH_REFRESH_INVALID_GRANT',
              );
              return { kind: 'reauth' };
            }
            // Transient failure: keep the connection as-is; the caller may retry.
            throw err;
          }

          const expiresAt = new Date(now().getTime() + tokens.expiresIn * 1000);
          refreshed = { expiresAt, scopes: tokens.scopes };
          next = {
            mode: 'oauth',
            cloudId: credentials.cloudId,
            accessToken: tokens.accessToken,
            // Atlassian rotates refresh tokens; the NEW one must be persisted.
            refreshToken: tokens.refreshToken ?? credentials.refreshToken,
            expiresAt: expiresAt.toISOString(),
          };
        }

        const result = await guardedWrite(tx, tenantKey, fresh, next, refreshed);
        if (result === 'lost') return { kind: 'stale' };
        return { kind: 'done', credentials: result === 'written' ? next : credentials };
      },
      // Atlassian round trip happens while the transaction is open.
      { timeout: 20_000, maxWait: 5_000 },
    );

    if (outcome.kind === 'done') return outcome.credentials;
    if (outcome.kind === 'reauth') throw new ReauthorizationRequiredError();
    return adoptCurrent(tenantKey, row.id);
  }

  /**
   * Returns usable credentials for the row, refreshing OAuth access tokens at
   * or within 60 s of expiry (R2.7, R2.8) and re-encrypting under the ACTIVE vault
   * key whenever the stored envelope uses an older kid (R3.6). Refreshes are
   * serialized per connection (see {@link refreshUnderLock}); every write stays
   * a conditional UPDATE guarded on the credentials and expiry that were read.
   */
  async function resolveCredentials(
    tenantKey: string,
    row: DiagnosticsConnection,
  ): Promise<DecryptedCredentials> {
    // A flagged OAuth connection never sends another source request (R2.8).
    if (row.authType === 'oauth' && row.status === 'reauthorization_required') {
      throw new ReauthorizationRequiredError();
    }
    const credentials = await readCredentials(tenantKey, row);

    if (credentials.mode === 'oauth' && isRefreshDue(row, credentials)) {
      return refreshUnderLock(tenantKey, row);
    }

    // No refresh: only re-encrypt under the active kid when it is stale.
    const result = await guardedWrite(prisma, tenantKey, row, credentials, null);
    if (result === 'lost') return adoptCurrent(tenantKey, row.id);
    return credentials;
  }

  return {
    async createApiTokenConnection(userId: string): Promise<ConnectionDTO> {
      const tenantKey = userId;

      // R4.4: mode check first — refuse before reading any other variable or
      // touching the database.
      if (!readApiTokenModeEnabled()) throw new ApiTokenModeDisabledError();

      // R4.1/R4.6: read site URL, email and token at REQUEST time. Malformed or
      // missing values surface as a config error naming only the variable. The
      // env module throws `DiagnosticsConfigError`; translate to the service
      // error (same name-only contract, never the value).
      let env: { siteUrl: string; email: string; apiToken: string };
      try {
        env = readApiTokenEnv();
      } catch (err) {
        const variable =
          err && typeof err === 'object' && 'variable' in err
            ? String((err as { variable: unknown }).variable)
            : 'DIAGNOSTICS_API_TOKEN_MODE';
        throw new ConnectionConfigError(variable);
      }

      // R4.1/R5.3: validate the credentials against the source and derive the
      // capability report BEFORE persisting anything. If the source rejects the
      // credentials, no Connection row is written (R4.7).
      const adapter = makeAdapter();
      const credentials: DecryptedCredentials = {
        mode: API_TOKEN_MODE,
        siteUrl: env.siteUrl,
        email: env.email,
        apiToken: env.apiToken,
      };

      let fields: ResolvedFields;
      const probeCtx: ConnectorContext = {
        connectionId: 'pending',
        tenantKey,
        credentials,
        fields: { iterationFieldId: null, blockingFieldId: null },
      };

      const health = await adapter.health_check(probeCtx);
      if (health.status === 'reauthorization_required') {
        // Credentials rejected during creation → persist nothing (R4.7).
        throw new CredentialsRejectedError();
      }
      try {
        fields = await adapter.resolve_fields(probeCtx);
      } catch {
        // Field resolution failure during creation also means we must not
        // persist a half-usable Connection (R4.7 / R5.3).
        throw new CredentialsRejectedError();
      }
      const capabilityReport = await adapter.describe_capabilities({ ...probeCtx, fields });

      // Encrypt the credentials once, outside the transaction (pure CPU work).
      const envelope = vault.encrypt(serializeCredentials(credentials));

      // The rejection path already returned above, so a persisted API-token
      // Connection starts `active` (R4.1). `degraded`/`healthy`/`unreachable`
      // are all stored verbatim in `healthStatus`.
      const status: ConnectionStatus = 'active';

      // R4.1/R32.7: create the row and write the audit entry in ONE
      // transaction. If the audit insert throws, the Connection creation rolls
      // back and no row survives.
      const created = await prisma.$transaction(async (tx) => {
        const row = await tx.diagnosticsConnection.create({
          data: {
            tenantKey,
            userId,
            authType: API_TOKEN_MODE,
            siteId: env.siteUrl, // normalized site host in API-token mode
            siteUrl: env.siteUrl,
            siteName: env.siteUrl,
            status,
            credentials: envelope as unknown as Prisma.InputJsonValue,
            grantedScopes: [],
            capabilityReport: toJson(capabilityReport),
            capabilityCheckedAt: new Date(health.checkedAt),
            healthStatus: health.status,
            healthRemediation: health.remediation,
            healthCheckedAt: new Date(health.checkedAt),
          },
        });

        await logAudit(audit, tx, {
          action: 'DIAG_CONNECTION_CREATED',
          actor: userId,
          metadata: buildAuditMetadata({
            tenantKey,
            connectionId: row.id,
            mode: API_TOKEN_MODE,
            status,
          }),
        });

        return row;
      });

      return toDTO(created);
    },

    async list(userId: string): Promise<ConnectionDTO[]> {
      const rows = await prisma.diagnosticsConnection.findMany({
        where: { tenantKey: userId, isDeleted: false, status: { not: 'revoked' } },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map(toDTO);
    },

    async get(userId: string, id: string): Promise<ConnectionDTO> {
      const row = await findOwned(userId, id, { includeRevoked: false });
      return toDTO(row);
    },

    async healthCheck(userId: string, id: string): Promise<HealthDTO> {
      const tenantKey = userId;
      // R5.6: a missing, revoked or cross-tenant Connection is a not-found with
      // no source request and no stored-data change.
      const row = await findOwned(tenantKey, id, { includeRevoked: false });

      // If the stored credentials cannot be decrypted, flip to
      // reauthorization_required and make NO source request (R3.6). This also
      // satisfies the "no further requests after rejection" rule.
      const credentials = await readCredentials(tenantKey, row);

      const adapter = makeAdapter();
      const storedFields: ResolvedFields = {
        iterationFieldId: null,
        blockingFieldId: null,
      };
      const ctx: ConnectorContext = {
        connectionId: row.id,
        tenantKey,
        credentials,
        fields: storedFields,
      };

      const health = await adapter.health_check(ctx);

      // R5.7: on rejection/unreachable keep the previously stored capability
      // report and its completion time; make no further source request (so we
      // do NOT call describe_capabilities again).
      let capabilityReport: CapabilityReportDTO | null = fromJson<CapabilityReportDTO>(
        row.capabilityReport,
      );
      let capabilityCheckedAt: Date | null = row.capabilityCheckedAt;

      const rejected =
        health.status === 'reauthorization_required' || health.status === 'unreachable';

      if (!rejected) {
        // Healthy/degraded: refresh the capability report (R5.3, R5.5).
        try {
          const fields = await adapter.resolve_fields(ctx);
          ctx.fields = fields;
          const report = await adapter.describe_capabilities(ctx);
          capabilityReport = toReportDTO(report);
          capabilityCheckedAt = new Date(health.checkedAt);
        } catch {
          // Field/capability probe failed after a successful auth: treat as a
          // rejection for storage purposes and stop making requests.
        }
      }

      const nextStatus: ConnectionStatus =
        health.status === 'reauthorization_required'
          ? 'reauthorization_required'
          : row.status === 'reauthorization_required'
            ? // R5.2: an already-reauth connection stays reauth unless the check
              // proves otherwise. A healthy/degraded check clears it to active.
              health.status === 'healthy' || health.status === 'degraded'
              ? 'active'
              : 'reauthorization_required'
            : 'active';

      // R5.5/R32.7: store status, remediation, capability report and completion
      // time, replacing the previous result, together with the audit entry.
      await prisma.$transaction(async (tx) => {
        await tx.diagnosticsConnection.update({
          where: { id: row.id },
          data: {
            status: nextStatus,
            healthStatus: health.status,
            healthRemediation: health.remediation,
            healthCheckedAt: new Date(health.checkedAt),
            capabilityReport: capabilityReport
              ? (capabilityReport as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
            capabilityCheckedAt,
          },
        });

        if (nextStatus === 'reauthorization_required' && row.status !== 'reauthorization_required') {
          // A health check that finds the source rejecting the credentials flags
          // the Connection; that is not a re-authorisation, so it gets its own
          // distinct action (R32.1).
          await logAudit(audit, tx, {
            action: 'DIAG_CONNECTION_REAUTH_REQUIRED',
            actor: userId,
            metadata: buildAuditMetadata({
              tenantKey,
              connectionId: row.id,
              previousStatus: row.status,
              status: nextStatus,
            }),
          });
        }
      });

      return {
        status: health.status,
        remediation: health.remediation,
        checkedAt: health.checkedAt,
        capabilityReport,
      };
    },

    async revoke(userId: string, id: string): Promise<void> {
      const tenantKey = userId;
      // Allow revoking an already-reauth connection; disallow a second revoke.
      const row = await findOwned(tenantKey, id, { includeRevoked: false });

      // R2.9 + R27.6 + R32.7: in one transaction — delete credentials, soft
      // delete + mark revoked, cancel every non-terminal Extraction_Job so no
      // further source request is sent, and write the audit entry. Snapshots
      // are untouched by design (no snapshot writes here), so every frozen
      // Evidence_Snapshot stays unchanged and retrievable (R27.6). A failing
      // audit insert rolls the whole revocation back.
      await prisma.$transaction(async (tx) => {
        await tx.diagnosticsConnection.update({
          where: { id: row.id },
          data: {
            status: 'revoked',
            isDeleted: true,
            credentials: Prisma.JsonNull, // delete stored credentials (R2.9)
            tokenExpiresAt: null,
            revokedAt: new Date(),
          },
        });

        await tx.extractionJob.updateMany({
          where: {
            connectionId: row.id,
            tenantKey,
            state: { in: [...NON_TERMINAL_JOB_STATES] },
          },
          data: {
            state: 'cancelled',
            cancelRequestedAt: new Date(),
            finishedAt: new Date(),
            failureReason: 'CONNECTION_REVOKED',
          },
        });

        await logAudit(audit, tx, {
          action: 'DIAG_CONNECTION_REVOKED',
          actor: userId,
          metadata: buildAuditMetadata({
            tenantKey,
            connectionId: row.id,
            previousStatus: row.status,
            status: 'revoked',
          }),
        });
      });
    },

    async getContext(tenantKey: string, id: string): Promise<ConnectorContext> {
      // R32.6: tenant-scoped; a missing/revoked/cross-tenant id is not-found.
      const row = await findOwned(tenantKey, id, { includeRevoked: false });

      // R3.6: an unreadable envelope, or (R2.8) a rejected refresh token, flags
      // reauthorization_required, audits, pauses jobs and throws before any
      // context exists, so the caller cannot reach the source with a dead
      // credential. Valid OAuth tokens near expiry are refreshed here (R2.7).
      const credentials = await resolveCredentials(tenantKey, row);

      return {
        connectionId: row.id,
        tenantKey,
        credentials,
        // Field IDs are resolved by discovery/extraction; callers that need
        // them resolve and layer them onto the context.
        fields: { iterationFieldId: null, blockingFieldId: null },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (module-private)
// ---------------------------------------------------------------------------

/**
 * Flags a Connection `reauthorization_required` and records
 * `DIAG_CONNECTION_CREDENTIALS_UNREADABLE` in the SAME transaction (R3.6,
 * R32.7). Metadata carries IDs and enums only — never ciphertext or plaintext.
 */
async function markReauthorizationRequired(
  audit: AuditLogger,
  tenantKey: string,
  row: DiagnosticsConnection,
  errorCode?: string,
): Promise<void> {
  await prisma.$transaction((tx) =>
    markReauthorizationRequiredTx(audit, tx, tenantKey, row, errorCode),
  );
}

/** Same as {@link markReauthorizationRequired}, inside the caller's transaction. */
async function markReauthorizationRequiredTx(
  audit: AuditLogger,
  tx: PrismaTransactionClient,
  tenantKey: string,
  row: DiagnosticsConnection,
  errorCode?: string,
): Promise<void> {
  await tx.diagnosticsConnection.update({
    where: { id: row.id },
    data: { status: 'reauthorization_required' },
  });
  // Park every non-terminal job so the claim SQL (`resumeAt <= now()`) never
  // picks it up and no further source request is sent (R2.8, R3.6).
  await tx.extractionJob.updateMany({
    where: {
      connectionId: row.id,
      tenantKey,
      state: { in: [...NON_TERMINAL_JOB_STATES] },
    },
    data: {
      state: 'waiting_rate_limit',
      waitReason: AUTH_WAIT_REASON,
      resumeAt: PAUSED_RESUME_AT,
    },
  });
  // No dedicated "refresh rejected" audit action exists; REAUTHORIZED means
  // "reauthorization completed", so the unreadable-credentials action is used
  // with an allow-listed errorCode.
  await logAudit(audit, tx, {
    action: 'DIAG_CONNECTION_CREDENTIALS_UNREADABLE',
    actor: row.userId,
    metadata: buildAuditMetadata({
      tenantKey,
      connectionId: row.id,
      previousStatus: row.status,
      status: 'reauthorization_required',
      ...(errorCode ? { errorCode } : {}),
    }),
  });
}

/** Structural JSON equality for vault envelopes (key order independent). */
function isSameJson(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}

/** Writes an audit entry within the given transaction (pollId is null). */
async function logAudit(
  audit: AuditLogger,
  tx: PrismaTransactionClient,
  entry: {
    action: Parameters<AuditLogger['log']>[0]['action'];
    actor: string;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  await audit.log(
    { action: entry.action, actor: entry.actor, metadata: entry.metadata },
    tx,
  );
}

/** Serialize decrypted credentials to the plaintext the vault encrypts. */
function serializeCredentials(credentials: DecryptedCredentials): string {
  return JSON.stringify(credentials);
}

/**
 * Decrypts the stored vault envelope back into credentials. Throws
 * {@link VaultDecryptError} when the envelope is missing or cannot be read, so
 * callers branch into the reauthorization path (R3.6).
 */
function decryptCredentials(
  vault: TokenVault,
  stored: Prisma.JsonValue | null,
): DecryptedCredentials {
  if (stored === null || stored === undefined) {
    throw new VaultDecryptError('no stored credentials');
  }
  const plaintext = vault.decrypt(stored as unknown as VaultEnvelope);
  const parsed = JSON.parse(plaintext) as DecryptedCredentials;
  return parsed;
}

// --- JSON column helpers ---------------------------------------------------

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

function fromJson<T>(value: Prisma.JsonValue | null): T | null {
  return value === null || value === undefined ? null : (value as unknown as T);
}

function toReportDTO(report: CapabilityReport): CapabilityReportDTO {
  return { entries: report.entries, requestCostNote: report.requestCostNote };
}

// --- DTO mapping -----------------------------------------------------------

/**
 * Maps a Connection row to its DTO. The `credentials` column is intentionally
 * not read here, so no vault envelope can appear in any response (R3.7).
 */
function toDTO(row: DiagnosticsConnection): ConnectionDTO {
  return {
    id: row.id,
    authType: row.authType === API_TOKEN_MODE ? 'api_token' : 'oauth',
    siteId: row.siteId,
    siteUrl: row.siteUrl,
    siteName: row.siteName,
    status: row.status as ConnectionStatus,
    isPrototype: row.authType === API_TOKEN_MODE,
    grantedScopes: row.grantedScopes,
    capabilityReport: fromJson<CapabilityReportDTO>(row.capabilityReport),
    capabilityCheckedAt: row.capabilityCheckedAt?.toISOString() ?? null,
    healthStatus: (row.healthStatus as HealthDTO['status'] | null) ?? null,
    healthRemediation: row.healthRemediation ?? null,
    healthCheckedAt: row.healthCheckedAt?.toISOString() ?? null,
    tokenExpiresAt: row.tokenExpiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Credential-free DTO mapper, shared with the OAuth service. */
export { toDTO as toConnectionDTO };

/** Singleton instance for app-wide use. */
export const connectionService = createConnectionService();
